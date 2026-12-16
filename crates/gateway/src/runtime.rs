//! Only the pinned launcher selects the executable. All mutable state is on the selected disk.
use crate::{folders, protocol::Result};
use serde_json::{json, Value};
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt, PermissionsExt};
use std::{
    fs,
    io::{BufRead, BufReader, Read, Write},
    path::{Path, PathBuf},
    process::{Command, Stdio},
};

const CLI: &str = "/usr/bin/codex-istore";
pub fn id() -> String {
    let mut bytes = [0u8; 16];
    fs::File::open("/dev/urandom")
        .and_then(|mut f| f.read_exact(&mut bytes))
        .expect("OS randomness unavailable");
    format!("{:032x}", u128::from_be_bytes(bytes))
}
pub fn uuid() -> String {
    let s = id();
    let v = b"89ab"[(s.as_bytes()[16] & 3) as usize] as char;
    format!(
        "{}-{}-4{}-{}{}-{}",
        &s[..8],
        &s[8..12],
        &s[13..16],
        v,
        &s[17..20],
        &s[20..]
    )
}
pub fn now() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}
pub fn string<'a>(v: &'a Value, k: &str) -> &'a str {
    v[k].as_str().unwrap_or("")
}

#[derive(Clone, Debug)]
pub struct Project {
    pub release: String,
    pub home: String,
    pub images: String,
    pub project: String,
    pub cwd: String,
    pub uid: u32,
    pub gid: u32,
    pub can_write: bool,
}
impl Project {
    pub fn dir(&self) -> &Path {
        Path::new(&self.home).parent().unwrap_or(Path::new("/"))
    }
    pub fn selection(&self) -> &str {
        if self.cwd == "/workspace" {
            ""
        } else {
            &self.project
        }
    }
    pub fn choose(&self, name: &str) -> Result<Self> {
        let mut p = self.clone();
        let default = self.dir().join("workspace");
        if name.is_empty() || Path::new(name) == default {
            p.project = default.to_string_lossy().into_owned();
            p.cwd = "/workspace".into();
            p.can_write = true;
        } else {
            p.can_write = folders::project_access(name, p.uid, p.gid)?;
            p.project = name.into();
            p.cwd = name.into();
        }
        Ok(p)
    }
}

pub fn save(path: &Path, bytes: &[u8]) -> Result<()> {
    let parent = path.parent().ok_or("storage")?;
    let tmp = parent.join(format!(".{}.tmp", id()));
    let mut f = fs::OpenOptions::new()
        .create_new(true)
        .write(true)
        .mode(0o600)
        .open(&tmp)
        .map_err(|_| "storage")?;
    if f.write_all(bytes)
        .and_then(|_| f.sync_all())
        .and_then(|_| fs::rename(&tmp, path))
        .is_err()
    {
        let _ = fs::remove_file(tmp);
        return Err("storage");
    }
    fs::File::open(parent)
        .and_then(|f| f.sync_all())
        .map_err(|_| "storage")
}
pub fn read(path: &Path, limit: u64) -> Result<Option<String>> {
    let mut s = String::new();
    let f = match fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)
    {
        Ok(f) => f,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        _ => return Err("storage"),
    };
    let meta = f.metadata().map_err(|_| "storage")?;
    if !meta.is_file() || meta.uid() != 0 || meta.mode() & 0o077 != 0 || meta.len() > limit {
        return Err("storage");
    }
    f.take(limit + 1)
        .read_to_string(&mut s)
        .map_err(|_| "storage")?;
    if s.len() as u64 > limit {
        return Err("storage");
    }
    Ok(Some(s))
}
pub fn secure_dir(path: &Path, uid: u32, gid: u32, mode: u32) -> Result<()> {
    let created = match fs::DirBuilder::new().mode(mode).create(path) {
        Ok(()) => true,
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => false,
        _ => return Err("storage"),
    };
    if created {
        if !fs::symlink_metadata(path).is_ok_and(|meta| meta.is_dir()) {
            return Err("storage");
        }
        std::os::unix::fs::chown(path, Some(uid), Some(gid)).map_err(|_| "storage")?;
        fs::set_permissions(path, fs::Permissions::from_mode(mode)).map_err(|_| "storage")?;
    }
    // Some data-drive filesystems emulate chown/chmod. Never assume that a
    // new home is private or take over state left by another device's account.
    let meta = fs::symlink_metadata(path).map_err(|_| "storage")?;
    if !meta.is_dir() || meta.uid() != uid || meta.gid() != gid || meta.mode() & 0o7777 != mode {
        return Err("storage");
    }
    Ok(())
}
pub fn prepare(release: &str, selection: Option<&str>) -> Result<(Project, bool)> {
    prepare_for(release, selection, folders::identity()?)
}
fn prepare_for(
    release: &str,
    selection: Option<&str>,
    (uid, gid): (u32, u32),
) -> Result<(Project, bool)> {
    let state = Path::new(release).parent().ok_or("storage")?.join("gui");
    secure_dir(&state, 0, 0, 0o755)?;
    let home = state.join("home");
    let project = state.join("workspace");
    let images = state.join("uploads");
    secure_dir(&home, uid, gid, 0o700)?;
    secure_dir(&project, uid, gid, 0o700)?;
    secure_dir(&images, 0, gid, 0o750)?;
    let p = Project {
        release: release.into(),
        home: home.to_string_lossy().into(),
        project: project.to_string_lossy().into(),
        images: images.to_string_lossy().into(),
        uid,
        gid,
        can_write: true,
        cwd: "/workspace".into(),
    };
    if let Some(name) = selection {
        return Ok((p.choose(name)?, false));
    }
    let name = read(&state.join("project-path"), 4096)?.unwrap_or_default();
    Ok(match p.choose(&name) {
        Ok(project) => (project, false),
        Err(_) => (p, true),
    })
}
fn cli(arg: &str) -> Result<String> {
    let out = Command::new(CLI).arg(arg).output().map_err(|_| "storage")?;
    if !out.status.success() {
        return Err("storage");
    }
    Ok(String::from_utf8_lossy(&out.stdout).trim().into())
}
pub fn status() -> Result<Value> {
    serde_json::from_str(&cli("status")?).map_err(|_| "storage")
}
pub fn disk() -> Result<(Value, String)> {
    let mut result = status()?;
    let mut release = String::new();
    let mut volumes = vec![];
    if result["state"] == "installed" {
        release = cli("location")?;
        result["volume"] = json!(PathBuf::from(&release).ancestors().nth(2));
    } else if result["state"] != "unsupported" {
        for line in cli("volumes")?.lines() {
            let Some((mount, reuse)) = line.split_once('\t') else {
                continue;
            };
            let Ok(c) = std::ffi::CString::new(mount) else {
                continue;
            };
            // SAFETY: statvfs writes an initialized struct on success.
            let mut st = std::mem::MaybeUninit::<libc::statvfs>::uninit();
            if unsafe { libc::statvfs(c.as_ptr(), st.as_mut_ptr()) } != 0 {
                continue;
            }
            let st = unsafe { st.assume_init() };
            let free = st.f_bavail.saturating_mul(st.f_frsize);
            volumes.push(
                json!({"mount":mount,"free":free,"eligible":reuse=="1" || free>=2*1024*1024*1024}),
            );
        }
        volumes.sort_by_key(|v| std::cmp::Reverse((v["eligible"].as_bool(), v["free"].as_u64())));
        volumes.truncate(25);
    }
    result["volumes"] = json!(volumes);
    Ok((result, release))
}
pub fn install(volume: &str, phase: impl Fn(&str)) -> Result<()> {
    let mut child = Command::new(CLI)
        .args(["install", volume])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|_| "volume")?;
    for line in BufReader::new(child.stderr.take().ok_or("volume")?)
        .lines()
        .map_while(std::result::Result::ok)
    {
        for (label, state) in [
            ("Verifying", "verify"),
            ("Extracting", "extract"),
            ("Registering", "prepare"),
        ] {
            if line.contains(label) {
                phase(state)
            }
        }
    }
    if child.wait().is_ok_and(|s| s.success()) {
        Ok(())
    } else {
        Err("volume")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn workspace_follows_the_selected_volume_and_never_takes_over_old_account_data() {
        if fs::metadata("/proc/self").unwrap().uid() != 0 {
            return;
        }
        let scratch = std::env::temp_dir().join(id());
        fs::DirBuilder::new().mode(0o700).create(&scratch).unwrap();
        for (disk, uid) in [("usb-data", 32768), ("nvme0n1p3", 32772)] {
            let base = scratch.join(disk).join("codex-istore-runtime");
            let release = base.join("test-release");
            fs::create_dir_all(&release).unwrap();
            let path = release.to_str().unwrap();
            let (project, fallback) = prepare_for(path, None, (uid, uid)).unwrap();
            assert!(!fallback);
            assert_eq!(Path::new(&project.project), base.join("gui/workspace"));
            assert_eq!(project.selection(), "");
            assert_eq!(project.cwd, "/workspace");
            assert!(project.can_write);
            let metadata = fs::metadata(&project.project).unwrap();
            assert_eq!(
                (metadata.uid(), metadata.gid(), metadata.mode() & 0o777),
                (uid, uid, 0o700)
            );
            save(
                &project.dir().join("project-path"),
                b"/missing-drive/old-project",
            )
            .unwrap();
            let (restored, fallback) = prepare_for(path, None, (uid, uid)).unwrap();
            assert!(fallback);
            assert_eq!(project.project, restored.project);
            assert_eq!(
                prepare_for(path, None, (uid + 1, uid + 1)).unwrap_err(),
                "storage"
            );
            assert_eq!(fs::metadata(&project.home).unwrap().uid(), uid);
        }
        fs::remove_dir_all(scratch).unwrap();
    }
}
