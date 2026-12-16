use serde_json::{json, Value};
use std::fs::{self, DirBuilder};
use std::io::{Read, Write};
use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::mpsc::{self, Receiver};
use std::thread;
use std::time::{Duration, Instant};

const SESSION: &str = "0123456789abcdef0123456789abcdef";
static SEQUENCE: AtomicUsize = AtomicUsize::new(0);

struct Gateway {
    dir: PathBuf,
    child: Child,
    requests: Receiver<Value>,
}

impl Gateway {
    fn start(mut respond: impl FnMut(&Value) -> Vec<u8> + Send + 'static) -> Self {
        let index = SEQUENCE.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!("gateway-{}-{index}", std::process::id()));
        DirBuilder::new().mode(0o700).create(&dir).unwrap();
        let backend = dir.join("service.sock");
        let api = dir.join("web/api.sock");
        let listener = UnixListener::bind(&backend).unwrap();
        let (inbox, requests) = mpsc::channel();
        thread::spawn(move || {
            for client in listener.incoming() {
                let mut socket = client.unwrap();
                socket
                    .set_read_timeout(Some(Duration::from_secs(2)))
                    .unwrap();
                let mut data = Vec::new();
                socket.read_to_end(&mut data).unwrap();
                if data.is_empty() {
                    break;
                }
                let request: Value = serde_json::from_slice(&data).unwrap();
                let response = respond(&request);
                inbox.send(request).unwrap();
                let _ = socket.write_all(&response);
            }
        });
        let child = Command::new(env!("CARGO_BIN_EXE_codex-istore-web"))
            .arg("--service")
            .arg(&backend)
            .arg("--listen")
            .arg(&api)
            .spawn()
            .unwrap();
        let fixture = Self {
            dir,
            child,
            requests,
        };
        for _ in 0..200 {
            // bind creates the node before listen. Wait for the gateway's
            // post-listen permission change before connecting a client.
            if fs::metadata(&api).is_ok_and(|m| m.permissions().mode() & 0o777 == 0o600) {
                return fixture;
            }
            thread::sleep(Duration::from_millis(5));
        }
        panic!("gateway did not start");
    }

    fn endpoint(&self) -> PathBuf {
        self.dir.join("web/api.sock")
    }

    fn call(&self, method: &str, params: Value) -> Value {
        request(
            self.endpoint(),
            json!({"method": method, "params": params, "session": SESSION}),
        )
    }
}

impl Drop for Gateway {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        // Wake the fake service so its blocking accept can return.
        let _ = UnixStream::connect(self.dir.join("service.sock"));
        let _ = fs::remove_dir_all(&self.dir);
    }
}

fn request(path: PathBuf, envelope: Value) -> Value {
    let mut socket = UnixStream::connect(path).unwrap();
    socket
        .set_read_timeout(Some(Duration::from_secs(13)))
        .unwrap();
    writeln!(socket, "{envelope}").unwrap();
    // Like the ucode proxy, keep the write half open while waiting for the reply.
    let mut reply = String::new();
    socket.read_to_string(&mut reply).unwrap();
    assert!(reply.ends_with('\n'));
    assert_eq!(reply.lines().count(), 1);
    serde_json::from_str(&reply).unwrap()
}

#[test]
fn socket_permissions_and_session_override() {
    let server = Gateway::start(|_| b"{}".to_vec());
    assert_eq!(
        fs::metadata(server.endpoint())
            .unwrap()
            .permissions()
            .mode()
            & 0o777,
        0o600
    );
    let result = server.call(
        "send",
        json!({"thread":"","text":"请解释","mode":"read","session":"forged"}),
    );
    assert_eq!(result, json!({}));
    let forwarded = server.requests.try_recv().unwrap();
    assert_eq!(
        forwarded,
        json!({"method":"send","params":{
            "thread":"","text":"请解释","mode":"read","session":SESSION
        }})
    );
    let data = "A".repeat(27308);
    let upload = json!({"upload":"a".repeat(32), "type":"image/png", "size":"20480", "offset":"0", "data":data});
    assert_eq!(server.call("upload", upload), json!({}));
    assert_eq!(
        server.requests.try_recv().unwrap()["params"]["session"],
        SESSION
    );
}

#[test]
fn invalid_requests_never_reach_the_service() {
    let server = Gateway::start(|_| b"{}".to_vec());
    for session in [
        json!(null),
        json!("0".repeat(32)),
        json!("f".repeat(31)),
        json!("g".repeat(32)),
    ] {
        let result = request(
            server.endpoint(),
            json!({"session":session,"method":"logout","params":{}}),
        );
        assert_eq!(result, json!({"error":"access"}));
    }
    for (method, params) in [
        ("command/exec", json!({})),
        ("status", json!({})),
        ("login", json!({"ubus_rpc_session": SESSION})),
        ("workspace", json!({"thread":42})),
        ("workspace_wait", json!({"thread":"", "revision":"invalid"})),
        ("catalog", json!({"kind":"unknown"})),
        ("send", json!({"thread":"","mode":"read"})),
        ("send", json!({"thread":"","text":"ok","mode":"root"})),
        (
            "send",
            json!({"thread":"","text":"字".repeat(4001),"mode":"read"}),
        ),
        (
            "send",
            json!({"thread":"","text":"\t".repeat(12000),"mode":"read","images":"{}"}),
        ),
        (
            "project_tools",
            json!({"command":"exec","mode":"read","expected":"x","payload":"{}"}),
        ),
        (
            "desktop",
            json!({"command":"search","expected":"x","payload":"[]"}),
        ),
        (
            "automation",
            json!({"command":"save","expected":"x","payload":"{bad json"}),
        ),
    ] {
        assert_eq!(
            server.call(method, params),
            json!({"error":"invalid"}),
            "{method}"
        );
    }
    assert!(server.requests.try_recv().is_err());
}

#[test]
fn folder_requests_require_a_current_authenticated_project_snapshot() {
    let mut n = 0;
    let server = Gateway::start(move |_| {
        n += 1;
        let auth = if n == 1 { "signed_out" } else { "connected" };
        let project = if n == 2 { "/other" } else { "/workspace" };
        let state = if n == 3 { "starting" } else { "ready" };
        json!({"serverState": state, "auth":{"state":auth}, "project":project})
            .to_string()
            .into_bytes()
    });
    let folders = |path: &str| {
        server.call("desktop", json!({
        "command":"folders", "payload":json!({"path":path}).to_string(), "expected":"/workspace"
    }))
    };
    assert_eq!(folders("/mnt/disk/../other"), json!({"error":"project"}));
    assert!(server.requests.try_recv().is_err());
    for code in ["signed_out", "project_changed", "server"] {
        assert_eq!(folders(""), json!({"error":code}));
        assert_eq!(
            server.requests.try_recv().unwrap(),
            json!({"method":"workspace","params":{"thread":"","session":SESSION}})
        );
    }
}

#[test]
fn unavailable_or_malformed_service_never_exposes_raw_payloads() {
    let server = Gateway::start(|req| match req["method"].as_str() {
        Some("workspace") => b"invalid private credentials".to_vec(),
        Some("login") => vec![b'x'; 262145],
        Some("cancel_login") => br#"{"error":"login","detail":"private"}"#.to_vec(),
        Some("catalog") => br#"{"error":"Token: private"}"#.to_vec(),
        _ => b"[]".to_vec(),
    });
    for (method, params) in [
        ("workspace_wait", json!({"thread":"", "revision":""})),
        ("login", json!({})),
        ("logout", json!({})),
        ("catalog", json!({"kind":"skills"})),
    ] {
        assert_eq!(server.call(method, params), json!({"error":"service"}));
    }
    assert_eq!(
        server.call("cancel_login", json!({})),
        json!({"error":"login"})
    );
    let service = server.dir.join("service.sock");
    let offline = server.dir.join("offline.sock");
    fs::rename(&service, &offline).unwrap();
    assert_eq!(server.call("login", json!({})), json!({"error":"service"}));
    fs::rename(offline, service).unwrap();
}

#[test]
fn extensions_forward_only_valid_commands_and_bound_payloads() {
    let server = Gateway::start(|_| b"{}".to_vec());
    for (method, params) in [
        (
            "desktop",
            json!({"command":"search","payload":"{}","expected":"/mnt/data/project"}),
        ),
        (
            "automation",
            json!({"command":"list","payload":"{}","expected":"/mnt/data/project"}),
        ),
        (
            "project_tools",
            json!({"command":"save","mode":"write","expected":"/mnt/data/project",
            "payload":json!({"path":"README","text":"文".repeat(4096)}).to_string()}),
        ),
    ] {
        assert_eq!(server.call(method, params.clone()), json!({}));
        let mut expected = params;
        expected["session"] = json!(SESSION);
        assert_eq!(
            server.requests.try_recv().unwrap(),
            json!({"method":method,"params":expected})
        );
    }
    let expanded = json!({"command":"save","mode":"write","expected":"x",
        "payload":json!({"path":"README","text":"\n".repeat(12000)}).to_string()});
    assert_eq!(
        server.call("project_tools", expanded),
        json!({"error":"invalid"})
    );
    assert!(server.requests.try_recv().is_err());
}

#[test]
fn wait_compares_snapshots_and_leaves_capacity_for_stop() {
    let mut snapshots = 0;
    let server = Gateway::start(move |req| {
        if req["method"] == "stop" {
            return b"{}".to_vec();
        }
        snapshots += 1;
        let status = if snapshots < 3 {
            "running"
        } else {
            "completed"
        };
        json!({"current":{"state":status}}).to_string().into_bytes()
    });
    let first = server.call("workspace_wait", json!({"thread":"t","revision":""}));
    let revision = first["revision"].as_str().unwrap().to_owned();
    assert_eq!(revision.len(), 16);
    let forwarded = server.requests.try_recv().unwrap();
    assert_eq!(
        forwarded,
        json!({"method":"workspace","params":{"thread":"t","session":SESSION}})
    );
    let path = server.endpoint();
    let other_revision = revision.clone();
    let waiting = thread::spawn(move || {
        request(
            path,
            json!({
                "method":"workspace_wait","session":SESSION,"params":{"thread":"t","revision":other_revision}
            }),
        )
    });
    assert_eq!(
        server
            .requests
            .recv_timeout(Duration::from_secs(2))
            .unwrap(),
        forwarded
    );
    assert_eq!(
        server.call("stop", json!({"thread":"t","task":"old"})),
        json!({})
    );
    assert!(!waiting.is_finished());
    let second = waiting.join().unwrap();
    assert_eq!(second["current"]["state"], "completed");
    assert_ne!(second["revision"], revision);
}

#[test]
fn idle_wait_ends_with_an_unchanged_marker_at_ten_seconds() {
    let server = Gateway::start(|_| b"{\"current\":null,\"threads\":[]}".to_vec());
    let first = server.call("workspace_wait", json!({"thread":"","revision":""}));
    let start = Instant::now();
    let result = server.call(
        "workspace_wait",
        json!({"thread":"","revision":first["revision"]}),
    );
    assert_eq!(
        result,
        json!({"unchanged":true,"revision":first["revision"]})
    );
    assert!((9..=11).contains(&start.elapsed().as_secs()));
    assert!((5..=7).contains(&server.requests.try_iter().count()));
}

#[test]
fn startup_never_replaces_an_existing_file_or_live_socket() {
    let server = Gateway::start(|_| b"{}".to_vec());
    let file = server.dir.join("existing");
    fs::write(&file, b"keep").unwrap();
    for path in [file.clone(), server.endpoint()] {
        let status = Command::new(env!("CARGO_BIN_EXE_codex-istore-web"))
            .arg("--listen")
            .arg(path)
            .stderr(Stdio::null())
            .status()
            .unwrap();
        assert!(!status.success());
    }
    assert_eq!(fs::read(file).unwrap(), b"keep");
    assert_eq!(server.call("login", json!({})), json!({}));
}

#[test]
fn procd_restart_reclaims_a_stale_socket_after_sigterm() {
    let mut server = Gateway::start(|_| b"{}".to_vec());
    let path = server.endpoint();
    let status = Command::new("kill")
        .arg("-TERM")
        .arg(server.child.id().to_string())
        .status()
        .unwrap();
    assert!(status.success());
    server.child.wait().unwrap();
    assert!(path.exists());
    server.child = Command::new(env!("CARGO_BIN_EXE_codex-istore-web"))
        .arg("--listen")
        .arg(&path)
        .arg("--service")
        .arg(server.dir.join("service.sock"))
        .spawn()
        .unwrap();
    for _ in 0..200 {
        if UnixStream::connect(&path).is_ok() {
            assert_eq!(server.call("login", json!({})), json!({}));
            return;
        }
        thread::sleep(Duration::from_millis(5));
    }
    panic!("gateway did not reclaim stale socket");
}
