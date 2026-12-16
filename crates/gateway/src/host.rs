//! Interactive LuCI root sessions have their own server and private state.
//! The ordinary workspace, rpcd compatibility bridge and scheduler never select it.
use crate::{
    images,
    instance::Instance,
    protocol::Result,
    runtime::{self, string, Project},
};
use serde_json::{json, Value};
use std::{
    path::Path,
    sync::Arc,
    time::{Duration, Instant},
};

const DISCONNECTED: Duration = Duration::from_secs(90);
const IDLE: Duration = Duration::from_secs(30 * 60);

// Checked before any method is rewritten (including folder enumeration).
pub fn validate(method: &str, key: &Value, params: &Value) -> Result<()> {
    if method == "host_open" {
        return if key == "open"
            && params["confirm"] == "root"
            && !string(params, "expected").is_empty()
        {
            Ok(())
        } else {
            Err("access")
        };
    }
    let token = key.as_str().ok_or("access")?;
    if !images::hex(token) || token.bytes().all(|b| b == b'0') {
        return Err("access");
    }
    let command = string(params, "command");
    let allowed = match method {
        "host_close" | "workspace" | "workspace_wait" | "login" | "cancel_login" | "logout"
        | "answer" | "stop" | "upload" | "catalog" => true,
        "send" => {
            params["mode"] == "write" && matches!(string(params, "collaboration"), "" | "default")
        }
        "desktop" => command != "folders",
        "thread_action" => command != "review",
        // Never initialize a Git repository at filesystem root or run
        // unattended jobs with a tab's authority.
        "project_tools" => {
            matches!(command, "list" | "search" | "read")
                || (params["mode"] == "write"
                    && matches!(
                        command,
                        "save"
                            | "run"
                            | "pty_open"
                            | "pty_read"
                            | "pty_write"
                            | "pty_resize"
                            | "pty_close"
                    ))
        }
        _ => false,
    };
    if allowed {
        Ok(())
    } else {
        Err("host_unsupported")
    }
}

// App Server uses different field names on thread, turn and command requests.
// Only a connection born in the host lane may use this conversion.
pub fn native_policy(method: &str, params: &mut Value) -> Result<()> {
    let (field, policy) = match method {
        "thread/start" | "thread/resume" | "thread/fork" => {
            ("sandbox", json!("danger-full-access"))
        }
        "turn/start" | "thread/settings/update" | "command/exec" => {
            ("sandboxPolicy", json!({"type":"dangerFullAccess"}))
        }
        _ => return Ok(()),
    };
    let args = params.as_object_mut().ok_or("invalid")?;
    args.remove("permissions");
    args.remove("permissionProfile");
    args.insert(field.to_owned(), policy);
    Ok(())
}

pub fn project(release: &str) -> Result<Project> {
    let base = Path::new(release).parent().ok_or("storage")?.join("gui");
    runtime::secure_dir(&base, 0, 0, 0o755)?;
    let private = base.join("host");
    let home = private.join("home");
    let uploads = private.join("uploads");
    for path in [&private, &home, &uploads] {
        runtime::secure_dir(path, 0, 0, 0o700)?;
    }
    let project = Project {
        release: release.into(),
        uid: 0,
        gid: 0,
        cwd: "/".into(),
        project: "/".into(),
        can_write: true,
        home: home.to_string_lossy().into_owned(),
        images: uploads.to_string_lossy().into_owned(),
    };
    images::sweep(&project.images);
    Ok(project)
}

struct Grant {
    session: String,
    token: String,
    contact: Instant,
    activity: Instant,
}
impl Grant {
    fn new(session: &str) -> Self {
        let now = Instant::now();
        Self {
            session: session.into(),
            token: runtime::id(),
            contact: now,
            activity: now,
        }
    }
    fn expired(&self) -> bool {
        self.contact.elapsed() >= DISCONNECTED || self.activity.elapsed() >= IDLE
    }
    fn check(&mut self, token: &str, method: &str, params: &Value) -> Result<()> {
        if self.expired() || self.token != token || self.session != string(params, "session") {
            return Err("host_expired");
        }
        self.contact = Instant::now();
        let polling = matches!(method, "workspace" | "workspace_wait" | "catalog")
            || method == "project_tools"
                && matches!(string(params, "command"), "pty_read" | "pty_resize");
        if !polling {
            self.activity = self.contact;
        }
        Ok(())
    }
}

pub struct Lease {
    grant: Grant,
    pub instance: Arc<Instance>,
}
impl Lease {
    pub fn new(session: &str, instance: Arc<Instance>) -> Self {
        Self {
            grant: Grant::new(session),
            instance,
        }
    }
    pub fn receipt(&self) -> Value {
        json!({"host":self.grant.token})
    }
    pub fn expired(&self) -> bool {
        self.grant.expired() || self.instance.server.closed()
    }
    pub fn authorize(
        &mut self,
        token: &str,
        method: &str,
        params: &Value,
    ) -> Result<Arc<Instance>> {
        self.grant.check(token, method, params)?;
        Ok(self.instance.clone())
    }
}
impl Drop for Lease {
    fn drop(&mut self) {
        self.instance.close();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol;

    #[test]
    fn host_is_not_a_mode_or_a_public_rpc_parameter() {
        let mut envelope = json!({"method":"host_open","session":runtime::id(),"params":{"expected":"/mnt/disk/demo","confirm":"root"}});
        let parse = |v: &Value| protocol::parse(&serde_json::to_vec(v).unwrap());
        assert!(parse(&envelope).is_err());
        envelope["host"] = json!("open");
        assert!(parse(&envelope).is_ok());
        envelope["params"]["confirm"] = json!("yes");
        assert!(parse(&envelope).is_err());
        envelope["method"] = json!("workspace");
        envelope["params"] = json!({"thread":"","host":runtime::id()});
        envelope.as_object_mut().unwrap().remove("host");
        assert!(parse(&envelope).is_err());
        envelope["method"] = json!("send");
        envelope["params"] = json!({"thread":"","text":"test","mode":"host"});
        assert!(parse(&envelope).is_err());
        for method in ["setup", "change_project", "automation", "plugin_action"] {
            assert!(validate(method, &json!(runtime::id()), &json!({})).is_err());
        }
        assert!(validate(
            "send",
            &json!(runtime::id()),
            &json!({"mode":"write","collaboration":"plan"})
        )
        .is_err());
        assert!(validate(
            "project_tools",
            &json!(runtime::id()),
            &json!({"mode":"read","command":"pty_open"})
        )
        .is_err());
    }

    #[test]
    fn different_tabs_sessions_and_expired_grants_cannot_resume_host_access() {
        let owner = runtime::id();
        let mut a = Grant::new(&owner);
        let b = Grant::new(&owner);
        let token = a.token.clone();
        let now = a.contact;
        let p = json!({"session":owner});
        assert_eq!(a.check(&b.token, "send", &p), Err("host_expired"));
        assert_eq!(
            a.check(&token, "workspace", &json!({"session":runtime::id()})),
            Err("host_expired")
        );
        assert_eq!(now, a.contact);
        a.check(&token, "workspace", &p).unwrap();
        assert_eq!(a.activity, now);
        a.activity -= IDLE;
        assert_eq!(a.check(&token, "send", &p), Err("host_expired"));
        a.activity = Instant::now();
        a.contact -= DISCONNECTED;
        assert!(a.expired());
    }

    #[test]
    fn native_modes_have_no_conflicting_sandbox_profiles() {
        for method in [
            "thread/start",
            "thread/resume",
            "turn/start",
            "command/exec",
        ] {
            let mut p = json!({"permissions":"istore-write","permissionProfile":"istore-read"});
            native_policy(method, &mut p).unwrap();
            assert!(p.get("permissions").is_none() && p.get("permissionProfile").is_none());
            if method.starts_with("thread") {
                assert_eq!(p["sandbox"], "danger-full-access");
            } else {
                assert_eq!(p["sandboxPolicy"]["type"], "dangerFullAccess");
            }
        }
    }

    #[test]
    #[ignore = "requires an isolated offline container with the pinned CLI at /runtime/cli"]
    fn native_host_in_disposable_container() {
        use crate::tools;
        use base64::{engine::general_purpose::STANDARD, Engine};
        assert_eq!(std::env::var("ISTORE_DISPOSABLE_TEST").as_deref(), Ok("1"));
        let ws = Instance::open_host(project("/runtime/cli").unwrap()).unwrap();
        let owner = runtime::id();
        let lease = Lease::new(&owner, ws.clone());
        let v = ws
            .snapshot(json!({"hostMode":true}), &json!({"thread":""}))
            .unwrap();
        assert_eq!(v["project"], "/");
        assert_eq!(v["canWrite"], true);
        assert_eq!(v["auth"]["state"], "signed_out");
        let server = &ws.server;
        let thread=server.request("thread/start",json!({"permissions":"istore-write","approvalPolicy":"never","cwd":"/","ephemeral":true}),8000).unwrap();
        assert_eq!(thread["sandbox"]["type"], "dangerFullAccess");
        let tool = |command: &str, p: Value| {
            tools::handle(&ws.project, server, &owner, command, &p, true).unwrap()
        };
        let dir = tool("list", json!({"path":"etc"}));
        assert!(dir["files"]
            .as_array()
            .unwrap()
            .iter()
            .any(|v| v["name"] == "config"));
        let tty = tool("pty_open", json!({"cols":80,"rows":24}));
        let id = &tty["id"];
        tool(
            "pty_write",
            json!({"id":id,"data":STANDARD.encode("printf 'uid=%s cwd=%s\\n' \"$(id -u)\" \"$PWD\"\n")}),
        );
        let mut output = Vec::new();
        let mut cursor = json!(0);
        for _ in 0..8 {
            let r = tool("pty_read", json!({"id":id,"cursor":cursor}));
            output.extend(STANDARD.decode(string(&r, "data")).unwrap());
            cursor = r["cursor"].clone();
            if String::from_utf8_lossy(&output).contains("uid=0 cwd=/") {
                break;
            }
        }
        assert!(String::from_utf8_lossy(&output).contains("uid=0 cwd=/"));
        drop(lease);
        assert!(server.closed());
        assert!(!crate::terminal::writing(server));
    }
}
