use crate::protocol::Result;
use serde_json::{json, Value};
use std::io::{self, Read, Write};
use std::net::Shutdown;
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::sync::{mpsc, Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

const RESPONSE_LIMIT: usize = 262144;

fn remaining(deadline: Instant) -> io::Result<Duration> {
    let left = deadline.saturating_duration_since(Instant::now());
    if left.is_zero() {
        Err(io::ErrorKind::TimedOut.into())
    } else {
        Ok(left)
    }
}

pub(crate) fn frame(
    mut socket: &UnixStream,
    max: usize,
    deadline: Instant,
    newline: bool,
) -> io::Result<Vec<u8>> {
    let mut bytes = Vec::new();
    let mut chunk = [0; 8192];
    loop {
        socket.set_read_timeout(Some(remaining(deadline)?))?;
        let count = socket.read(&mut chunk)?;
        if count == 0 {
            if newline {
                return Err(io::ErrorKind::UnexpectedEof.into());
            }
            return Ok(bytes);
        }
        let end = if newline {
            chunk[..count].iter().position(|b| *b == b'\n')
        } else {
            None
        };
        let len = end.unwrap_or(count);
        if bytes.len() + len > max {
            return Err(io::ErrorKind::InvalidData.into());
        }
        bytes.extend_from_slice(&chunk[..len]);
        if end.is_some() {
            return Ok(bytes);
        }
    }
}

fn write(mut socket: &UnixStream, mut bytes: &[u8], deadline: Instant) -> io::Result<()> {
    while !bytes.is_empty() {
        socket.set_write_timeout(Some(remaining(deadline)?))?;
        let written = socket.write(bytes)?;
        if written == 0 {
            return Err(io::ErrorKind::WriteZero.into());
        }
        bytes = &bytes[written..];
    }
    Ok(())
}

pub fn read_client(socket: &UnixStream) -> Result<Vec<u8>> {
    frame(socket, 65536, Instant::now() + Duration::from_secs(3), true).map_err(|_| "invalid")
}

pub fn reply(socket: &UnixStream, value: Value) {
    if let Ok(mut bytes) = serde_json::to_vec(&value) {
        if bytes.len() >= RESPONSE_LIMIT {
            bytes = br#"{"error":"service"}"#.to_vec();
        }
        bytes.push(b'\n');
        let _ = write(socket, &bytes, Instant::now() + Duration::from_secs(2));
    }
}

fn exchange(path: &Path, body: &[u8], deadline: Instant) -> io::Result<Value> {
    remaining(deadline)?;
    let socket = UnixStream::connect(path)?;
    write(&socket, body, deadline)?;
    // A test transport can supply a framed response from a local fixture.
    socket.shutdown(Shutdown::Write)?;
    let response = frame(&socket, RESPONSE_LIMIT, deadline, false)?;
    let value: Value = serde_json::from_slice(&response)?;
    if !value.is_object() {
        return Err(io::ErrorKind::InvalidData.into());
    }
    // The public protocol uses short symbolic errors. Never send debug data
    // or an upstream error message (possibly containing credentials) to HTTP.
    if let Some(error) = value.get("error") {
        let code = error.as_str().ok_or(io::ErrorKind::InvalidData)?;
        if code.is_empty()
            || code.len() > 48
            || !code.bytes().all(|c| c.is_ascii_lowercase() || c == b'_')
        {
            return Err(io::ErrorKind::InvalidData.into());
        }
        return Ok(json!({ "error": code }));
    }
    Ok(value)
}

struct Job {
    body: Vec<u8>,
    deadline: Instant,
    result: mpsc::Sender<Result<Value>>,
}

// Bound concurrent filesystem, terminal and App Server jobs.
// Long polls hold no service worker or backend socket between snapshots.
#[derive(Clone)]
pub struct Service(mpsc::SyncSender<Job>);

impl Service {
    pub fn start(path: PathBuf) -> io::Result<Self> {
        let (tx, rx) = mpsc::sync_channel::<Job>(20);
        let workspace = path
            .as_os_str()
            .is_empty()
            .then(crate::workspace::Workspace::start);
        let queue = Arc::new(Mutex::new(rx));
        for _ in 0..12 {
            let workspace = workspace.clone();
            let queue = Arc::clone(&queue);
            let path = path.clone();
            thread::Builder::new().spawn(move || loop {
                let item = match queue.lock() {
                    Ok(queue) => queue.recv(),
                    Err(_) => return,
                };
                let Ok(job) = item else {
                    return;
                };
                if job.deadline <= Instant::now() {
                    let _ = job.result.send(Err("busy"));
                    continue;
                }
                let result = if let Some(app) = &workspace {
                    app.dispatch(&job.body)
                } else {
                    exchange(&path, &job.body, job.deadline).map_err(|_| "service")
                };
                let _ = job.result.send(result);
            })?;
        }
        Ok(Self(tx))
    }

    pub fn call(&self, body: &[u8], deadline: Instant) -> Result<Value> {
        let (tx, rx) = mpsc::channel();
        let job = Job {
            body: body.to_vec(),
            deadline,
            result: tx,
        };
        self.0.try_send(job).map_err(|_| "busy")?;
        rx.recv_timeout(deadline.saturating_duration_since(Instant::now()))
            .map_err(|_| "service")?
    }
}
