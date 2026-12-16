mod automation;
mod folders;
mod history;
mod host;
mod images;
mod instance;
mod protocol;
mod remote;
mod rpc;
mod runtime;
mod server;
mod tasks;
mod terminal;
mod tools;
mod transport;
mod workspace;

use protocol::{Operation, Request, Result};
use serde_json::{json, Value};
use std::collections::hash_map::RandomState;
use std::env;
use std::fs::{self, DirBuilder, Permissions};
use std::hash::BuildHasher;
use std::io::{self, ErrorKind};
use std::os::unix::fs::{DirBuilderExt, FileTypeExt, MetadataExt, PermissionsExt};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::thread;
use std::time::{Duration, Instant};
use transport::{read_client, reply, Service};

const LISTEN: &str = "/var/run/codex-istore-web/api.sock";

const WAIT: Duration = Duration::from_secs(10);
static CLIENTS: AtomicUsize = AtomicUsize::new(0);
static POLLS: AtomicUsize = AtomicUsize::new(0);

struct Slot(&'static AtomicUsize);

impl Slot {
    fn take(used: &'static AtomicUsize, limit: usize) -> Result<Self> {
        used.fetch_update(Ordering::Relaxed, Ordering::Relaxed, |n| {
            (n < limit).then_some(n + 1)
        })
        .map(|_| Self(used))
        .map_err(|_| "busy")
    }
}

impl Drop for Slot {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::Relaxed);
    }
}

fn bind(path: &Path) -> io::Result<UnixListener> {
    let dir = path.parent().ok_or(ErrorKind::InvalidInput)?;
    let uid = fs::metadata("/proc/self")?.uid();
    match DirBuilder::new().mode(0o700).create(dir) {
        Err(err) if err.kind() != ErrorKind::AlreadyExists => return Err(err),
        _ => {}
    }
    let parent = fs::symlink_metadata(dir)?;
    if !parent.is_dir() || parent.uid() != uid || parent.mode() & 0o022 != 0 {
        return Err(ErrorKind::PermissionDenied.into());
    }
    // procd may leave a stale socket on restart. Never replace a symlink,
    // regular file, or a socket owned by another running instance.
    if let Ok(old) = fs::symlink_metadata(path) {
        if !old.file_type().is_socket() || old.uid() != uid {
            return Err(ErrorKind::AlreadyExists.into());
        }
        match UnixStream::connect(path) {
            Err(err) if err.kind() == ErrorKind::ConnectionRefused => fs::remove_file(path)?,
            _ => return Err(ErrorKind::AddrInUse.into()),
        }
    }
    let listener = UnixListener::bind(path)?;
    fs::set_permissions(path, Permissions::from_mode(0o600))?;
    Ok(listener)
}

fn handle(req: Request, service: &Service, hasher: &RandomState) -> Result<Value> {
    let previous = match req.operation {
        Operation::Forward => return service.call(&req.body, Instant::now() + req.timeout),
        Operation::Folders { expected, path } => {
            return folders::list(service, &req.body, &expected, path)
        }
        Operation::Wait(previous) => previous,
    };
    // Keep capacity available for stop, answer and interactive sends even if
    // several browser tabs are waiting for a revision simultaneously.
    let _slot = Slot::take(&POLLS, 12)?;
    let deadline = Instant::now() + WAIT;
    loop {
        let mut data = service.call(&req.body, deadline.min(Instant::now() + req.timeout))?;
        if data.get("error").is_some() {
            return Ok(data);
        }
        let revision = format!("{:016x}", hasher.hash_one(&data));
        if revision != previous {
            data["revision"] = Value::String(revision);
            return Ok(data);
        }
        let delay = if data["tasks"].as_array().is_some_and(|a| !a.is_empty()) {
            Duration::from_millis(300)
        } else {
            match data["current"]["state"].as_str() {
                Some("running" | "stopping") => Duration::from_millis(400),
                _ => Duration::from_secs(2),
            }
        };
        let left = deadline.saturating_duration_since(Instant::now());
        thread::sleep(left.min(delay));
        if deadline.saturating_duration_since(Instant::now()) <= Duration::from_millis(50) {
            return Ok(json!({ "unchanged": true, "revision": previous }));
        }
    }
}

fn run(listen: PathBuf, backend: PathBuf) -> io::Result<()> {
    if listen == backend {
        return Err(ErrorKind::InvalidInput.into());
    }
    let listener = bind(&listen)?;
    let service = Service::start(backend)?;
    let hasher = RandomState::new();
    for client in listener.incoming() {
        let Ok(socket) = client else {
            thread::sleep(Duration::from_millis(100));
            continue;
        };
        let Ok(slot) = Slot::take(&CLIENTS, 24) else {
            reply(&socket, json!({ "error": "busy" }));
            continue;
        };
        let service = service.clone();
        let hasher = hasher.clone();
        let _ = thread::Builder::new().spawn(move || {
            let _slot = slot;
            let result = read_client(&socket)
                .and_then(|line| protocol::parse(&line))
                .and_then(|request| handle(request, &service, &hasher));
            reply(
                &socket,
                result.unwrap_or_else(|code| json!({ "error": code })),
            );
        });
    }
    Ok(())
}

fn main() -> ExitCode {
    let mut listen = PathBuf::from(LISTEN);
    let mut backend = PathBuf::new();
    let mut args = env::args_os().skip(1);
    while let Some(arg) = args.next() {
        let target = match arg.to_str() {
            Some(operation @ ("--folders-worker" | "--project-access"))
                if args.next().is_none() =>
            {
                return if folders::worker(operation == "--project-access").is_ok() {
                    ExitCode::SUCCESS
                } else {
                    ExitCode::FAILURE
                };
            }
            Some("--rpc") => return rpc::run(args),
            Some("--listen") => &mut listen,
            Some("--service") => &mut backend,
            Some("--help" | "-h") => {
                println!("codex-istore-web [--listen PATH] [--service PATH]");
                return ExitCode::SUCCESS;
            }
            _ => return ExitCode::from(2),
        };
        let Some(path) = args.next() else {
            return ExitCode::from(2);
        };
        *target = PathBuf::from(path);
    }
    if let Err(err) = run(listen, backend) {
        eprintln!("Codex web gateway startup failed ({:?})", err.kind());
        return ExitCode::FAILURE;
    }
    ExitCode::SUCCESS
}
