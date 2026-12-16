//! All objects here belong to one sandbox generation. A project or account
//! switch retires the instance, including staged uploads, PTYs and RPC caches.
use crate::{
    automation::Schedules,
    history::{self, Catalog},
    images::{self, Images},
    protocol::Result,
    remote,
    runtime::{self, now, string, uuid, Project},
    server::Server,
    tasks::{Tasks, MAX},
    terminal, tools,
};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    sync::{Arc, Mutex, RwLock},
    thread,
};

#[derive(Default)]
struct Cache {
    threads: Vec<Value>,
    models: Value,
    model_state: &'static str,
    pages: HashMap<String, Value>,
    forks: Vec<String>,
    refresh_at: i64,
    generation: u64,
}
pub struct Instance {
    pub project: Project,
    pub server: Server,
    pub tasks: Mutex<Tasks>,
    pub fallback: bool,
    pub gate: RwLock<()>,
    auth: Mutex<Value>,
    cache: Mutex<Cache>,
    catalog: Mutex<Catalog>,
    images: Mutex<Images>,
    pub schedules: Mutex<Schedules>,
}
fn signed_in(server: &Server) -> Result<Value> {
    let account = server.request("account/read", json!({"refreshToken":false}), 5000)?;
    Ok(json!({"state":if account["account"]["type"]=="chatgpt"{"connected"}else{"signed_out"}}))
}
fn valid_code(v: &Value) -> bool {
    let code = string(v, "userCode");
    matches!(
        string(v, "verificationUrl"),
        "https://auth.openai.com/codex/device" | "https://auth.openai.com/codex/device/"
    ) && (4..=24).contains(&code.len())
        && code.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-')
        && !string(v, "loginId").is_empty()
}
impl Instance {
    pub fn open(project: Project, fallback: bool) -> Result<Arc<Self>> {
        let (server, events) = Server::start(&project)?;
        Self::attach(project, fallback, server, events)
    }
    pub(crate) fn open_host(project: Project) -> Result<Arc<Self>> {
        let (server, events) = Server::start_host(&project)?;
        Self::attach(project, false, server, events)
    }
    fn attach(
        project: Project,
        fallback: bool,
        server: Server,
        events: std::sync::mpsc::Receiver<Value>,
    ) -> Result<Arc<Self>> {
        let auth = match signed_in(&server) {
            Ok(a) => a,
            Err(e) => {
                server.close();
                return Err(e);
            }
        };
        let forks = runtime::read(&project.dir().join("fork-ids.json"), 4096)
            .ok()
            .flatten()
            .and_then(|v| serde_json::from_str::<Vec<String>>(&v).ok())
            .unwrap_or_default();
        let ins = Arc::new(Self {
            project,
            server,
            auth: Mutex::new(auth),
            fallback,
            gate: Default::default(),
            cache: Mutex::new(Cache {
                forks,
                models: json!([]),
                model_state: "loading",
                ..Default::default()
            }),
            tasks: Default::default(),
            catalog: Default::default(),
            images: Default::default(),
            schedules: Default::default(),
        });
        let weak = Arc::downgrade(&ins);
        thread::spawn(move || {
            while let Ok(frame) = events.recv() {
                let Some(ws) = weak.upgrade() else { break };
                ws.event(frame);
            }
        });
        Ok(ins)
    }
    pub fn connected(&self) -> bool {
        self.auth.lock().unwrap()["state"] == "connected" && !self.server.closed()
    }
    pub fn close(&self) {
        terminal::close_for(&self.server);
        self.server.close()
    }
    fn event(&self, frame: Value) {
        let p = &frame["params"];
        match string(&frame, "method") {
            "account/login/completed" => {
                let mut a = self.auth.lock().unwrap();
                if a["state"] == "code" && a["loginId"] == p["loginId"] {
                    *a = if p["success"] == true {
                        json!({"state":"connected"})
                    } else {
                        json!({"state":"signed_out","error":"login"})
                    }
                }
            }
            "account/updated" if p["authMode"].is_null() && self.connected() => {
                *self.auth.lock().unwrap() = json!({"state":"signed_out"});
                self.server.close()
            }
            "skills/changed" => *self.catalog.lock().unwrap() = Catalog::default(),
            "thread/deleted" | "thread/archived" | "thread/reverted" => {
                self.invalidate(string(p, "threadId"))
            }
            _ => {
                let result = self.tasks.lock().unwrap().event(&frame);
                if result == Ok(true) {
                    self.invalidate(string(p, "threadId"))
                }
                if result.is_err() && !frame["id"].is_null() {
                    let _=self.server.write(json!({"id":frame["id"],"error":{"code":-32600,"message":"No matching active turn"}}));
                }
            }
        }
    }
    pub fn auth(&self, command: &str) -> Result<Value> {
        let _guard = self.gate.try_write().map_err(|_| "busy")?;
        if self.tasks.lock().unwrap().active() {
            return Err("busy");
        }
        let mut a = self.auth.lock().unwrap();
        match (command, string(&a, "state")) {
            ("login", "signed_out") => {
                let result = self
                    .server
                    .request(
                        "account/login/start",
                        json!({"type":"chatgptDeviceCode"}),
                        15000,
                    )
                    .map_err(|_| "login")?;
                if !valid_code(&result) {
                    return Err("login");
                }
                *a = json!({"state":"code","url":result["verificationUrl"],"code":result["userCode"],"loginId":result["loginId"]});
            }
            ("cancel_login", "code") => {
                self.server
                    .request(
                        "account/login/cancel",
                        json!({"loginId":a["loginId"]}),
                        6000,
                    )
                    .map_err(|_| "login")?;
                *a = signed_in(&self.server)?;
            }
            ("logout", "connected") => {
                self.server
                    .request("account/logout", json!({}), 9000)
                    .map_err(|_| "logout")?;
                *a = json!({"state":"signed_out"});
                self.close();
            }
            _ => {}
        }
        Ok(json!({}))
    }
    fn invalidate(&self, id: &str) {
        let mut cache = self.cache.lock().unwrap();
        cache.pages.remove(id);
        cache.generation = cache.generation.wrapping_add(1);
        cache.refresh_at = 0;
    }
    pub fn refresh(&self) {
        if !self.connected() {
            return;
        }
        let (forks, need_models) = {
            let mut c = self.cache.lock().unwrap();
            if now() < c.refresh_at {
                return;
            }
            c.refresh_at = now() + 30000;
            (c.forks.clone(), c.model_state != "ready")
        };
        if let Ok(list) = history::list_threads(&self.server, &self.project.cwd, &forks) {
            self.cache.lock().unwrap().threads = list.as_array().cloned().unwrap_or_default();
        }
        if need_models {
            let models = history::list_models(&self.server);
            let mut c = self.cache.lock().unwrap();
            match models {
                Ok(list) => {
                    c.models = list;
                    c.model_state = "ready"
                }
                Err(_) => {
                    c.model_state = "failed";
                    c.refresh_at = now() + 10000;
                }
            }
        }
    }
    fn remember(&self, summary: Value, fork: bool) {
        let id = string(&summary, "id").to_owned();
        if id.is_empty() {
            return;
        }
        let mut c = self.cache.lock().unwrap();
        c.threads.retain(|v| v["id"] != id);
        c.threads.insert(0, summary);
        c.threads.truncate(64);
        if fork {
            c.forks.retain(|v| v != &id);
            c.forks.insert(0, id);
            c.forks.truncate(25);
            let _ = runtime::save(
                &self.project.dir().join("fork-ids.json"),
                json!(c.forks).to_string().as_bytes(),
            );
        }
    }
    pub fn snapshot(&self, mut v: Value, p: &Value) -> Result<Value> {
        let session = string(p, "session");
        let selected = string(p, "thread");
        let mut auth = self.auth.lock().unwrap().clone();
        auth.as_object_mut().unwrap().remove("loginId");
        v["project"] = json!(self.project.project);
        v["canWrite"] = json!(self.project.can_write);
        v["projectFallback"] = json!(self.fallback);
        v["auth"] = auth;
        if v["auth"]["state"] != "connected" {
            return Ok(v);
        }
        if let Ok(c) = self.catalog.try_lock() {
            v["catalogVersion"] = json!(c.version())
        }
        let (mut threads, mut page, generation) = {
            let c = self.cache.lock().unwrap();
            v["models"] = c.models.clone();
            v["modelState"] = json!(c.model_state);
            (
                c.threads.clone(),
                c.pages.get(selected).cloned(),
                c.generation,
            )
        };
        let (active, known) = {
            let t = self.tasks.lock().unwrap();
            let mut tasks = Vec::new();
            for task in t.entries.iter().rev() {
                if task.active() {
                    if !task.thread.is_empty() && !threads.iter().any(|v| v["id"] == task.thread) {
                        threads.insert(0, task.summary())
                    }
                    tasks.push(task.view(session, false));
                }
            }
            v["tasks"] = json!(tasks);
            v["maxTasks"] = json!(MAX);
            let current = t
                .entries
                .iter()
                .find(|t| !selected.is_empty() && t.thread == selected);
            if let Some(task) = current {
                v["tokenUsage"] = task.usage.clone();
                if !threads.iter().any(|v| v["id"] == selected) {
                    threads.insert(0, task.summary())
                }
                v["current"] = task.view(session, true);
            }
            (
                current.is_some_and(|t| t.active()),
                current.is_some() || threads.iter().any(|v| v["id"] == selected),
            )
        };
        if !selected.is_empty() && page.is_none() {
            if !known {
                if let Ok(summary) =
                    history::check_thread(&self.server, &self.project.cwd, selected, false)
                {
                    threads.insert(0, summary.clone());
                    self.remember(summary, false);
                } else {
                    v["threads"] = json!(threads);
                    return Ok(v);
                }
            }
            match history::turn_page(&self.server, selected, "") {
                Ok(data) => {
                    // A completion, revert or delete may have raced this page request.
                    let mut c = self.cache.lock().unwrap();
                    if c.generation == generation {
                        if c.pages.len() >= 24 {
                            c.pages.clear()
                        }
                        c.pages.insert(selected.into(), data.clone());
                    }
                    page = Some(data);
                }
                Err(_) if !active => v["historyState"] = json!("history"),
                _ => {}
            }
        }
        if let Some(page) = page {
            v["historyCursor"] = page["cursor"].clone();
            let mut turns = page["turns"].as_array().cloned().unwrap_or_default();
            if !v["current"].is_null() {
                turns.retain(|turn| turn["id"] != v["current"]["id"])
            }
            v["turns"] = json!(turns)
        }
        v["threads"] = json!(threads);
        if !self.connected() {
            return Err("signed_out");
        }
        Ok(v)
    }
    pub fn send(&self, p: &Value, kind: &str) -> Result<Value> {
        let thread = string(p, "thread");
        let text = string(p, "text");
        let mode = string(p, "mode");
        let model = string(p, "model");
        let effort = string(p, "effort");
        let collab = string(p, "collaboration");
        let session = string(p, "session");
        let submission = string(p, "submission");
        if !matches!(mode, "read" | "write")
            || !matches!(collab, "" | "default" | "plan")
            || text.len() > 12000
            || (!submission.is_empty() && !images::hex(submission))
        {
            return Err("invalid");
        }
        let write = mode == "write" && collab != "plan";
        if write && !self.project.can_write {
            return Err("project_readonly");
        }
        let images = serde_json::from_str::<Vec<Value>>(p["images"].as_str().unwrap_or("[]"))
            .map_err(|_| "image")?;
        if text.trim().is_empty() && images.is_empty() {
            return Err("invalid");
        }
        let selected = self
            .cache
            .lock()
            .unwrap()
            .models
            .as_array()
            .and_then(|models| {
                models.iter().find(|m| {
                    if model.is_empty() {
                        m["default"] == true
                    } else {
                        m["id"] == model
                    }
                })
            })
            .cloned()
            .unwrap_or_default();
        if (!model.is_empty() || collab == "plan") && selected.is_null()
            || !effort.is_empty()
                && !selected["efforts"]
                    .as_array()
                    .is_some_and(|a| a.iter().any(|v| v == effort))
        {
            return Err("model");
        }
        if !images.is_empty() && selected["image"] == false {
            return Err("image_model");
        }
        if let Some(receipt) = self.tasks.lock().unwrap().received(p) {
            return Ok(receipt);
        }
        if !thread.is_empty() {
            history::check_thread(&self.server, &self.project.cwd, thread, false)?;
        }
        let references = self.catalog.lock().unwrap().references(
            &self.server,
            &self.project.cwd,
            text,
            p["references"].as_str().unwrap_or("[]"),
        )?;
        let (key, mut input) = {
            let mut tasks = self.tasks.lock().unwrap();
            if let Some(receipt) = tasks.received(p) {
                return Ok(receipt);
            }
            tasks.available(thread, write)?;
            if write && terminal::writing(&self.server) {
                return Err("writer_busy");
            }
            let files = self
                .images
                .lock()
                .unwrap()
                .files(&self.project, session, &images)?;
            let inputs = files.inputs(self.server.is_host());
            (tasks.reserve(p, kind, write, files, images.len())?, inputs)
        };
        if !text.trim().is_empty() {
            input.insert(
                0,
                json!({"type":"text","text":text.trim(),"text_elements":[]}),
            )
        }
        input.extend(references);
        let mut opts = json!({"cwd":self.project.cwd,"approvalPolicy":"never","permissions":if write{"istore-write"}else{"istore-read"}});
        if !model.is_empty() {
            opts["model"] = json!(model)
        }
        if !effort.is_empty() {
            opts["effort"] = json!(effort)
        }
        if !collab.is_empty() && !selected.is_null() {
            opts["collaborationMode"] = json!({"mode":collab,"settings":{"model":selected["id"],"reasoning_effort":opts["effort"],"developer_instructions":null}})
        }
        let result = self.begin(&key, thread, kind, opts, input);
        if let Err(e) = result {
            let mut tasks = self.tasks.lock().unwrap();
            if let Ok(t) = tasks.get(&key) {
                // A turn/started notification may precede a lost RPC reply.
                // Do not tear down other threads or issue the model request twice.
                if !t.turn.is_empty() {
                    return Ok(json!({"task":key,"thread":t.thread}));
                }
                if t.active() {
                    t.finish("failed", e)
                }
            }
            if e != "timeout" {
                tasks.forget_receipt(&key);
            }
        }
        result
    }
    fn begin(
        &self,
        key: &str,
        thread: &str,
        kind: &str,
        mut opts: Value,
        input: Vec<Value>,
    ) -> Result<Value> {
        let s = &self.server;
        if kind == "review" {
            let repo=s.request("command/exec",json!({"cwd":self.project.cwd,"permissionProfile":"istore-read","command":["/usr/bin/git","rev-parse","--is-inside-work-tree"],"timeoutMs":3000}),4500)?;
            if repo["exitCode"] != 0 || string(&repo, "stdout").trim() != "true" {
                return Err("review_project");
            }
        }
        let mut start = opts.clone();
        start.as_object_mut().unwrap().remove("collaborationMode");
        start.as_object_mut().unwrap().remove("effort");
        let target = if thread.is_empty() {
            let reply = s.request("thread/start", start, 8500)?;
            let id = string(&reply["thread"], "id").to_owned();
            self.tasks.lock().unwrap().bind(key, &id)?;
            id
        } else {
            start["threadId"] = json!(thread);
            start["excludeTurns"] = json!(true);
            s.request("thread/resume", start, 8000)?;
            thread.to_owned()
        };
        opts["threadId"] = json!(target);
        let receipt = json!({"thread":target,"task":key});
        {
            let mut guard = self.tasks.lock().unwrap();
            let task = guard.get(key)?;
            if task.state == "stopping" {
                task.finish("interrupted", "");
                return Ok(receipt);
            }
        }
        let reply = if !kind.is_empty() {
            s.request("thread/settings/update", opts, 4000)?;
            if kind == "compact" {
                s.request("thread/compact/start", json!({"threadId":target}), 7000)?
            } else {
                s.request("review/start",json!({"threadId":target,"target":{"type":"uncommittedChanges"},"delivery":"inline"}),8000)?
            }
        } else {
            opts["input"] = json!(input);
            opts["summary"] = json!("auto");
            // On timeout, reconcile with the same thread before releasing its
            // writer slot. Never retry turn/start automatically.
            match s.request("turn/start", opts, 11000) {
                Err("timeout") => {
                    let status = s.request(
                        "thread/read",
                        json!({"threadId":target,"includeTurns":false}),
                        3000,
                    );
                    if !status.is_ok_and(|v| {
                        matches!(string(&v["thread"]["status"], "type"), "idle" | "notLoaded")
                    }) {
                        let mut tasks = self.tasks.lock().unwrap();
                        let task = tasks.get(key)?;
                        if task.active() && task.turn.is_empty() {
                            task.state = "stopping".into();
                            task.stopping_at = now();
                        }
                        return Ok(receipt);
                    }
                    return Err("timeout");
                }
                other => other?,
            }
        };
        let stop = {
            let mut t = self.tasks.lock().unwrap();
            let task = t.get(key)?;
            if task.turn.is_empty() {
                task.turn = string(&reply["turn"], "id").into()
            }
            task.state == "stopping"
        };
        if stop {
            let _ = self.stop(key, &target);
        }
        Ok(receipt)
    }
    pub fn stop(&self, key: &str, thread: &str) -> Result<Value> {
        let (key, thread, turn) = {
            let mut t = self.tasks.lock().unwrap();
            let task = t
                .entries
                .iter_mut()
                .find(|t| {
                    if key.is_empty() {
                        !thread.is_empty() && thread == t.thread
                    } else {
                        key == t.key && (thread.is_empty() || thread == t.thread)
                    }
                })
                .ok_or("stop")?;
            if !task.active() {
                return Ok(json!({}));
            }
            task.state = "stopping".into();
            task.stopping_at = now();
            (task.key.clone(), task.thread.clone(), task.turn.clone())
        };
        if !turn.is_empty()
            && self
                .server
                .request(
                    "turn/interrupt",
                    json!({"threadId":thread,"turnId":turn}),
                    5000,
                )
                .is_err()
        {
            let mut tasks = self.tasks.lock().unwrap();
            let task = tasks.get(&key)?;
            if task.active() {
                task.state = "running".into();
                task.error = "stop".into();
                return Err("stop");
            }
        }
        Ok(json!({}))
    }
    fn steer(&self, p: &Value) -> Result<Value> {
        let key = string(p, "task");
        let thread = string(p, "thread");
        let text = string(p, "text").trim();
        if text.is_empty() || text.len() > 12000 {
            return Err("invalid");
        }
        let turn = {
            let mut tasks = self.tasks.lock().unwrap();
            let task = tasks.get(key)?;
            if !task.steerable() || thread != task.thread {
                return Err("steer");
            }
            task.steering = true;
            task.turn.clone()
        };
        let reply=self.server.request("turn/steer",json!({"threadId":thread,"expectedTurnId":turn,"clientUserMessageId":uuid(),"input":[{"type":"text","text":text,"text_elements":[]}]}),8000);
        let mut tasks = self.tasks.lock().unwrap();
        let task = tasks.get(key)?;
        task.steering = false;
        if !reply.is_ok_and(|v| v["turnId"] == turn) {
            return Err("steer");
        }
        task.push(json!({"role":"user","text":history::text(text,8000)}));
        Ok(json!({}))
    }
    fn mutation(&self, thread: &str, call: impl FnOnce() -> Result<Value>) -> Result<Value> {
        {
            let mut t = self.tasks.lock().unwrap();
            if t.changing
                || t.entries
                    .iter()
                    .any(|e| e.active() && (thread.is_empty() || thread == e.thread))
            {
                return Err("busy");
            }
            t.changing = true;
        }
        let result = call();
        let mut tasks = self.tasks.lock().unwrap();
        tasks.changing = false;
        if let Ok(value) = &result {
            self.invalidate(thread);
            if value["summary"].is_object() {
                self.remember(value["summary"].clone(), true)
            }
            if let Some(id) = value["restoredFork"].as_str() {
                self.remember(json!({"id":id,"title":"","updatedAt":now()/1000}), true)
            }
        }
        result
    }
    pub fn dispatch(&self, method: &str, p: &Value) -> Result<Value> {
        if matches!(method, "login" | "logout" | "cancel_login") {
            return self.auth(method);
        }
        let _guard = self.gate.read().unwrap();
        if !self.connected() {
            return Err("signed_out");
        }
        if matches!(
            method,
            "send" | "thread_action" | "desktop" | "project_tools" | "plugin_action" | "automation"
        ) {
            let expected = string(p, "expected");
            if expected != self.project.project
                && !(expected.is_empty() && self.project.cwd == "/workspace" && method == "send")
            {
                return Err("project_changed");
            }
        }
        let command = string(p, "command");
        let session = string(p, "session");
        let thread = string(p, "thread");
        let payload: Value =
            serde_json::from_str(p["payload"].as_str().unwrap_or("{}")).map_err(|_| "invalid")?;
        let s = &self.server;
        let cwd = &self.project.cwd;
        match method {
            "send" => self.send(p, ""),
            "stop" => self.stop(string(p, "task"), thread),
            "upload" => self.images.lock().unwrap().upload(p),
            "answer" => {
                let mut t = self.tasks.lock().unwrap();
                let task = t.get(string(p, "task")).map_err(|_| "answer_expired")?;
                s.write(task.answer(p)?)?;
                task.answered();
                Ok(json!({}))
            }
            "project_tools" => {
                let write = p["mode"] == "write";
                let editing = write
                    && matches!(
                        command,
                        "save"
                            | "run"
                            | "init"
                            | "stage"
                            | "unstage"
                            | "commit"
                            | "create_branch"
                            | "switch_branch"
                            | "remote_push"
                            | "remote_create"
                            | "pty_open"
                    );
                if editing {
                    let mut t = self.tasks.lock().unwrap();
                    if t.writing() || terminal::writing(&self.server) {
                        return Err("writer_busy");
                    }
                    t.writer = true;
                }
                let handler = if command.starts_with("remote_") {
                    remote::handle
                } else {
                    tools::handle
                };
                let result = handler(&self.project, s, session, command, &payload, write);
                if editing {
                    self.tasks.lock().unwrap().writer = false
                }
                result
            }
            "catalog" => {
                self.catalog
                    .lock()
                    .unwrap()
                    .read(s, cwd, p["kind"].as_str().unwrap_or("skills"))
            }
            "plugin_action" => self.mutation("", || {
                self.catalog
                    .lock()
                    .unwrap()
                    .action(s, cwd, command, string(p, "key"))
            }),
            "desktop" if command == "steer" => self.steer(&payload),
            "desktop" if matches!(command, "fork" | "revert") => {
                let id = string(&payload, "thread");
                self.mutation(id, || history::desktop(s, cwd, command, &payload))
                    .inspect(|_| {
                        if command == "revert" {
                            self.tasks
                                .lock()
                                .unwrap()
                                .entries
                                .retain(|t| t.thread != id)
                        }
                    })
            }
            "desktop" => {
                let result = history::desktop(s, cwd, command, &payload)?;
                if command == "open" {
                    self.remember(result["summary"].clone(), false)
                }
                Ok(result)
            }
            "thread_action" if matches!(command, "review" | "compact") => {
                if thread.is_empty() {
                    return Err("invalid");
                }
                self.send(
                    &json!({"thread":thread,"text":format!("/{command}"),"mode":"read"}),
                    command,
                )
            }
            "thread_action" => {
                let result = self.mutation(thread, || {
                    history::thread_action(s, cwd, command, thread, string(p, "value"))
                })?;
                if matches!(command, "archive" | "delete") {
                    self.tasks
                        .lock()
                        .unwrap()
                        .entries
                        .retain(|t| t.thread != thread);
                    self.cache
                        .lock()
                        .unwrap()
                        .threads
                        .retain(|t| t["id"] != thread);
                }
                Ok(result)
            }
            "automation" => self
                .schedules
                .lock()
                .unwrap()
                .execute(self, command, &payload),
            _ => Err("invalid"),
        }
    }
    pub fn tick(&self) {
        let Ok(_guard) = self.gate.try_read() else {
            return;
        };
        if !self.connected() {
            return;
        }
        self.images.lock().unwrap().prune();
        let retry: Vec<_> = self
            .tasks
            .lock()
            .unwrap()
            .entries
            .iter()
            .filter(|t| {
                t.state == "stopping" && now() - t.stopping_at > 10000 && !t.thread.is_empty()
            })
            .map(|t| (t.key.clone(), t.thread.clone()))
            .collect();
        for (key, thread) in retry {
            let status = self.server.request(
                "thread/read",
                json!({"threadId":thread,"includeTurns":false}),
                3000,
            );
            let mut t = self.tasks.lock().unwrap();
            let Ok(task) = t.get(&key) else { continue };
            if task.state != "stopping" {
                continue;
            }
            task.stopping_at = now();
            if status.is_ok_and(|v| {
                matches!(string(&v["thread"]["status"], "type"), "idle" | "notLoaded")
            }) {
                task.finish("interrupted", "");
                drop(t);
                self.invalidate(&thread);
            } else if !task.turn.is_empty() {
                drop(t);
                let _ = self.stop(&key, &thread);
            }
        }
        if let Ok(mut schedule) = self.schedules.try_lock() {
            schedule.tick(self)
        }
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn device_link_is_pinned() {
        let mut v = json!({"verificationUrl":"https://auth.openai.com/codex/device","userCode":"1234-TEST","loginId":"test"});
        assert!(valid_code(&v));
        v["verificationUrl"] = json!("https://auth.openai.com@example.com/codex/device");
        assert!(!valid_code(&v));
    }
}

#[cfg(test)]
#[path = "instance_tests.rs"]
mod tests_rpc;
