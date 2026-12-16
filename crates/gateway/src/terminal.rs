//! Interactive terminals are long-lived App Server command/exec requests.
//! The browser receives a capability bound to its authenticated LuCI session,
//! project and access mode. No PTY, shell or project path is opened as root.
use crate::{
    protocol::Result,
    runtime::{id, Project},
    server::Server,
};
use base64::{engine::general_purpose::STANDARD as BASE64, Engine};
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Condvar, Mutex, OnceLock};
use std::thread;
use std::time::{Duration, Instant};

const BUFFER: usize = 256 * 1024;
const CHUNK: usize = 24 * 1024;
const MAX_INPUT: usize = 8192;
const MAX_AGE_MS: u64 = 8 * 3600 * 1000;
const DISCONNECTED: Duration = Duration::from_secs(90);
const IDLE: Duration = Duration::from_secs(30 * 60);
const CLOSED: &str = "pty_closed";

// The nested bwrap namespace does not always give ash a controlling TTY.
// util-linux script provides job control for Ctrl+C and fullscreen programs,
// while the outer PTY still handles stdin, window size and process lifetime.
const SHELL: &str = r#"
if [ -x /usr/bin/script ]; then
    exec /usr/bin/script -q -e -c '/bin/sh -i' /dev/null
fi
exec /bin/sh -i
"#;

struct Output {
    data: VecDeque<u8>,
    start: u64,
    exit: Option<i64>,
    reading: bool,
    closed: bool,
    contact: Instant,
    input: Instant,
}

impl Output {
    fn new() -> Self {
        Self {
            data: VecDeque::new(),
            start: 0,
            exit: None,
            reading: false,
            closed: false,
            contact: Instant::now(),
            input: Instant::now(),
        }
    }
    fn end(&self) -> u64 {
        self.start + self.data.len() as u64
    }
    fn expired(&self) -> bool {
        self.contact.elapsed() >= DISCONNECTED || self.input.elapsed() >= IDLE
    }
    fn append(&mut self, bytes: &[u8]) {
        if self.closed || self.exit.is_some() {
            return;
        }
        let over = (bytes.len() + self.data.len()).saturating_sub(BUFFER);
        let remove = over.min(self.data.len());
        self.data.drain(..remove);
        self.data.extend(&bytes[over - remove..]);
        self.start += over as u64;
    }
    // A dropped HTTP response is retried with the same byte cursor. Split
    // UTF-8 characters and ANSI sequences are reassembled by xterm.js.
    fn chunk(&self, cursor: u64) -> Result<Value> {
        if self.closed {
            return Err(CLOSED);
        }
        if cursor > self.end() {
            return Err("invalid");
        }
        let pos = cursor.max(self.start);
        let bytes: Vec<u8> = self
            .data
            .iter()
            .skip((pos - self.start) as usize)
            .take(CHUNK)
            .copied()
            .collect();
        let next = pos + bytes.len() as u64;
        Ok(
            json!({"data":BASE64.encode(&bytes),"cursor":next,"truncated":cursor<self.start,
            "exitCode": if next==self.end() { self.exit } else { None }}),
        )
    }
}

struct Pty {
    id: String,
    session: String,
    project: String,
    write: bool,
    server: Server,
    output: Mutex<Output>,
    ready: Condvar,
}

type Sessions = HashMap<String, Arc<Pty>>;
fn sessions() -> &'static Mutex<Sessions> {
    static SESSIONS: OnceLock<Mutex<Sessions>> = OnceLock::new();
    SESSIONS.get_or_init(|| Mutex::new(HashMap::new()))
}

impl Pty {
    fn authorized(&self, session: &str, project: &str, write: bool) -> bool {
        self.session == session && self.project == project && self.write == write
    }
    fn stop(&self) {
        if let Ok(mut state) = self.output.lock() {
            state.closed = true;
            self.ready.notify_all();
        }
    }
    fn exited(&self, wait: Duration) -> bool {
        let Ok(state) = self.output.lock() else {
            return false;
        };
        self.ready
            .wait_timeout_while(state, wait, |s| s.exit.is_none() && !self.server.closed())
            .is_ok_and(|(s, _)| s.exit.is_some() || self.server.closed())
    }
    fn forget(&self) {
        if let Ok(mut map) = sessions().lock() {
            map.remove(&self.id);
        }
    }
    fn watch(&self) {
        loop {
            let Ok(state) = self.output.lock() else {
                break;
            };
            if state.closed || state.expired() || self.server.closed() {
                break;
            }
            let _wait = self
                .ready
                .wait_timeout_while(state, Duration::from_secs(5), |s| !s.closed);
        }
        self.stop();
        // A terminate acknowledgement can precede process exit. Keep the
        // writer lease until the native command finishes. Retrying also
        // covers a close that arrived while the command was still starting.
        while !self.exited(Duration::ZERO) {
            let _ =
                self.server
                    .request("command/exec/terminate", json!({"processId":self.id}), 2000);
            if self.exited(Duration::from_secs(2)) {
                break;
            }
        }
        self.forget();
    }
    fn read(&self, cursor: u64) -> Result<Value> {
        let mut state = self.output.lock().map_err(|_| CLOSED)?;
        if state.closed || state.expired() {
            return Err(CLOSED);
        }
        if cursor > state.end() {
            return Err("invalid");
        }
        if state.reading {
            return Err("busy");
        }
        state.contact = Instant::now();
        state.reading = true;
        let (mut state, _) = self
            .ready
            .wait_timeout_while(state, Duration::from_millis(1200), |s| {
                cursor == s.end() && s.exit.is_none() && !s.closed
            })
            .map_err(|_| CLOSED)?;
        state.reading = false;
        state.chunk(cursor)
    }
}

pub fn close_for(server: &Server) {
    if let Ok(map) = sessions().lock() {
        for terminal in map.values().filter(|pty| pty.server.same(server)) {
            terminal.stop();
        }
    }
}

fn active_writer(map: &Sessions, server: &Server) -> bool {
    map.values().any(|pty| {
        pty.server.same(server)
            && pty.write
            && !pty.server.closed()
            && pty.output.lock().is_ok_and(|state| state.exit.is_none())
    })
}

/// A writer retains its slot through the terminate request so another task
/// cannot race the last filesystem operation of a shell being shut down.
pub fn writing(server: &Server) -> bool {
    sessions()
        .lock()
        .map(|map| active_writer(&map, server))
        .unwrap_or(true)
}

// Called directly by the stdio reader. No blocking RPCs or user callbacks.
pub fn delta(server: &Server, data: &Value) {
    let (Some(id), Some(encoded)) = (data["processId"].as_str(), data["deltaBase64"].as_str())
    else {
        return;
    };
    let Some(terminal) = sessions().lock().ok().and_then(|map| map.get(id).cloned()) else {
        return;
    };
    if !terminal.server.same(server) {
        return;
    }
    let Ok(bytes) = BASE64.decode(encoded) else {
        return;
    };
    if let Ok(mut output) = terminal.output.lock() {
        output.append(&bytes);
        terminal.ready.notify_all();
    };
}

fn dimensions(data: &Value) -> Result<Value> {
    let rows = data["rows"]
        .as_u64()
        .filter(|v| (1..=240).contains(v))
        .ok_or("invalid")?;
    let cols = data["cols"]
        .as_u64()
        .filter(|v| (2..=512).contains(v))
        .ok_or("invalid")?;
    Ok(json!({"rows":rows,"cols":cols}))
}

fn open(
    project: &Project,
    server: &Server,
    session: &str,
    data: &Value,
    write: bool,
) -> Result<Value> {
    let size = dimensions(data)?;
    let tty = Arc::new(Pty {
        id: id(),
        session: session.to_string(),
        project: project.project.clone(),
        write,
        server: server.clone(),
        output: Mutex::new(Output::new()),
        ready: Condvar::new(),
    });
    {
        let mut map = sessions().lock().map_err(|_| "server")?;
        if write && active_writer(&map, server) {
            return Err("writer_busy");
        }
        if map.len() >= 4
            || map
                .values()
                .filter(|v| v.session == session && v.server.same(server))
                .count()
                >= 2
        {
            return Err("busy");
        }
        map.insert(tty.id.clone(), tty.clone());
    }
    let watch = tty.clone();
    if thread::Builder::new()
        .name("pty-watch".into())
        .spawn(move || watch.watch())
        .is_err()
    {
        tty.forget();
        return Err("busy");
    }
    let params = json!({
        "cwd":project.cwd, "processId":tty.id, "command":["/bin/sh","-c",SHELL],
        "permissionProfile":if write {"istore-write"} else {"istore-read"},
        "tty":true, "size":size, "disableOutputCap":true, "timeoutMs":MAX_AGE_MS,
        "env":{"TERM":"xterm-256color","COLORTERM":"truecolor","HISTFILE":"/dev/null","LANG":"C.UTF-8"}
    });
    let worker = tty.clone();
    if thread::Builder::new()
        .name("pty-exec".into())
        .spawn(move || {
            if let Ok(mut state) = worker.output.lock() {
                if state.closed {
                    state.exit = Some(-1);
                    worker.ready.notify_all();
                    return;
                }
            }
            let result = worker
                .server
                .request("command/exec", params, MAX_AGE_MS + 5000);
            if let Ok(mut state) = worker.output.lock() {
                state.exit = Some(
                    result
                        .ok()
                        .and_then(|r| r["exitCode"].as_i64())
                        .unwrap_or(-1),
                );
                worker.ready.notify_all();
            }
        })
        .is_err()
    {
        if let Ok(mut state) = tty.output.lock() {
            state.exit = Some(-1);
        }
        tty.stop();
        return Err("busy");
    }
    // Do not accept keystrokes until the native process has a terminal.
    let state = tty.output.lock().map_err(|_| CLOSED)?;
    let (mut state, _) = tty
        .ready
        .wait_timeout_while(state, Duration::from_secs(5), |s| {
            s.data.is_empty() && s.exit.is_none() && !s.closed
        })
        .map_err(|_| CLOSED)?;
    if state.closed || state.data.is_empty() {
        state.closed = true;
        tty.ready.notify_all();
        return Err(CLOSED);
    }
    Ok(json!({"id":tty.id,"cursor":0}))
}

pub fn handle(
    project: &Project,
    server: &Server,
    session: &str,
    command: &str,
    payload: &Value,
    write: bool,
) -> Result<Value> {
    if session.is_empty() {
        return Err("access");
    }
    if write && !project.can_write {
        return Err("project_readonly");
    }
    if command == "pty_open" {
        return open(project, server, session, payload, write);
    }
    let id = payload["id"].as_str().ok_or("invalid")?;
    let tty = sessions()
        .lock()
        .map_err(|_| CLOSED)?
        .get(id)
        .cloned()
        .ok_or(CLOSED)?;
    if !tty.server.same(server) || !tty.authorized(session, &project.project, write) {
        return Err(CLOSED);
    }
    if command == "pty_close" {
        tty.stop();
        if !tty.exited(Duration::from_secs(4)) {
            return Err("tools_timeout");
        }
        return Ok(json!({"ok":true}));
    }
    if command == "pty_read" {
        return tty.read(payload["cursor"].as_u64().ok_or("invalid")?);
    }
    let (method, params) = match command {
        "pty_write" => {
            let encoded = payload["data"].as_str().ok_or("invalid")?;
            if encoded.is_empty()
                || encoded.len() > BASE64_INPUT
                || BASE64.decode(encoded).map_err(|_| "invalid")?.len() > MAX_INPUT
            {
                return Err("invalid");
            }
            (
                "command/exec/write",
                json!({"processId":id,"deltaBase64":encoded}),
            )
        }
        "pty_resize" => (
            "command/exec/resize",
            json!({"processId":id,"size":dimensions(payload)?}),
        ),
        _ => return Err("invalid"),
    };
    {
        let mut state = tty.output.lock().map_err(|_| CLOSED)?;
        if state.closed || state.expired() || state.exit.is_some() {
            return Err(CLOSED);
        }
        state.contact = Instant::now();
        if command == "pty_write" {
            state.input = state.contact;
        }
    }
    tty.server
        .request(method, params, 3500)
        .map_err(|_| CLOSED)?;
    Ok(json!({"ok":true}))
}

const BASE64_INPUT: usize = MAX_INPUT.div_ceil(3) * 4;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn terminal_owner_and_write_lease_are_scoped_until_process_exit() {
        let (server, _events) = Server::spawn(std::process::Command::new("/bin/cat")).unwrap();
        let terminal = Arc::new(Pty {
            id: id(),
            session: "alice".into(),
            project: "/mnt/disk/project".into(),
            write: true,
            server: server.clone(),
            output: Mutex::new(Output::new()),
            ready: Condvar::new(),
        });
        let map = HashMap::from([(terminal.id.clone(), terminal.clone())]);
        assert!(terminal.authorized("alice", "/mnt/disk/project", true));
        assert!(!terminal.authorized("bob", "/mnt/disk/project", true));
        assert!(!terminal.authorized("alice", "/mnt/disk/other", true));
        assert!(!terminal.authorized("alice", "/mnt/disk/project", false));
        let (other, _events) = Server::spawn(std::process::Command::new("/bin/cat")).unwrap();
        assert!(!active_writer(&map, &other));
        other.close();
        assert!(active_writer(&map, &server));
        terminal.stop();
        assert!(active_writer(&map, &server));
        assert_eq!(terminal.read(0).unwrap_err(), CLOSED);
        terminal.output.lock().unwrap().exit = Some(0);
        assert!(!active_writer(&map, &server));
        server.close();
    }

    #[test]
    fn size_must_use_cell_counts_inside_bounds() {
        let valid = json!({"cols":80,"rows":24});
        assert_eq!(dimensions(&valid).unwrap(), valid);
        for bad in [
            json!({"cols":1,"rows":4}),
            json!({"cols":513,"rows":1}),
            json!({"cols":2,"rows":241}),
            json!({"cols":-1,"rows":1}),
            json!({"cols":"30","rows":10}),
        ] {
            assert_eq!(dimensions(&bad).unwrap_err(), "invalid");
        }
    }

    #[test]
    fn cursor_is_replayable_and_exit_follows_buffered_output() {
        let mut out = Output::new();
        let bytes = "\u{1b}[31m你好\u{1b}[0m\r\n".repeat(3000);
        out.append(bytes.as_bytes());
        out.exit = Some(7);
        let first = out.chunk(0).unwrap();
        assert_eq!(first, out.chunk(0).unwrap());
        assert_eq!(first["truncated"], false);
        assert_eq!(first["cursor"], CHUNK);
        assert!(first["exitCode"].is_null());
        let mut output = Vec::new();
        let mut cursor = 0;
        loop {
            let chunk = out.chunk(cursor).unwrap();
            output.extend(BASE64.decode(chunk["data"].as_str().unwrap()).unwrap());
            cursor = chunk["cursor"].as_u64().unwrap();
            if !chunk["exitCode"].is_null() {
                assert_eq!(chunk["exitCode"], 7);
                break;
            }
        }
        assert_eq!(output, bytes.as_bytes());
        assert_eq!(out.chunk(cursor + 1).unwrap_err(), "invalid");
        out.closed = true;
        assert_eq!(out.chunk(cursor).unwrap_err(), CLOSED);
    }

    #[test]
    fn slow_consumers_cannot_grow_memory_or_lose_position_silently() {
        let mut out = Output::new();
        out.append(b"partial prefix");
        out.append(&vec![2; BUFFER + 8000]);
        out.append(b"tail");
        assert_eq!(out.data.len(), BUFFER);
        assert_eq!(out.start, 8018);
        let first = out.chunk(0).unwrap();
        assert_eq!(first["truncated"], true);
        assert_eq!(first["cursor"], 8018 + CHUNK);
        let last = out.chunk(out.end() - 4).unwrap();
        assert_eq!(last["data"], BASE64.encode(b"tail"));
        assert_eq!(last["truncated"], false);
    }

    #[test]
    fn disconnected_clients_and_idle_writers_expire() {
        let mut out = Output::new();
        assert!(!out.expired());
        out.contact -= DISCONNECTED;
        assert!(out.expired());
        out.contact = Instant::now();
        out.input -= IDLE;
        assert!(out.expired());
    }
}
