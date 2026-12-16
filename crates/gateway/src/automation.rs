//! Compatible with the v1 schedule files. Reserve a due occurrence on disk
//! before submitting it. Only run in the exact authenticated project.
use crate::{
    instance::Instance,
    protocol::Result,
    runtime::{self, now, string, uuid},
};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{ffi::CString, path::PathBuf};
struct Context {
    scope: String,
    path: PathBuf,
}
struct Pending {
    task: String,
    run: String,
    deadline: i64,
    timed_out: bool,
}
#[derive(Default)]
pub struct Schedules {
    pending: Option<Pending>,
    wake: i64,
}

fn local(ms: i64) -> libc::tm {
    let sec = ms / 1000;
    // SAFETY: localtime_r writes into the calling thread's private tm.
    unsafe {
        let mut out = std::mem::zeroed();
        libc::localtime_r(&sec, &mut out);
        out
    }
}
fn label(ms: i64) -> String {
    let t = local(ms);
    format!(
        "{:04}-{:02}-{:02} {:02}:{:02}",
        t.tm_year + 1900,
        t.tm_mon + 1,
        t.tm_mday,
        t.tm_hour,
        t.tm_min
    )
}
fn time(job: &Value) -> Result<(i32, i32)> {
    let t = string(job, "time").as_bytes();
    if t.len() != 5 || t[2] != b':' || ![t[0], t[1], t[3], t[4]].iter().all(u8::is_ascii_digit) {
        return Err("invalid");
    }
    let h = (t[0] - 48) * 10 + t[1] - 48;
    let m = (t[3] - 48) * 10 + t[4] - 48;
    if h > 23 || m > 59 {
        return Err("invalid");
    }
    Ok((h as i32, m as i32))
}
fn valid(j: &Value) -> bool {
    let ok = |k: &str, n| {
        let text = string(j, k);
        !text.trim().is_empty()
            && !text
                .chars()
                .any(|c| c.is_control() && !matches!(c, '\n' | '\t'))
            && j[k].to_string().len() <= n
    };
    ok("name", 182)
        && ok("prompt", 1538)
        && matches!(string(j, "mode"), "read" | "write")
        && matches!(
            string(j, "repeat"),
            "daily" | "weekly" | "hourly" | "weekdays"
        )
        && time(j).is_ok()
        && j["day"].as_u64().is_some_and(|n| n < 7)
}
fn next(job: &Value, after: i64) -> Result<i64> {
    let (h, m) = time(job)?;
    let t = local(after);
    for days in 0..=7 {
        let mut d = t;
        d.tm_mday += days;
        d.tm_sec = 0;
        d.tm_isdst = -1;
        if job["repeat"] == "hourly" {
            d.tm_hour += 1;
            d.tm_min = 0
        } else {
            d.tm_hour = h;
            d.tm_min = m
        }
        // SAFETY: mktime accepts a normalized or overflowed local date.
        let value = unsafe { libc::mktime(&mut d) } * 1000;
        if value <= after
            || job["repeat"] == "weekdays" && matches!(d.tm_wday, 0 | 6)
            || job["repeat"] == "weekly" && job["day"] != d.tm_wday
        {
            continue;
        }
        return Ok(value);
    }
    Err("invalid")
}
fn scope(user: &str, tenant: &str, project: &str) -> Result<String> {
    // std::fs::Metadata::created() is unavailable on some musl builds.
    // Read both values atomically through Linux statx, just as libuv did.
    let name = CString::new(project).map_err(|_| "automation_storage")?;
    let mut info = std::mem::MaybeUninit::<libc::statx>::zeroed();
    // SAFETY: name is NUL-terminated, info has the kernel statx layout and the
    // pointer is only read after a successful syscall.
    let rc = unsafe {
        libc::syscall(
            libc::SYS_statx,
            libc::AT_FDCWD,
            name.as_ptr(),
            libc::AT_SYMLINK_NOFOLLOW,
            libc::STATX_INO | libc::STATX_TYPE | libc::STATX_BTIME,
            info.as_mut_ptr(),
        )
    };
    if rc != 0 {
        return Err("automation_storage");
    }
    let info = unsafe { info.assume_init() };
    if info.stx_mask & libc::STATX_INO == 0
        || (info.stx_mode as u32 & libc::S_IFMT) != libc::S_IFDIR
    {
        return Err("automation_storage");
    }
    let birth_time = info.stx_btime;
    let ms = birth_time.tv_sec as f64 * 1000.0 + birth_time.tv_nsec as f64 / 1e6;
    // Match JSON.stringify's integer formatting as well as fractional birthtimeMs.
    let birth = if ms.fract() == 0.0 {
        json!(ms as u64)
    } else {
        json!(ms)
    };
    let text = json!([user, tenant, project, info.stx_ino, birth]).to_string();
    Ok(format!("{:x}", Sha256::digest(text.as_bytes())))
}
impl Context {
    fn new(ws: &Instance) -> Result<Self> {
        if ws.fallback {
            return Err("project_changed");
        }
        let profile = ws
            .server
            .request("account/read", json!({"refreshToken":false}), 3500)
            .map_err(|_| "automation_account")?;
        let s = ws
            .server
            .request(
                "accountSession/list",
                json!({"refreshWorkspaceMetadata":false}),
                3500,
            )
            .map_err(|_| "automation_account")?;
        let sessions = s["sessions"].as_array().ok_or("automation_account")?;
        let active = sessions.iter().find(|v| v["isActive"] == true);
        let a = &profile["account"];
        let session = active.unwrap_or(&Value::Null);
        if a["type"] != "chatgpt"
            || !sessions.is_empty() && active.is_none()
            || session["email"].is_string()
                && a["email"].is_string()
                && session["email"] != a["email"]
        {
            return Err("automation_account");
        }
        let user = session["userId"]
            .as_str()
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| string(a, "email"));
        let tenant = session["selectedWorkspaceAccountId"]
            .as_str()
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| string(a, "workspaceName"));
        if user.is_empty() || !ws.connected() {
            return Err("automation_account");
        }
        let scope = scope(user, tenant, &ws.project.project)?;
        let dir = ws.project.dir().join("automations");
        runtime::secure_dir(&dir, 0, 0, 0o700).map_err(|_| "automation_storage")?;
        Ok(Self {
            path: dir.join(format!("{scope}.json")),
            scope,
        })
    }
    fn read(&self) -> Result<Value> {
        let Some(contents) = runtime::read(&self.path, 65536).map_err(|_| "automation_storage")?
        else {
            return Ok(json!({"version":1,"jobs":[],"runs":[]}));
        };
        let v: Value = serde_json::from_str(&contents).map_err(|_| "automation_storage")?;
        if v["version"] != 1
            || !v["jobs"].as_array().is_some_and(|a| {
                a.len() <= 16
                    && a.iter().all(|j| {
                        valid(j)
                            && j["next"].is_i64()
                            && j["enabled"].is_boolean()
                            && j["id"].is_string()
                            && j["revision"].is_string()
                    })
            })
            || !v["runs"]
                .as_array()
                .is_some_and(|a| a.len() <= 24 && a.iter().all(|r| r.is_object()))
        {
            return Err("automation_storage");
        }
        Ok(v)
    }
    fn save(&self, state: &Value) -> Result<()> {
        let bytes = state.to_string();
        if bytes.len() > 65536 {
            return Err("automation_storage");
        }
        runtime::save(&self.path, bytes.as_bytes()).map_err(|_| "automation_storage")
    }
}
impl Schedules {
    fn settle(&mut self, ws: &Instance, c: &Context, state: &mut Value) -> Result<()> {
        let Some(p) = &mut self.pending else {
            return Ok(());
        };
        let (thread, status, active, waiting) = {
            let mut tasks = ws.tasks.lock().unwrap();
            if let Ok(task) = tasks.get(&p.task) {
                (
                    task.thread.clone(),
                    task.state.clone(),
                    task.active(),
                    task.waiting(),
                )
            } else {
                (String::new(), String::from("interrupted"), false, false)
            }
        };
        if active && now() > p.deadline {
            p.timed_out = true;
            if status == "running" {
                let _ = ws.stop(&p.task, &thread);
            }
        }
        if let Some(run) = state["runs"]
            .as_array_mut()
            .unwrap()
            .iter_mut()
            .find(|r| r["id"] == p.run)
        {
            if !thread.is_empty() {
                run["thread"] = json!(thread)
            }
            run["state"] = json!(if active {
                if waiting {
                    "waiting"
                } else {
                    "running"
                }
            } else if p.timed_out {
                "timeout"
            } else {
                &status
            });
            if !active {
                c.save(state)?
            }
        }
        if !active {
            self.pending = None
        }
        Ok(())
    }
    fn launch(
        &mut self,
        ws: &Instance,
        c: &Context,
        v: &mut Value,
        i: usize,
        scheduled: bool,
    ) -> Result<()> {
        if self.pending.is_some() || ws.tasks.lock().unwrap().active() {
            return Err("busy");
        }
        let job = v["jobs"][i].clone();
        if job["mode"] == "write" && crate::terminal::writing(&ws.server) {
            return Err("writer_busy");
        }
        let now = now();
        let id = uuid();
        if scheduled {
            v["jobs"][i]["next"] = json!(next(&job, now)?)
        }
        let runs = v["runs"].as_array_mut().unwrap();
        runs.insert(
            0,
            json!({"id":id,"at":now,"state":"running","thread":"","read":false,"name":job["name"]}),
        );
        runs.truncate(24);
        c.save(v)?;
        match ws.send(
            &json!({"text":job["prompt"],"mode":job["mode"],"thread":""}),
            "",
        ) {
            Ok(out) => {
                self.pending = Some(Pending {
                    task: string(&out, "task").into(),
                    run: id,
                    deadline: now + 1800000,
                    timed_out: false,
                });
                v["runs"][0]["thread"] = out["thread"].clone();
                c.save(v)
            }
            Err(e) => {
                v["runs"][0]["state"] = json!("failed");
                c.save(v)?;
                Err(e)
            }
        }
    }
    pub fn execute(&mut self, ws: &Instance, command: &str, p: &Value) -> Result<Value> {
        let c = Context::new(ws)?;
        if command != "list" && p["scope"] != c.scope {
            return Err("automation_changed");
        }
        let mut v = c.read()?;
        self.settle(ws, &c, &mut v)?;
        let pending = |r: &Value| self.pending.as_ref().is_some_and(|t| t.run == r["id"]);
        match command {
            "list" => {}
            "open" | "dismiss" => {
                let runs = v["runs"].as_array_mut().unwrap();
                let i = runs
                    .iter()
                    .position(|r| r["id"] == p["id"])
                    .ok_or("automation_changed")?;
                if command == "open" {
                    let thread = string(&runs[i], "thread").to_owned();
                    if thread.is_empty() {
                        return Err("history");
                    }
                    if !pending(&runs[i]) {
                        runs[i]["read"] = json!(true);
                        c.save(&v)?
                    }
                    return Ok(json!({"thread":thread}));
                }
                if pending(&runs[i]) {
                    return Err("busy");
                }
                runs.remove(i);
            }
            "read_all" => {
                for r in v["runs"].as_array_mut().unwrap() {
                    if !pending(r) {
                        r["read"] = json!(true)
                    }
                }
            }
            _ => {
                let jobs = v["jobs"].as_array_mut().unwrap();
                let index = jobs
                    .iter()
                    .position(|j| j["id"] == p["id"] && j["revision"] == p["revision"]);
                if index.is_none() && (command != "save" || !string(p, "id").is_empty()) {
                    return Err("automation_changed");
                }
                let i = index.unwrap_or_default();
                match command {
                    "save" => {
                        if !valid(p) {
                            return Err("invalid");
                        }
                        if p["mode"] == "write" && !ws.project.can_write {
                            return Err("project_readonly");
                        }
                        if index.is_none() {
                            if jobs.len() >= 16 {
                                return Err("automation_limit");
                            }
                            jobs.insert(0, json!({"id":uuid(),"enabled":true}))
                        }
                        for k in ["name", "prompt", "mode", "time", "repeat", "day"] {
                            jobs[i][k] = p[k].clone()
                        }
                        jobs[i]["revision"] = json!(uuid());
                        jobs[i]["next"] = json!(next(&jobs[i], now())?);
                    }
                    "toggle" => {
                        let j = &mut jobs[i];
                        if j["enabled"] == false && j["mode"] == "write" && !ws.project.can_write {
                            return Err("project_readonly");
                        }
                        j["enabled"] = json!(j["enabled"] == false);
                        j["next"] = json!(next(j, now())?);
                        j["revision"] = json!(uuid());
                    }
                    "remove" => {
                        jobs.remove(i);
                    }
                    "run" => self.launch(ws, &c, &mut v, i, false)?,
                    _ => return Err("invalid"),
                }
            }
        }
        if command != "list" {
            c.save(&v)?;
            self.wake = 0;
        }
        for j in v["jobs"].as_array_mut().unwrap() {
            j["nextLabel"] = json!(label(j["next"].as_i64().unwrap()))
        }
        for r in v["runs"].as_array_mut().unwrap() {
            if matches!(string(r, "state"), "running" | "waiting")
                && self.pending.as_ref().is_none_or(|p| p.run != r["id"])
            {
                r["state"] = json!("interrupted")
            }
            r["when"] = json!(label(r["at"].as_i64().unwrap_or(0)));
        }
        v["scope"] = json!(c.scope);
        v["now"] = json!(label(now()));
        Ok(v)
    }
    pub fn tick(&mut self, ws: &Instance) {
        if now() < self.wake || !ws.project.dir().join("automations").exists() {
            return;
        }
        self.wake = now() + 15000;
        let Ok(c) = Context::new(ws) else { return };
        let Ok(mut state) = c.read() else { return };
        if self.settle(ws, &c, &mut state).is_err()
            || self.pending.is_some()
            || ws.tasks.lock().unwrap().active()
        {
            return;
        }
        let mut dirty = false;
        let now = now();
        let mut candidate = None;
        for (i, j) in state["jobs"].as_array_mut().unwrap().iter_mut().enumerate() {
            if j["enabled"] != true {
                continue;
            }
            let due = j["next"].as_i64().unwrap();
            if due < now - 600000 {
                let Ok(next) = next(j, now) else { return };
                j["next"] = json!(next);
                dirty = true;
            } else if candidate.is_none_or(|(_, last)| due < last) {
                candidate = Some((i, due))
            }
        }
        if dirty && c.save(&state).is_err() {
            return;
        }
        if let Some((i, t)) = candidate {
            if t <= now {
                let _ = self.launch(ws, &c, &mut state, i, true);
            } else {
                self.wake = t.min(now + 300000)
            }
        } else {
            self.wake = now + 300000
        }
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn calendar_is_local_and_strictly_future() {
        let mut v = json!({"time":"12:34","repeat":"daily","day":1});
        let at = next(&v, now()).unwrap();
        assert!(label(at).ends_with("12:34"));
        assert!(next(&v, at).unwrap() > at);
        v["repeat"] = json!("weekly");
        assert_eq!(local(next(&v, at).unwrap()).tm_wday, 1);
        v["repeat"] = json!("weekdays");
        assert!((1..=5).contains(&local(next(&v, at).unwrap()).tm_wday));
        v["repeat"] = json!("hourly");
        assert_eq!(local(next(&v, at).unwrap()).tm_min, 0);
    }
    #[test]
    fn jobs_require_valid_authority_and_time() {
        let mut v = json!({"name":"job","prompt":"check","mode":"read","time":"00:00","repeat":"daily","day":0});
        assert!(valid(&v));
        v["time"] = json!("24:01");
        assert!(!valid(&v));
        v["time"] = json!("00:00");
        v["mode"] = json!("admin");
        assert!(!valid(&v))
    }
}
