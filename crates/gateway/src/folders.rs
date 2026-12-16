//! Browse project candidates in a separate unprivileged process. Directory
//! contents never enter the privileged gateway except as a bounded path list.
use crate::{
    protocol::Result,
    transport::{frame, Service},
    Slot,
};
use serde_json::{json, Value};
use std::collections::BTreeSet;
use std::fs::{self, Metadata};
use std::io::{Read, Write};
use std::net::Shutdown;
use std::os::fd::OwnedFd;
use std::os::unix::fs::MetadataExt;
use std::os::unix::net::UnixStream;
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{atomic::AtomicUsize, mpsc};
use std::thread;
use std::time::{Duration, Instant};

static WORKERS: AtomicUsize = AtomicUsize::new(0);
const OUTPUT: usize = 45000;
const MAX_ENTRIES: usize = 4096;

fn verify(snapshot: &Value, expected: &str) -> Result<()> {
    if snapshot["serverState"] != "ready" {
        return Err("server");
    }
    if snapshot["auth"]["state"] != "connected" {
        return Err("signed_out");
    }
    if expected.is_empty() || snapshot["project"] != expected {
        return Err("project_changed");
    }
    Ok(())
}

pub fn list(service: &Service, body: &[u8], expected: &str, path: String) -> Result<Value> {
    let deadline = Instant::now() + Duration::from_secs(6);
    verify(&service.call(body, deadline)?, expected)?;
    let slot = Slot::take(&WORKERS, 2)?;
    let (tx, rx) = mpsc::channel();
    let timeout = deadline.min(Instant::now() + Duration::from_secs(2));
    // Retain the slot until wait() finishes, even if a mount stalls in the kernel.
    thread::Builder::new()
        .spawn(move || {
            let _slot = slot;
            let _ = tx.send(
                identity().and_then(|ids| run_worker(&path, timeout, ids, "--folders-worker")),
            );
        })
        .map_err(|_| "busy")?;
    let data = rx
        .recv_timeout(timeout.saturating_duration_since(Instant::now()))
        .map_err(|_| "project")??;
    verify(&service.call(body, deadline)?, expected)?;
    Ok(data)
}

fn bounded_read(path: &str, limit: u64) -> Result<String> {
    let mut text = String::new();
    fs::File::open(path)
        .and_then(|f| f.take(limit + 1).read_to_string(&mut text))
        .map_err(|_| "project")?;
    if text.len() as u64 > limit {
        return Err("project");
    }
    Ok(text)
}

pub(crate) fn identity() -> Result<(u32, u32)> {
    let file = bounded_read("/etc/passwd", 1024 * 1024)?;
    let account = file
        .lines()
        .find(|s| s.starts_with("codex-istore:"))
        .ok_or("project")?;
    let mut ids = account.split(':').skip(2);
    let mut next = || {
        ids.next()
            .and_then(|s| s.parse::<u32>().ok())
            .filter(|id| *id != 0 && *id != u32::MAX)
            .ok_or("project")
    };
    Ok((next()?, next()?))
}

pub fn project_access(path: &str, uid: u32, gid: u32) -> Result<bool> {
    validate_project(path)?;
    let deadline = Instant::now() + Duration::from_secs(2);
    run_worker(path, deadline, (uid, gid), "--project-access")?
        .as_bool()
        .ok_or("project")
}

fn run_worker(
    path: &str,
    deadline: Instant,
    (uid, gid): (u32, u32),
    operation: &str,
) -> Result<Value> {
    let (mut parent, child) = UnixStream::pair().map_err(|_| "project")?;
    // CommandExt changes credentials (including clearing supplementary groups)
    // only in the newly forked child. The child also checks Linux's process status.
    let mut proc = Command::new(std::env::current_exe().map_err(|_| "project")?)
        .arg(operation)
        .env_clear()
        .current_dir("/")
        .gid(gid)
        .uid(uid)
        .stdin(Stdio::from(OwnedFd::from(
            child.try_clone().map_err(|_| "project")?,
        )))
        .stdout(Stdio::from(OwnedFd::from(child)))
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| "project")?;
    let output = parent
        .set_write_timeout(Some(Duration::from_millis(250)))
        .and_then(|_| parent.write_all(path.as_bytes()))
        .and_then(|_| parent.shutdown(Shutdown::Write))
        .and_then(|_| frame(&parent, OUTPUT, deadline, false));
    if output.is_err() {
        let _ = proc.kill();
    }
    if !proc.wait().is_ok_and(|status| status.success()) {
        return Err("project");
    }
    serde_json::from_slice(&output.map_err(|_| "project")?).map_err(|_| "project")
}

fn isolated(status: &str, uid: u32, gid: u32) -> bool {
    let field = |name: &str| {
        status
            .lines()
            .find_map(|line| line.strip_prefix(name))
            .map(str::trim)
    };
    let matching = |name, id| {
        field(name).is_some_and(|s| {
            let ids: Vec<_> = s.split_whitespace().collect();
            ids.len() == 4 && ids.iter().all(|s| s.parse::<u32>() == Ok(id))
        })
    };
    uid != 0
        && gid != 0
        && matching("Uid:", uid)
        && matching("Gid:", gid)
        && field("Groups:") == Some("")
        && field("CapEff:").is_some_and(|s| u64::from_str_radix(s, 16) == Ok(0))
}

fn volume(path: &str) -> Option<&str> {
    let rest = path.strip_prefix("/mnt/")?;
    let name = rest.split('/').next()?;
    if name.is_empty()
        || !name
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"._-".contains(&c))
    {
        return None;
    }
    Some(&path[..5 + name.len()])
}

pub fn valid_path(path: &str) -> bool {
    volume(path).is_some()
        && path.len() <= 4096
        && path.encode_utf16().count() <= 1024
        && path[5..].split('/').all(|name| {
            !name.is_empty()
                && name.len() <= 255
                && !name.starts_with('.')
                && !name.eq_ignore_ascii_case("codex-istore-runtime")
                && name.trim_end() == name
                && !name
                    .chars()
                    .any(|c| c.is_control() || c == '"' || c == '\\')
        })
}

struct Mounts {
    roots: BTreeSet<String>,
    nested: BTreeSet<PathBuf>,
}

impl Mounts {
    fn parse(text: &str) -> Result<Self> {
        let mut roots = BTreeSet::new();
        let mut nested = BTreeSet::new();
        for line in text.lines() {
            let raw = line.split(' ').nth(4).ok_or("project")?;
            let Some(root) = volume(raw) else {
                continue;
            };
            if raw == root && valid_path(root) {
                roots.insert(root.to_owned());
            } else if raw != root {
                let decoded = raw
                    .replace("\\040", " ")
                    .replace("\\011", "\t")
                    .replace("\\012", "\n")
                    .replace("\\134", "\\");
                nested.insert(PathBuf::from(decoded));
            }
        }
        Ok(Self { roots, nested })
    }

    // Match projectDirectory(): reject nested mounts, their children, and
    // project candidates that would bring a nested mount into the sandbox.
    fn blocked(&self, path: &Path) -> bool {
        path.ancestors().any(|p| self.nested.contains(p))
            || self
                .nested
                .range(path.to_owned()..)
                .next()
                .is_some_and(|p| p.starts_with(path))
    }
}

fn trusted(meta: &Metadata) -> bool {
    meta.is_dir() && meta.uid() == 0 && meta.mode() & 0o022 == 0
}

fn accessible(path: &Path) -> bool {
    // Checking "." inside the directory requires search (X_OK) as well as
    // read permission for read_dir. The kernel also enforces any ACLs.
    fs::metadata(path.join(".")).is_ok() && fs::read_dir(path).is_ok()
}

fn candidates(path: &str, mounts: &Mounts) -> Result<Value> {
    let mnt = fs::symlink_metadata("/mnt").map_err(|_| "project")?;
    if !mnt.is_dir() || mnt.uid() != 0 || (mnt.mode() & 0o022 != 0 && mnt.mode() & 0o1000 == 0) {
        return Err("project");
    }
    let mut folders = Vec::new();
    let mut size = 100;
    let mut truncated = false;
    let mut include = |name: &str, mount: bool| {
        if !valid_path(name) {
            return true;
        }
        let candidate = Path::new(name);
        if !mount && mounts.blocked(candidate) {
            return true;
        }
        let Ok(meta) = fs::symlink_metadata(candidate) else {
            return true;
        };
        if !meta.is_dir() || (mount && !trusted(&meta)) || !accessible(candidate) {
            return true;
        }
        // valid_path already excludes JSON escapes, controls and quotes.
        size += name.len() + 3;
        if folders.len() == 250 || size > OUTPUT {
            return false;
        }
        folders.push(name.to_owned());
        true
    };
    if path.is_empty() {
        for (index, root) in mounts.roots.iter().enumerate() {
            if index >= MAX_ENTRIES || !include(root, true) {
                truncated = true;
                break;
            }
        }
    } else {
        if !valid_path(path) {
            return Err("project");
        }
        let root = volume(path).ok_or("project")?;
        let parent = Path::new(path);
        if !mounts.roots.contains(root) || (path != root && mounts.blocked(parent)) {
            return Err("project");
        }
        // Walk from the trusted mount down. Never look through a symlink or
        // descend into a directory whose children a non-root user can replace.
        let mut prefix = PathBuf::from("/mnt");
        for part in path[5..].split('/') {
            prefix.push(part);
            let meta = fs::symlink_metadata(&prefix).map_err(|_| "project")?;
            if !trusted(&meta) {
                if prefix == parent && path != root && meta.is_dir() && accessible(parent) {
                    return Ok(json!({"folders": [], "truncated": false}));
                }
                return Err("project");
            }
        }
        if !accessible(parent) {
            return Err("project");
        }
        let entries = fs::read_dir(parent).map_err(|_| "project")?;
        for (index, item) in entries.enumerate() {
            if index >= MAX_ENTRIES {
                truncated = true;
                break;
            }
            let item = item.map_err(|_| "project")?;
            if let Some(name) = item.path().to_str() {
                if !include(name, false) {
                    truncated = true;
                    break;
                }
            }
        }
    }
    folders.sort();
    Ok(json!({"folders":folders,"truncated":truncated}))
}

// BusyBox test -w may only check permission bits. Ask the kernel as the
// unprivileged service account so a read-only mount stays usable for reading.
fn check_access(path: &str) -> Result<bool> {
    let name = std::ffi::CString::new(path).map_err(|_| "project")?;
    // SAFETY: name is NUL-terminated and alive for both calls.
    unsafe {
        if libc::access(name.as_ptr(), libc::R_OK | libc::X_OK) != 0 {
            return Err("project");
        }
        Ok(libc::access(name.as_ptr(), libc::W_OK) == 0)
    }
}

pub fn worker(access_only: bool) -> Result<()> {
    let (uid, gid) = identity()?;
    let status = bounded_read("/proc/self/status", 65536)?;
    if !isolated(&status, uid, gid) {
        return Err("project");
    }
    let mut path = String::new();
    std::io::stdin()
        .take(4097)
        .read_to_string(&mut path)
        .map_err(|_| "project")?;
    let data = if access_only {
        if !valid_path(&path) {
            return Err("project");
        }
        json!(check_access(&path)?)
    } else {
        let mounts = Mounts::parse(&bounded_read("/proc/self/mountinfo", 2 * 1024 * 1024)?)?;
        candidates(&path, &mounts)?
    };
    serde_json::to_writer(std::io::stdout(), &data).map_err(|_| "project")
}

/// Recheck the mount and all ancestors when applying a saved selection too.
pub fn validate_project(name: &str) -> Result<()> {
    if !valid_path(name) {
        return Err("project");
    }
    let path = Path::new(name);
    let root = volume(name).ok_or("project")?;
    let mounts = Mounts::parse(&bounded_read("/proc/self/mountinfo", 4 * 1024 * 1024)?)?;
    if root == name || !mounts.roots.contains(root) || mounts.blocked(path) {
        return Err("project");
    }
    for ancestor in path.ancestors().skip(1) {
        let meta = fs::symlink_metadata(ancestor).map_err(|_| "project")?;
        if !(trusted(&meta)
            || ancestor == Path::new("/mnt")
                && meta.is_dir()
                && meta.uid() == 0
                && meta.mode() & 0o1000 != 0)
        {
            return Err("project");
        }
    }
    if !fs::symlink_metadata(path).is_ok_and(|s| s.is_dir()) {
        return Err("project");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn check_access_uses_kernel_permissions_without_creating_files() {
        let tmp = std::env::temp_dir().join(crate::runtime::id());
        let path = tmp.to_str().unwrap();
        assert_eq!(check_access(path), Err("project"));
        assert_eq!(check_access("bad\0path"), Err("project"));
        fs::create_dir(&tmp).unwrap();
        assert_eq!(check_access(path), Ok(true));
        fs::remove_dir(tmp).unwrap();
    }

    #[test]
    fn only_visible_canonical_directory_paths_are_allowed() {
        assert!(valid_path("/mnt/disk-1"));
        assert!(valid_path("/mnt/volume_2/project name/代码"));
        for denied in [
            "/",
            "/mnt",
            "/mnt/",
            "/mnt/.hidden",
            "/mnt/x/",
            "/mnt/x//project",
            "/mnt/x/./project",
            "/mnt/x/../etc",
            "/mnt/x/.git",
            "/mnt/x/name ",
            "/mnt/x/test\npath",
            "/mnt/x/quote\"",
            "/mnt/x/back\\slash",
            "/mnt/x/codex-istore-runtime/gui/workspace",
            "/mnt/x/CODEX-ISTORE-RUNTIME",
            "/mnt/volume name/project",
            "/var/run/codex-istore",
            "/mnt/x/.agents/skills",
        ] {
            assert!(!valid_path(denied), "{denied:?}");
        }
        assert!(!valid_path(&format!(
            "/mnt/disk/{}",
            "abc/".repeat(300) + "leaf"
        )));
        assert!(!valid_path(&format!("/mnt/disk/{}", "a".repeat(256))));
    }

    #[test]
    fn nested_mounts_exclude_ancestors_and_descendants_but_not_siblings() {
        let mounts = Mounts::parse(
            "1 0 0:1 / / rw\n2 1 0:2 / /mnt/data rw\n3 2 0:3 / /mnt/data/directory/shared rw\n\
            4 2 0:4 / /mnt/data/user\\040name/mount rw\n5 2 0:5 / /mnt/data/directory-other rw\n\
            6 1 0:6 / /mnt/.hidden rw\n7 1 0:7 / /mnt/codex-istore-runtime rw",
        )
        .unwrap();
        assert_eq!(mounts.roots, BTreeSet::from(["/mnt/data".to_string()]));
        for denied in [
            "directory",
            "directory/shared",
            "directory/shared/project",
            "user name",
            "user name/mount",
        ] {
            assert!(
                mounts.blocked(&Path::new("/mnt/data").join(denied)),
                "{denied}"
            );
        }
        for sibling in [
            "directory/side",
            "directory/shared-other",
            "user",
            "user name/current",
            "directory!",
        ] {
            assert!(
                !mounts.blocked(&Path::new("/mnt/data").join(sibling)),
                "{sibling}"
            );
        }
    }

    #[test]
    fn worker_requires_dropped_credentials_and_no_supplementary_groups() {
        let status =
            "Uid:\t120 120 120 120\nGid:\t122 122 122 122\nGroups:\t\nCapEff:\t0000000000000000\n";
        assert!(isolated(status, 120, 122));
        assert!(!isolated(status, 0, 0));
        assert!(!isolated(status, 120, 121));
        for unexpected in [
            status.replace("120 120 120", "120 0 120"),
            status.replace("Groups:", "Groups: 0"),
            status.replace("Groups:", "Groups: 120 122"),
            status.replace("00000000", "00000001"),
        ] {
            assert!(!isolated(&unexpected, 120, 122));
        }
    }
}
