//! One bounded, multiplexed stdio connection per Codex App Server.
use crate::{protocol::Result, runtime::Project};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::os::unix::process::CommandExt;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

const FRAME_LIMIT: usize = 8 * 1024 * 1024;
const PROFILES: [(&str, &str); 3] = [
    ("read", "istore-read"),
    ("write", "istore-write"),
    ("write", "istore-local-git"),
];

fn sandbox(p: &Project) -> Command {
    let mut cmd = Command::new(format!("{}/codex-resources/bwrap", p.release));
    cmd.env_clear()
        .current_dir("/")
        .gid(p.gid)
        .uid(p.uid)
        .env(
            "PATH",
            "/opt/codex/codex-path:/opt/codex/codex-resources:/usr/bin:/bin",
        )
        .env("HOME", "/home/codex")
        .env("CODEX_HOME", "/home/codex")
        .env("USER", "codex-istore")
        .env("SHELL", "/bin/sh")
        .env("SSL_CERT_FILE", "/etc/ssl/certs/ca-certificates.crt")
        .env("LANG", "C.UTF-8")
        .args([
            "--die-with-parent",
            "--new-session",
            "--unshare-pid",
            "--unshare-ipc",
            "--unshare-uts",
            "--proc",
            "/proc",
            "--dev",
            "/dev",
            "--tmpfs",
            "/tmp",
        ]);
    for path in [
        "/bin",
        "/lib",
        "/usr/bin",
        "/usr/lib",
        "/etc/passwd",
        "/etc/group",
        "/etc/resolv.conf",
        "/etc/hosts",
        "/etc/ssl/certs",
    ] {
        cmd.args(["--ro-bind", path, path]);
    }
    cmd.args([
        "--ro-bind",
        &p.release,
        "/opt/codex",
        "--bind",
        &p.home,
        "/home/codex",
        if p.can_write { "--bind" } else { "--ro-bind" },
        &p.project,
        &p.cwd,
        "--ro-bind",
        &p.images,
        "/uploads",
        "--chdir",
        &p.cwd,
        "--",
        "/opt/codex/bin/codex",
        "app-server",
        "--listen",
        "stdio://",
    ]);
    let key = json!(p.cwd).to_string();
    for setting in [
        r#"approval_policy="never""#,
        r#"default_permissions="istore-read""#,
        r#"cli_auth_credentials_store="file""#,
        r#"web_search="disabled""#,
        "features.default_mode_request_user_input=true",
        "features.use_legacy_landlock=false",
        &format!(r#"projects.{key}.trust_level="untrusted""#),
    ] {
        cmd.args(["-c", setting]);
    }
    for (access, profile) in PROFILES {
        let resources = if profile == "istore-local-git" {
            format!(r#"{}="write""#, json!(format!("{}/.git", p.cwd)))
        } else {
            r#""/home/codex/skills"="read","/home/codex/.agents/skills"="read","/home/codex/plugins/cache"="read""#.into()
        };
        cmd.arg("-c").arg(format!(
            r#"permissions.{profile}.filesystem={{":root"="deny",":minimal"="read","/opt/codex"="read",{resources},"/tmp"="write",{key}="{access}"}}"#
        ));
        cmd.arg("-c")
            .arg(format!("permissions.{profile}.network.enabled=false"));
    }
    cmd
}

struct Outbound {
    bytes: Vec<u8>,
    request: Option<(u64, Instant)>,
}

type Reply = mpsc::SyncSender<Result<Value>>;
struct Connection {
    host: bool,
    pending: Mutex<HashMap<u64, Reply>>,
    sequence: AtomicU64,
    outgoing: mpsc::SyncSender<Outbound>,
    stop: mpsc::SyncSender<()>,
    closed: AtomicBool,
}

impl Connection {
    fn shutdown(&self) {
        if self.closed.swap(true, Ordering::AcqRel) {
            return;
        }
        let _ = self.stop.try_send(());
        if let Ok(mut pending) = self.pending.lock() {
            for (_, tx) in pending.drain() {
                let _ = tx.try_send(Err("server"));
            }
        }
    }

    fn send(&self, frame: Value, request: Option<(u64, Instant)>) -> Result<()> {
        if self.closed.load(Ordering::Acquire) {
            return Err("server");
        }
        let mut bytes = serde_json::to_vec(&frame).map_err(|_| "invalid")?;
        if bytes.len() > 256 * 1024 {
            return Err("invalid");
        }
        bytes.push(b'\n');
        self.outgoing
            .try_send(Outbound { bytes, request })
            .map_err(|e| match e {
                mpsc::TrySendError::Full(_) => "busy",
                mpsc::TrySendError::Disconnected(_) => "server",
            })
    }

    fn resolve(&self, id: u64, reply: Result<Value>) {
        if let Ok(mut requests) = self.pending.lock() {
            if let Some(tx) = requests.remove(&id) {
                let _ = tx.try_send(reply);
            }
        }
    }

    fn receive(self: &Arc<Self>, mut frame: Value, events: &mpsc::SyncSender<Value>) -> Result<()> {
        if let Some(method) = frame["method"].as_str() {
            if method == "command/exec/outputDelta" {
                crate::terminal::delta(&Server(self.clone()), &frame["params"]);
                return Ok(());
            }
            if !frame["id"].is_null() && method != "item/tool/requestUserInput" {
                return self.send(
                    json!({"id":frame["id"],"error":{
                        "code":-32601,"message":"Client request unsupported"
                    }}),
                    None,
                );
            }
            // Avoid blocking the single response reader behind an event handler
            // that may itself be waiting on an outstanding App Server call.
            return events.try_send(frame).map_err(|_| "server");
        }
        let id = frame["id"].as_u64().ok_or("server")?;
        let result = if !frame["error"].is_null() {
            let message = frame["error"]["message"].as_str().unwrap_or_default();
            Err(if message.contains("forked history still references") {
                "delete_forked"
            } else {
                "command"
            })
        } else if let Some(value) = frame.get_mut("result") {
            Ok(value.take())
        } else {
            Err("command")
        };
        self.resolve(id, result);
        Ok(())
    }
}

impl Drop for Connection {
    fn drop(&mut self) {
        self.shutdown();
    }
}

// Codex places the numeric request ID at the front. A huge tool or plugin
// response must not block the next event or discard another pending request.
fn oversized_id(bytes: &[u8]) -> Option<u64> {
    let head: String = bytes
        .iter()
        .take(256)
        .filter(|b| !b.is_ascii_whitespace())
        .map(|b| *b as char)
        .collect();
    let head = head.strip_prefix('{')?;
    let head = head
        .strip_prefix(r#""jsonrpc":"2.0","#)
        .unwrap_or(head)
        .strip_prefix(r#""id":"#)?;
    let (id, _) = head.split_once([',', '}'])?;
    id.parse().ok()
}

fn read_frames<R: BufRead>(
    mut reader: R,
    mut receive: impl FnMut(&[u8], bool) -> Result<()>,
) -> Result<()> {
    let mut line = Vec::new();
    let mut overflow = false;
    loop {
        let bytes = reader.fill_buf().map_err(|_| "server")?;
        if bytes.is_empty() {
            return Err("server");
        }
        let end = bytes.iter().position(|b| *b == b'\n');
        let len = end.unwrap_or(bytes.len());
        if !overflow {
            let left = FRAME_LIMIT - line.len();
            line.extend_from_slice(&bytes[..left.min(len)]);
            if len > left {
                receive(&line, true)?;
                overflow = true;
                line = Vec::new();
            }
        }
        reader.consume(len + usize::from(end.is_some()));
        if end.is_some() {
            if !overflow && !line.is_empty() {
                receive(&line, false)?;
            }
            if line.capacity() > 256 * 1024 {
                line = Vec::new();
            } else {
                line.clear();
            }
            overflow = false;
        }
    }
}

#[derive(Clone)]
pub struct Server(Arc<Connection>);

impl Server {
    pub fn start(project: &Project) -> Result<(Self, mpsc::Receiver<Value>)> {
        if project.uid == 0 || project.gid == 0 {
            return Err("sandbox");
        }
        let (server, events) = Self::spawn(sandbox(project))?;
        server.initialize(project)?;
        Ok((server, events))
    }

    fn initialize(&self, p: &Project) -> Result<()> {
        self.request("initialize",json!({
            "clientInfo":{"name":"codex_istore","title":"Codex for iStoreOS","version":env!("CARGO_PKG_VERSION")},
            "capabilities":{"experimentalApi":true}
        }), if self.is_host() { 10000 } else { 25000 })?;
        self.write(json!({"method":"initialized"}))?;
        if self.is_host() {
            // Check what the native server actually provides before publishing
            // this instance. The probe is read-only and never invokes a model.
            let probe = self.request("command/exec", json!({
                "command":["/bin/sh","-c","test \"$(id -u)\" = 0 && test -d /etc/config && test \"$PWD\" = /"],
                "cwd":"/","timeoutMs":3000
            }), 5000)?;
            return if probe["exitCode"] == 0 {
                Ok(())
            } else {
                Err("host_unavailable")
            };
        }
        let namespace = std::fs::read_link("/proc/self/ns/net").map_err(|_| "sandbox")?;
        let check = r#"net=$(readlink /proc/self/ns/net) && test -n "$net" && test "$net" != "$1" &&
            test ! -r /home/codex/auth.json && test ! -r /home/codex/config.toml && test ! -e /etc/config &&
            test -r "$3" && test -x "$3" || exit 1
            if probe=$(mktemp "$3/.codex-istore-check.XXXXXX" 2>/dev/null); then
                rm -f -- "$probe" && test "$2" = write
            else test "$2" = read
            fi"#;
        for (mode, profile) in PROFILES {
            if mode == "write" && !p.can_write {
                continue;
            }
            let probe = self
                .request(
                    "command/exec",
                    json!({
                        "cwd":p.cwd,"permissionProfile":profile,"timeoutMs":5000,
                        "command":["/bin/sh","-c",check,"codex-istore",namespace,mode,p.cwd]
                    }),
                    8000,
                )
                .map_err(|_| "sandbox")?;
            if probe["exitCode"] != 0 {
                return Err("sandbox");
            }
        }
        Ok(())
    }

    // This entry point is only used for a separately authorized host instance.
    // Do not read the ordinary sandbox's mutable config, credentials or plugins.
    pub(crate) fn start_host(project: &Project) -> Result<(Self, mpsc::Receiver<Value>)> {
        if project.uid != 0 || project.gid != 0 || project.cwd != "/" || project.project != "/" {
            return Err("host_unavailable");
        }
        let mut cmd = Command::new(format!("{}/bin/codex", project.release));
        cmd.env_clear()
            .current_dir("/")
            .env("HOME", &project.home)
            .env("CODEX_HOME", &project.home)
            .env("USER", "root")
            .env("SHELL", "/bin/sh")
            .env("LANG", "C.UTF-8")
            .env("SSL_CERT_FILE", "/etc/ssl/certs/ca-certificates.crt")
            .env(
                "PATH",
                format!(
                    "/usr/sbin:/usr/bin:/sbin:/bin:{}/codex-path:{}/codex-resources",
                    project.release, project.release
                ),
            )
            .args([
                "app-server",
                "--listen",
                "stdio://",
                "-c",
                r#"cli_auth_credentials_store="file""#,
                "-c",
                r#"sandbox_mode="danger-full-access""#,
                "-c",
                r#"approval_policy="never""#,
                "-c",
                r#"projects."/".trust_level="untrusted""#,
                "-c",
                "features.default_mode_request_user_input=true",
            ]);
        let (server, events) = Self::spawn_in(cmd, true)?;
        server.initialize(project)?;
        Ok((server, events))
    }

    pub(crate) fn spawn(command: Command) -> Result<(Self, mpsc::Receiver<Value>)> {
        Self::spawn_in(command, false)
    }

    fn spawn_in(mut command: Command, host: bool) -> Result<(Self, mpsc::Receiver<Value>)> {
        if host {
            command.process_group(0);
            // SAFETY: only the Linux prctl syscall runs between fork and exec.
            unsafe {
                command.pre_exec(|| {
                    if libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGKILL) != 0 {
                        return Err(std::io::Error::last_os_error());
                    }
                    Ok(())
                });
            }
        }
        let (outgoing, queue) = mpsc::sync_channel::<Outbound>(64);
        let (stop, stopped) = mpsc::sync_channel(1);
        let (events, receiver) = mpsc::sync_channel(512);
        let (started, pipes) = mpsc::sync_channel(1);
        let shared = Arc::new(Connection {
            host,
            pending: Mutex::new(HashMap::new()),
            sequence: AtomicU64::new(1),
            outgoing,
            stop,
            closed: AtomicBool::new(false),
        });
        // --die-with-parent follows the spawning Linux thread. Keep this thread
        // alive through wait(), independent of the lifetime of any HTTP request.
        let conn = Arc::downgrade(&shared);
        thread::Builder::new()
            .name("codex-child".into())
            .spawn(move || {
                let Ok(mut child) = command
                    .stdin(Stdio::piped())
                    .stdout(Stdio::piped())
                    .stderr(Stdio::null())
                    .spawn()
                else {
                    return;
                };
                if started
                    .send((child.stdin.take(), child.stdout.take()))
                    .is_ok()
                {
                    loop {
                        if !matches!(
                            stopped.recv_timeout(Duration::from_millis(150)),
                            Err(mpsc::RecvTimeoutError::Timeout)
                        ) {
                            break;
                        }
                        if !matches!(child.try_wait(), Ok(None)) {
                            break;
                        }
                    }
                }
                if host && matches!(child.try_wait(), Ok(None)) {
                    // SAFETY: the unreaped child leads its own process group.
                    unsafe {
                        libc::kill(-(child.id() as i32), libc::SIGKILL);
                    }
                }
                let _ = child.kill();
                let _ = child.wait();
                if let Some(conn) = conn.upgrade() {
                    conn.shutdown();
                }
            })
            .map_err(|_| "server")?;
        let (Some(mut stdin), Some(stdout)) = pipes
            .recv_timeout(Duration::from_secs(6))
            .map_err(|_| "server")?
        else {
            return Err("server");
        };
        let conn = Arc::downgrade(&shared);
        thread::Builder::new()
            .name("codex-writer".into())
            .spawn(move || {
                while let Ok(frame) = queue.recv() {
                    {
                        let Some(link) = conn.upgrade() else {
                            break;
                        };
                        if link.closed.load(Ordering::Acquire) {
                            break;
                        }
                        if let Some((id, until)) = frame.request {
                            if Instant::now() >= until
                                || !link.pending.lock().is_ok_and(|map| map.contains_key(&id))
                            {
                                continue;
                            }
                        }
                    }
                    if stdin.write_all(&frame.bytes).is_err() {
                        if let Some(link) = conn.upgrade() {
                            link.shutdown();
                        }
                        break;
                    }
                }
            })
            .map_err(|_| "server")?;
        let conn = Arc::downgrade(&shared);
        thread::Builder::new()
            .name("codex-reader".into())
            .spawn(move || {
                let _ = read_frames(BufReader::new(stdout), |line, oversized| {
                    let link = conn.upgrade().ok_or("server")?;
                    if oversized {
                        if let Some(id) = oversized_id(line) {
                            link.resolve(id, Err("response_too_large"));
                        }
                        return Ok(());
                    }
                    let frame: Value = serde_json::from_slice(line).map_err(|_| "server")?;
                    link.receive(frame, &events)
                });
                if let Some(link) = conn.upgrade() {
                    link.shutdown();
                }
            })
            .map_err(|_| "server")?;
        Ok((Self(shared), receiver))
    }

    pub fn same(&self, other: &Server) -> bool {
        Arc::ptr_eq(&self.0, &other.0)
    }
    pub fn is_host(&self) -> bool {
        self.0.host
    }
    pub fn request(&self, method: &str, mut params: Value, timeout_ms: u64) -> Result<Value> {
        if self.is_host() {
            crate::host::native_policy(method, &mut params)?;
        }
        let deadline = Instant::now() + Duration::from_millis(timeout_ms);
        let id = self.0.sequence.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = mpsc::sync_channel(1);
        {
            let mut queue = self.0.pending.lock().map_err(|_| "server")?;
            if self.closed() {
                return Err("server");
            }
            if queue.len() >= 64 {
                return Err("busy");
            }
            queue.insert(id, tx);
        }
        let answer = self
            .0
            .send(
                json!({"method":method,"id":id,"params":params}),
                Some((id, deadline)),
            )
            .and_then(|_| {
                rx.recv_timeout(deadline.saturating_duration_since(Instant::now()))
                    .map_err(|e| match e {
                        mpsc::RecvTimeoutError::Timeout => "timeout",
                        mpsc::RecvTimeoutError::Disconnected => "server",
                    })?
            });
        if answer.is_err() {
            if let Ok(mut pending) = self.0.pending.lock() {
                pending.remove(&id);
            }
        }
        if self.is_host()
            && matches!(method, "thread/start" | "thread/resume")
            && answer
                .as_ref()
                .is_ok_and(|v| v["sandbox"]["type"] != "dangerFullAccess")
        {
            return Err("host_unavailable");
        }
        answer
    }

    pub fn write(&self, frame: Value) -> Result<()> {
        self.0.send(frame, None)
    }
    pub fn closed(&self) -> bool {
        self.0.closed.load(Ordering::Acquire)
    }
    pub fn close(&self) {
        self.0.shutdown();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    fn fixture(script: &str) -> (Server, mpsc::Receiver<Value>) {
        let mut command = Command::new("/bin/sh");
        command.args(["-ec", script]);
        Server::spawn(command).unwrap()
    }

    fn project() -> Project {
        Project {
            release: "/opt/release".into(),
            home: "/private/gui/home".into(),
            images: "/private/gui/images".into(),
            project: "/mnt/disk/project one".into(),
            cwd: "/mnt/disk/project one".into(),
            uid: 100,
            gid: 101,
            can_write: true,
        }
    }

    #[test]
    fn sandbox_preserves_readonly_bind_and_separate_credential_home() {
        let mut p = project();
        p.can_write = false;
        let command = sandbox(&p);
        let args: Vec<_> = command.get_args().map(|a| a.to_str().unwrap()).collect();
        assert!(args.windows(3).any(|v| v
            == [
                "--ro-bind",
                "/mnt/disk/project one",
                "/mnt/disk/project one"
            ]));
        assert!(args
            .windows(3)
            .any(|v| v == ["--bind", "/private/gui/home", "/home/codex"]));
        assert!(args
            .windows(3)
            .any(|v| v == ["--ro-bind", "/private/gui/images", "/uploads"]));
        assert!(!args.contains(&"/etc/config"));
        for (_, profile) in PROFILES {
            let file = args
                .iter()
                .find(|arg| arg.starts_with(&format!("permissions.{profile}.filesystem=")))
                .unwrap();
            assert!(file.contains(r#"":root"="deny""#));
            assert!(!file.contains("auth.json"));
            assert!(args.contains(&format!("permissions.{profile}.network.enabled=false").as_str()));
        }
        assert!(args.contains(&r#"projects."/mnt/disk/project one".trust_level="untrusted""#));
        p.uid = 0;
        assert!(matches!(Server::start(&p), Err("sandbox")));
    }

    #[test]
    fn initialization_verifies_every_enabled_profile_and_fails_closed() {
        let (server, _events) = fixture(
            r#"
            read -r hello
            case "$hello" in *'"experimentalApi":true'*) ;; *) exit 1;; esac
            echo '{"id":1,"result":{}}'
            read -r initialized
            case "$initialized" in *'"initialized"'*) ;; *) exit 1;; esac
            read -r probe
            case "$probe" in *'"permissionProfile":"istore-read"'*) ;; *) exit 1;; esac
            echo '{"id":2,"result":{"exitCode":0}}'
            read -r probe
            case "$probe" in *'"permissionProfile":"istore-write"'*) ;; *) exit 1;; esac
            echo '{"id":3,"result":{"exitCode":0}}'
            read -r probe
            case "$probe" in *'"permissionProfile":"istore-local-git"'*) ;; *) exit 1;; esac
            echo '{"id":4,"result":{"exitCode":1}}'
            read -r more
        "#,
        );
        assert_eq!(server.initialize(&project()), Err("sandbox"));
        server.close();
    }

    #[test]
    fn independent_replies_notifications_and_question_ids_share_one_stream() {
        let (server, events) = fixture(
            r#"
            read -r first
            echo '{"method":"turn/started","params":{"threadId":"t"}}'
            read -r second
            echo '{"id":2,"result":{"called":"second"}}'
            echo '{"method":"item/permissions/requestApproval","id":888,"params":{}}'
            read -r denied
            case "$denied" in *-32601*) ;; *) exit 1;; esac
            echo '{"id":0,"method":"item/tool/requestUserInput","params":{"turnId":"x"}}'
            read -r answer
            case "$answer" in *'"answers"'*) ;; *) exit 1;; esac
            echo '{"id":1,"result":{"called":"first"}}'
            read -r next
        "#,
        );
        let clone = server.clone();
        let first = thread::spawn(move || clone.request("first", json!({}), 4000));
        assert_eq!(
            events.recv_timeout(Duration::from_secs(2)).unwrap()["method"],
            "turn/started"
        );
        assert_eq!(
            server.request("second", json!({}), 2000).unwrap()["called"],
            "second"
        );
        let input = events.recv_timeout(Duration::from_secs(2)).unwrap();
        assert_eq!(input["id"], 0);
        assert_eq!(input["method"], "item/tool/requestUserInput");
        server
            .write(json!({"id":0,"result":{"answers":{}}}))
            .unwrap();
        assert_eq!(first.join().unwrap().unwrap()["called"], "first");
        server.close();
        assert_eq!(server.request("ignored", json!({}), 10), Err("server"));
    }

    #[test]
    fn timed_out_requests_do_not_consume_later_replies_and_bad_frames_close() {
        let (server, _events) = fixture(
            r#"
            read -r first
            read -r next
            echo '{"id":1,"result":{"stale":true}}'
            echo '{"id":2,"error":{"message":"forked history still references the thread"}}'
            read -r last
            echo 'not a protocol frame'
        "#,
        );
        assert_eq!(server.request("slow", json!({}), 200), Err("timeout"));
        assert_eq!(
            server.request("thread/delete", json!({}), 1000),
            Err("delete_forked")
        );
        assert_eq!(server.request("last", json!({}), 1000), Err("server"));
        assert!(server.closed());
    }

    #[test]
    fn oversized_frames_are_drained_without_consuming_the_following_message() {
        let mut input = br#"{"jsonrpc":"2.0", "id" : 17,"result":""#.to_vec();
        input.resize(FRAME_LIMIT + 20, b'a');
        input.extend_from_slice(b"\"}\n{\"id\":18,\"result\":{}}\n");
        let mut events = vec![];
        let _ = read_frames(
            BufReader::with_capacity(511, Cursor::new(input)),
            |data, large| {
                if large {
                    events.push(oversized_id(data).unwrap());
                } else {
                    events.push(
                        serde_json::from_slice::<Value>(data).unwrap()["id"]
                            .as_u64()
                            .unwrap(),
                    );
                }
                Ok(())
            },
        );
        assert_eq!(events, [17, 18]);
    }
}
