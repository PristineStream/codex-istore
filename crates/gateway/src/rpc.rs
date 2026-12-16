//! rpcd compatibility entry point. The Web frontend uses the authenticated
//! LuCI controller. Direct ubus callers pass through the same validator.
use crate::{protocol, runtime, transport, LISTEN};
use serde_json::{json, Value};
use std::{
    io::{Read, Write},
    os::unix::net::UnixStream,
    process::ExitCode,
    time::{Duration, Instant},
};
const METHODS: &[&str] = &[
    "status",
    "workspace",
    "setup",
    "login",
    "cancel_login",
    "logout",
    "send",
    "upload",
    "stop",
    "answer",
    "change_project",
    "thread_action",
    "desktop",
    "project_tools",
    "automation",
    "catalog",
    "plugin_action",
];
fn describe() -> Value {
    let mut methods = json!({});
    for method in METHODS {
        let mut obj = json!({});
        for &(field, _) in protocol::fields(method).unwrap_or_default() {
            obj[field] = json!("")
        }
        methods[method] = obj;
    }
    methods
}
fn call(method: &str) -> protocol::Result<Value> {
    if method == "status" {
        return runtime::status();
    }
    let mut input = Vec::new();
    std::io::stdin()
        .take(65537)
        .read_to_end(&mut input)
        .map_err(|_| "invalid")?;
    if input.len() > 65536 {
        return Err("invalid");
    }
    let mut params: Value = serde_json::from_slice(&input).map_err(|_| "invalid")?;
    let session = params
        .as_object_mut()
        .and_then(|p| p.remove("ubus_rpc_session"))
        .ok_or("access")?;
    let mut text = json!({"session":session,"method":method,"params":params}).to_string();
    text.push('\n');
    let mut stream = UnixStream::connect(LISTEN).map_err(|_| "service")?;
    stream
        .set_write_timeout(Some(Duration::from_secs(3)))
        .map_err(|_| "service")?;
    stream.write_all(text.as_bytes()).map_err(|_| "service")?;
    let out = transport::frame(
        &stream,
        262144,
        Instant::now() + Duration::from_secs(29),
        true,
    )
    .map_err(|_| "service")?;
    serde_json::from_slice(&out).map_err(|_| "service")
}
pub fn run(args: impl Iterator<Item = std::ffi::OsString>) -> ExitCode {
    let args: Vec<_> = args.map(|v| v.to_string_lossy().into_owned()).collect();
    let value = match args.as_slice() {
        [action] if action == "list" => describe(),
        [action, method] if action == "call" && METHODS.contains(&method.as_str()) => {
            call(method).unwrap_or_else(|code| json!({"error":code}))
        }
        _ => return ExitCode::FAILURE,
    };
    println!(
        "{}",
        if value == json!({}) {
            json!({"ok":true})
        } else {
            value
        }
    );
    ExitCode::SUCCESS
}
