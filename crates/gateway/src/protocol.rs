//! The LuCI proxy authorizes the HTTP request and supplies the outer session.
//! Never forward browser-selected identity, method names or extra parameters.
use serde_json::{json, Value};
use std::time::Duration;

pub type Result<T> = std::result::Result<T, &'static str>;

pub struct Request {
    pub body: Vec<u8>,
    pub operation: Operation,
    pub timeout: Duration,
}

pub enum Operation {
    Forward,
    Wait(String),
    Folders { expected: String, path: String },
}

pub fn fields(method: &str) -> Result<&'static [(&'static str, usize)]> {
    Ok(match method {
        "workspace" => &[("thread", 128)],
        "workspace_wait" => &[("thread", 128), ("revision", 16)],
        "host_open" => &[("expected", 4096), ("confirm", 4)],
        "host_close" => &[],
        "setup" => &[("volume", 1024)],
        "login" | "cancel_login" | "logout" => &[],
        "send" => &[
            ("thread", 128),
            ("text", 12000),
            ("mode", 8),
            ("model", 256),
            ("effort", 32),
            ("images", 256),
            ("submission", 32),
            ("expected", 4096),
            ("references", 1024),
            ("collaboration", 16),
        ],
        "upload" => &[
            ("upload", 32),
            ("type", 32),
            ("size", 8),
            ("offset", 8),
            ("data", 27308),
        ],
        "stop" => &[("thread", 128), ("task", 128)],
        "answer" => &[("task", 128), ("token", 128), ("answers", 25000)],
        "change_project" => &[("path", 4096)],
        "thread_action" => &[
            ("command", 32),
            ("thread", 128),
            ("value", 160),
            ("expected", 4096),
        ],
        "catalog" => &[("kind", 32)],
        "plugin_action" => &[("command", 32), ("key", 256), ("expected", 4096)],
        "desktop" => &[("command", 32), ("payload", 25000), ("expected", 4096)],
        "automation" => &[("command", 32), ("payload", 8192), ("expected", 4096)],
        "project_tools" => &[
            ("command", 32),
            ("payload", 28000),
            ("expected", 4096),
            ("mode", 8),
        ],
        _ => return Err("invalid"),
    })
}

fn optional(method: &str, name: &str) -> bool {
    matches!(
        (method, name),
        (
            "send",
            "model"
                | "effort"
                | "images"
                | "submission"
                | "expected"
                | "references"
                | "collaboration"
        ) | ("catalog", "kind")
            | ("stop", "task")
    )
}

fn allowed_command(method: &str, command: &str) -> bool {
    match method {
        "desktop" => matches!(
            command,
            "open" | "search" | "history" | "usage" | "steer" | "fork" | "revert" | "folders"
        ),
        "automation" => matches!(
            command,
            "list" | "open" | "dismiss" | "read_all" | "save" | "toggle" | "remove" | "run"
        ),
        "project_tools" => matches!(
            command,
            "list"
                | "search"
                | "read"
                | "save"
                | "run"
                | "status"
                | "refs"
                | "diff"
                | "init"
                | "stage"
                | "unstage"
                | "create_branch"
                | "switch_branch"
                | "commit"
                | "pty_open"
                | "pty_read"
                | "pty_write"
                | "pty_resize"
                | "pty_close"
                | "remote_info"
                | "remote_push"
                | "remote_list"
                | "remote_create"
        ),
        "thread_action" => matches!(
            command,
            "delete" | "archive" | "unarchive" | "rename" | "fork" | "compact" | "review"
        ),
        "plugin_action" => matches!(
            command,
            "add_marketplace" | "install" | "remove" | "enable" | "disable"
        ),
        _ => false,
    }
}

fn valid(field: &str, text: &str, method: &str) -> bool {
    match field {
        "command" => allowed_command(method, text),
        "mode" => matches!(text, "read" | "write"),
        "kind" => matches!(
            text,
            "skills" | "apps" | "plugins" | "archived" | "mcp" | "mention"
        ),
        "revision" => {
            text.is_empty() || (text.len() == 16 && text.bytes().all(|b| b.is_ascii_hexdigit()))
        }
        "payload" | "images" | "references" | "answers" => {
            let Ok(data) = serde_json::from_str::<Value>(text) else {
                return false;
            };
            if field == "payload" {
                data.is_object()
            } else {
                data.is_array()
            }
        }
        _ => !text.contains('\0'),
    }
}

pub fn parse(line: &[u8]) -> Result<Request> {
    let envelope = serde_json::from_slice::<Value>(line).map_err(|_| "invalid")?;
    let session = envelope["session"].as_str().ok_or("access")?;
    if session.len() != 32
        || !session.bytes().all(|b| b.is_ascii_hexdigit())
        || session.bytes().all(|b| b == b'0')
    {
        return Err("access");
    }
    let host = envelope.get("host");
    if envelope.as_object().map(|obj| obj.len()) != Some(if host.is_some() { 4 } else { 3 }) {
        return Err("invalid");
    }
    let method = envelope["method"].as_str().ok_or("invalid")?;
    let schema = fields(method)?;
    let mut params = envelope["params"].as_object().ok_or("invalid")?.clone();
    // Only the root-owned LuCI relay can set the outer field. In particular it
    // cannot be supplied by an ordinary method's params or the rpcd bridge.
    if let Some(capability) = host {
        if params.contains_key("session") {
            return Err("invalid");
        }
        crate::host::validate(method, capability, &envelope["params"])?;
    } else if matches!(method, "host_open" | "host_close") {
        return Err("access");
    }
    params.remove("session");
    if params
        .keys()
        .any(|key| !schema.iter().any(|&(name, _)| key == name))
    {
        return Err("invalid");
    }
    for &(name, limit) in schema {
        if !params.contains_key(name) && optional(method, name) {
            continue;
        }
        let text = params.get(name).and_then(Value::as_str).ok_or("invalid")?;
        if text.len() > limit || !valid(name, text, method) {
            return Err("invalid");
        }
    }
    let operation = match method {
        "workspace_wait" => {
            Operation::Wait(params["revision"].as_str().ok_or("invalid")?.to_owned())
        }
        "desktop" if params["command"] == "folders" => {
            let object: Value = serde_json::from_str(params["payload"].as_str().ok_or("invalid")?)
                .map_err(|_| "invalid")?;
            if object.as_object().map(|v| v.len()) != Some(1) {
                return Err("invalid");
            }
            let path = object["path"].as_str().ok_or("invalid")?;
            if !path.is_empty() && !crate::folders::valid_path(path) {
                return Err("project");
            }
            Operation::Folders {
                path: path.to_owned(),
                expected: params["expected"].as_str().ok_or("invalid")?.to_owned(),
            }
        }
        _ => Operation::Forward,
    };
    let method = match &operation {
        Operation::Forward => method,
        _ => {
            if matches!(operation, Operation::Folders { .. }) {
                params.clear();
                params.insert("thread".into(), Value::String(String::new()));
            } else {
                params.remove("revision");
            }
            "workspace"
        }
    };
    if host.is_some()
        || matches!(
            method,
            "workspace" | "send" | "upload" | "desktop" | "automation" | "project_tools"
        )
    {
        params.insert(
            "session".to_owned(),
            Value::String(session.to_ascii_lowercase()),
        );
    }
    let mut request = json!({ "method": method, "params": params });
    if let Some(key) = host {
        request["host"] = key.clone();
    }
    let body = serde_json::to_vec(&request).map_err(|_| "invalid")?;
    // Bound memory before decoding nested string fields.
    if body.len() > 32768 {
        return Err("invalid");
    }
    let timeout = match method {
        "thread_action" | "plugin_action" | "desktop" | "project_tools" | "automation" | "send"
        | "login" | "cancel_login" | "logout" | "host_open" => 27,
        _ => 6,
    };
    Ok(Request {
        body,
        operation,
        timeout: Duration::from_secs(timeout),
    })
}
