//! procd owns a single Rust process. A long-lived supervisor owns the
//! bubblewrap child, independently of short-lived HTTP requests.
use crate::{
    host, images,
    instance::Instance,
    protocol::Result,
    runtime::{self, now, string},
};
use serde_json::{json, Value};
use std::{
    sync::{Arc, Mutex},
    thread,
    time::Duration,
};

#[derive(Default)]
struct State {
    disk: Value,
    release: String,
    phase: String,
    status: String,
    next: i64,
    installed: bool,
    selection: Option<String>,
    fallback: bool,
    project_error: bool,
    instance: Option<Arc<Instance>>,
    host: Option<host::Lease>,
    opening_host: bool,
}
#[derive(Clone)]
pub struct Workspace(Arc<Mutex<State>>);
impl Workspace {
    pub fn start() -> Self {
        let app = Self(Arc::new(Mutex::new(State {
            disk: json!({"state":"installed"}),
            phase: "idle".into(),
            status: "starting".into(),
            ..State::default()
        })));
        let w = app.clone();
        thread::spawn(move || {
            let mut checked = 0;
            loop {
                let detect = {
                    let state = w.0.lock().unwrap();
                    now() - checked
                        > if state.release.is_empty() {
                            3500
                        } else {
                            15000
                        }
                        && matches!(state.phase.as_str(), "idle" | "failed")
                };
                if detect {
                    if let Ok((disk, path)) = runtime::disk() {
                        let mut state = w.0.lock().unwrap();
                        if path != state.release {
                            state.host = None;
                            if let Some(old) = state.instance.take() {
                                old.close()
                            }
                            state.release = path;
                            state.next = 0;
                            state.selection = None;
                            state.fallback = false;
                        }
                        state.disk = disk;
                    }
                    checked = now();
                }
                w.ensure();
                thread::sleep(Duration::from_millis(450));
            }
        });
        // Expiration cannot depend on App Server replies or browser cleanup.
        let w = app.clone();
        thread::spawn(move || loop {
            w.0.lock().unwrap().reap_host();
            thread::sleep(Duration::from_secs(1));
        });
        let w = app.clone();
        thread::spawn(move || loop {
            let current =
                w.0.lock()
                    .unwrap()
                    .host
                    .as_ref()
                    .map(|h| h.instance.clone());
            if let Some(ws) = current {
                ws.refresh();
                // No scheduler in an interactive host session.
            }
            thread::sleep(Duration::from_secs(1));
        });
        let w = app.clone();
        thread::spawn(move || loop {
            let current = w.0.lock().unwrap().instance.clone();
            if let Some(ws) = current {
                ws.refresh();
                ws.tick();
            }
            thread::sleep(Duration::from_secs(1));
        });
        app
    }
    fn ensure(&self) {
        let (release, selection, fallback) = {
            let mut state = self.0.lock().unwrap();
            if let Some(ws) = &state.instance {
                if !ws.server.closed() {
                    return;
                }
                ws.close();
                state.instance = None;
                state.next = now() + 1500;
                state.status = "failed".into();
            }
            if state.release.is_empty() {
                state.status = "idle".into();
                return;
            }
            if now() < state.next {
                return;
            }
            state.status = "starting".into();
            (
                state.release.clone(),
                state.selection.take(),
                state.fallback,
            )
        };
        let opened = (|| {
            let (project, recovered) = runtime::prepare(
                &release,
                if fallback {
                    Some("")
                } else {
                    selection.as_deref()
                },
            )?;
            images::sweep(&project.images);
            let ws = Instance::open(project, recovered || fallback)?;
            if selection.is_some() {
                if let Err(e) = runtime::save(
                    &ws.project.dir().join("project-path"),
                    ws.project.selection().as_bytes(),
                ) {
                    ws.close();
                    return Err(e);
                }
            }
            Ok(ws)
        })();
        let mut state = self.0.lock().unwrap();
        match opened {
            Ok(ws) => {
                state.status = "ready".into();
                state.instance = Some(ws.clone());
                let login = state.installed;
                state.installed = false;
                drop(state);
                if login {
                    let _ = ws.auth("login");
                }
            }
            Err(error) => {
                state.status = match error {
                    "sandbox" => "sandbox",
                    "storage" | "project" => "storage",
                    _ => "failed",
                }
                .into();
                state.next = now() + 15000;
                if selection.is_some() {
                    state.project_error = true;
                    state.next = 0
                } else if error == "sandbox" && !fallback {
                    state.fallback = true;
                    state.next = 0
                }
            }
        }
    }
    fn setup(&self, requested: &str) -> Result<Value> {
        let mut state = self.0.lock().unwrap();
        if !state.release.is_empty() {
            state.next = 0;
            return Ok(json!({}));
        }
        if !matches!(state.phase.as_str(), "idle" | "failed") {
            return Err("busy");
        }
        let volume = state.disk["volumes"]
            .as_array()
            .and_then(|a| {
                a.iter().find(|v| {
                    v["eligible"] == true
                        && (v["mount"] == requested
                            || requested.is_empty() && state.disk["state"] == "missing")
                })
            })
            .ok_or("volume")?;
        let path = string(volume, "mount").to_owned();
        state.phase = "download".into();
        let w = self.clone();
        thread::spawn(move || {
            let ready =
                runtime::install(&path, |phase| w.0.lock().unwrap().phase = phase.into()).is_ok();
            let mut state = w.0.lock().unwrap();
            state.installed = ready;
            state.phase = if ready { "idle" } else { "failed" }.into();
        });
        Ok(json!({}))
    }
    fn open_host(&self, p: &Value) -> Result<Value> {
        let session = string(p, "session");
        if !images::hex(session) || p["confirm"] != "root" {
            return Err("access");
        }
        let release = {
            let mut state = self.0.lock().unwrap();
            state.reap_host();
            if state.host.is_some() || state.opening_host {
                return Err("host_busy");
            }
            let current = state.instance.as_ref().ok_or("host_unavailable")?;
            if p["expected"] != current.project.project {
                return Err("project_changed");
            }
            state.opening_host = true;
            state.release.clone()
        };
        let opened = (|| {
            // Recheck the trusted runtime path at the point of privilege change.
            if release.is_empty() || runtime::disk()?.1 != release {
                return Err("storage");
            }
            Instance::open_host(host::project(&release)?)
        })();
        let mut state = self.0.lock().unwrap();
        state.opening_host = false;
        let lease = host::Lease::new(session, opened.map_err(|_| "host_unavailable")?);
        if state.release != release
            || !state
                .instance
                .as_ref()
                .is_some_and(|ws| p["expected"] == ws.project.project)
        {
            return Err("project_changed");
        }
        let receipt = lease.receipt();
        state.host = Some(lease);
        Ok(receipt)
    }
    pub fn dispatch(&self, body: &[u8]) -> Result<Value> {
        let req: Value = serde_json::from_slice(body).map_err(|_| "invalid")?;
        let method = string(&req, "method");
        let p = &req["params"];
        let host_key = req.get("host");
        if let Some(key) = host_key {
            host::validate(method, key, p)?;
            if method == "host_open" {
                return self.open_host(p);
            }
        } else if matches!(method, "host_open" | "host_close") {
            return Err("access");
        }
        if method == "setup" {
            return self.setup(string(p, "volume"));
        }
        let mut state = self.0.lock().unwrap();
        let instance = if let Some(key) = host_key {
            state.reap_host();
            let lease = state.host.as_mut().ok_or("host_expired")?;
            let ws = lease.authorize(key.as_str().ok_or("access")?, method, p)?;
            if method == "host_close" {
                state.host = None;
                return Ok(json!({"ok":true}));
            }
            Some(ws)
        } else {
            state.instance.clone()
        };
        if method == "workspace" {
            let mut result = state.disk.clone();
            result["installState"] = json!(state.phase);
            result["serverState"] = json!(state.status);
            result["auth"] = json!({"state":"unknown"});
            result["projectError"] = json!(state.project_error);
            if host_key.is_some() {
                result["serverState"] = json!("ready");
                result["hostMode"] = json!(true);
                result["projectError"] = json!(false);
            }
            for key in ["tasks", "threads", "turns", "models"] {
                result[key] = json!([])
            }
            drop(state);
            return if let Some(ws) = instance {
                ws.snapshot(result, p)
            } else {
                Ok(result)
            };
        }
        let ws = instance.ok_or("server")?;
        if method == "change_project" {
            let _guard = ws.gate.try_write().map_err(|_| "busy")?;
            if !ws.connected() {
                return Err("signed_out");
            }
            if ws.tasks.lock().unwrap().active() {
                return Err("busy");
            }
            let target = ws.project.choose(string(p, "path").trim())?;
            if ws.project.project != target.project
                || ws.fallback
                || ws.project.can_write != target.can_write
            {
                state.instance = None;
                state.status = "starting".into();
                state.selection = Some(target.selection().into());
                state.fallback = false;
                state.next = 0;
                ws.close();
            }
            state.project_error = false;
            return Ok(json!({}));
        }
        drop(state);
        ws.dispatch(method, p)
    }
}

impl State {
    fn reap_host(&mut self) {
        if self.host.as_ref().is_some_and(host::Lease::expired) {
            self.host = None;
        }
    }
}
