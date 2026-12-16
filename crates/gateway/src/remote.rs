//! Project-specific GitHub publishing. Git sees neither the credential nor a
//! network. curl sees neither the project's Git config nor its hooks.
use crate::{protocol::Result, runtime::Project, server::Server, transport::frame};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{json, Value};
use std::{
    fs::{File, OpenOptions, Permissions},
    io::{Read, Seek, Write},
    os::{
        fd::{AsRawFd, FromRawFd, OwnedFd},
        unix::{
            fs::{MetadataExt, OpenOptionsExt, PermissionsExt},
            net::UnixStream,
            process::CommandExt,
        },
    },
    process::{Command, Stdio},
    sync::Mutex,
    thread,
    time::{Duration, Instant},
};

const CONFIG: &str = "/etc/codex-istore-github.json";
const ZERO: &str = "0000000000000000000000000000000000000000";
const LIMIT: usize = 12 * 1024 * 1024;
const REPLY: usize = 2 * 1024 * 1024;
static BUSY: Mutex<()> = Mutex::new(());
static TICKETS: Mutex<Vec<Ticket>> = Mutex::new(Vec::new());

struct Binding {
    repo: String,
    base: String,
    token: String,
}

fn valid_repo(repo: &str) -> bool {
    let Some((owner, name)) = repo.split_once('/') else {
        return false;
    };
    !owner.is_empty()
        && owner.len() <= 39
        && !owner.starts_with('-')
        && !owner.ends_with('-')
        && owner
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'-')
        && !name.is_empty()
        && name.len() <= 100
        && !matches!(name, "." | "..")
        && !name.ends_with(".git")
        && name
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"._-".contains(&c))
}

fn valid_branch(name: &str) -> bool {
    name.len() <= 128
        && name != "HEAD"
        && !name.starts_with('-')
        && !name.contains("..")
        && name.split('/').all(|s| {
            !s.is_empty()
                && !s.starts_with('.')
                && !s.ends_with('.')
                && !s.ends_with(".lock")
                && s.bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b"._-".contains(&c))
        })
}

fn sha(s: &str) -> bool {
    s.len() == 40
        && s.bytes()
            .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
}

impl Binding {
    fn read(project: &str, path: &std::path::Path) -> Result<Self> {
        let file = OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(path)
            .map_err(|_| "remote_config")?;
        let meta = file.metadata().map_err(|_| "remote_config")?;
        if !meta.is_file()
            || meta.uid() != 0
            || meta.mode() & 0o7777 != 0o600
            || meta.nlink() != 1
            || meta.len() > 65536
        {
            return Err("remote_config");
        }
        let config: Value =
            serde_json::from_reader(file.take(65537)).map_err(|_| "remote_config")?;
        Self::parse(&config["projects"][project])
    }

    fn parse(entry: &Value) -> Result<Self> {
        let repo = entry["repository"].as_str().ok_or("remote_config")?;
        let token = entry["token"].as_str().ok_or("remote_config")?;
        let base = match entry.get("base") {
            Some(value) => value.as_str().ok_or("remote_config")?,
            None => "main",
        };
        if !valid_repo(repo)
            || !valid_branch(base)
            || !(16..=512).contains(&token.len())
            || !token
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || c == b'_')
        {
            return Err("remote_config");
        }
        Ok(Self {
            repo: repo.to_owned(),
            token: token.to_owned(),
            base: base.to_owned(),
        })
    }
}

// A one-use capability binds a review of a specific branch tip and destination
// to the administrator's LuCI session. Never accept a URL from web or Git config.
#[derive(Clone, PartialEq)]
struct Target {
    project: String,
    repo: String,
    branch: String,
    head: String,
}

struct Ticket {
    token: String,
    session: String,
    target: Target,
    issued: Instant,
}

impl Target {
    fn issue(&self, session: &str) -> Result<String> {
        let mut random = [0u8; 24];
        File::open("/dev/urandom")
            .and_then(|mut f| f.read_exact(&mut random))
            .map_err(|_| "service")?;
        let token = STANDARD.encode(random);
        let mut issued = TICKETS.lock().map_err(|_| "service")?;
        if issued.len() >= 64 {
            issued.remove(0);
        }
        issued.push(Ticket {
            token: token.clone(),
            target: self.clone(),
            session: session.to_owned(),
            issued: Instant::now(),
        });
        Ok(token)
    }

    fn confirm(&self, session: &str, data: &Value) -> Result<()> {
        let mut issued = TICKETS.lock().map_err(|_| "service")?;
        let index = issued
            .iter()
            .position(|t| t.token == data["ticket"] && t.session == session)
            .ok_or("remote_changed")?;
        let ticket = issued.swap_remove(index);
        if data["confirm"] != true
            || ticket.issued.elapsed() > Duration::from_secs(600)
            || &ticket.target != self
            || data["head"] != self.head
            || data["branch"] != self.branch
            || data["repository"] != self.repo
        {
            return Err("remote_changed");
        }
        Ok(())
    }
}

// Only an ephemeral, config-free bare repository is presented to Git. HEAD,
// the heads namespace and objects are read-only. No project config, alternates,
// hooks, grafts, replace refs, lazy fetching, credentials or network access.
const GIT_SCRIPT: &str = r#"
set -eu
src="$1/.git"; shift
[ -d "$src" ] && [ ! -L "$src" ] &&
[ -d "$src/objects" ] && [ ! -L "$src/objects" ] &&
[ ! -e "$src/objects/info/alternates" ] &&
[ ! -e "$src/commondir" ] && [ ! -e "$src/shallow" ] &&
[ -f "$src/HEAD" ] && [ ! -L "$src/HEAD" ] || exit 1
mkdir -p refs
head -c 256 "$src/HEAD" >HEAD
ln -s "$src/refs/heads" refs/heads
if [ -f "$src/packed-refs" ]; then ln -s "$src/packed-refs" packed-refs; fi
export GIT_DIR="$PWD" GIT_OBJECT_DIRECTORY="$src/objects"
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_ALLOW_PROTOCOL=''
export GIT_NO_REPLACE_OBJECTS=1 GIT_TERMINAL_PROMPT=0 GIT_NO_LAZY_FETCH=1
g() {
    /usr/bin/git --no-pager --no-optional-locks -c core.hooksPath=/dev/null \
        -c core.commitGraph=false -c core.multiPackIndex=false -c pack.useBitmaps=false "$@"
}
ref=$(g symbolic-ref --quiet HEAD)
case "$ref" in refs/heads/*) ;; *) exit 1;; esac
tip=$(g rev-parse --verify HEAD)
[ "$(g cat-file -t "$tip")" = commit ]
if [ "$#" = 0 ]; then printf '%s\n%s\n' "$ref" "$tip"; exit 0; fi
[ "$ref" = "refs/heads/$1" ] && [ "$tip" = "$2" ] || exit 2
if [ -n "$3" ]; then g merge-base --is-ancestor "$3" "$tip" || exit 3; fi
{
    printf '%s\n' "$tip"
    if [ -n "$3" ]; then printf '^%s\n' "$3"
    elif [ -n "$4" ] && g cat-file -e "$4^{commit}" 2>/dev/null; then printf '^%s\n' "$4"; fi
} | g pack-objects --stdout --revs --quiet --threads=1 --window-memory=16m
"#;

fn local_git(project: &Project, args: &[&str], deadline: Instant) -> Result<Vec<u8>> {
    let mut cmd = Command::new(format!("{}/codex-resources/bwrap", project.release));
    cmd.env_clear()
        .current_dir("/")
        .uid(project.uid)
        .gid(project.gid)
        .env("PATH", "/usr/bin:/bin")
        .env("HOME", "/tmp")
        .args([
            "--die-with-parent",
            "--new-session",
            "--unshare-net",
            "--unshare-pid",
            "--unshare-ipc",
            "--unshare-uts",
            "--dev",
            "/dev",
            "--tmpfs",
            "/tmp",
        ]);
    for dir in [
        "/usr/bin",
        "/usr/lib",
        "/bin",
        "/lib",
        "/etc/passwd",
        "/etc/group",
    ] {
        cmd.args(["--ro-bind", dir, dir]);
    }
    cmd.args([
        "--ro-bind",
        &project.project,
        "/src",
        "--chdir",
        "/tmp",
        "--",
        "/bin/sh",
        "-c",
        GIT_SCRIPT,
        "codex-publish",
        "/src",
    ])
    .args(args);
    run(
        cmd,
        &[],
        if args.is_empty() { 512 } else { LIMIT },
        deadline,
        true,
    )
}

fn run(
    mut cmd: Command,
    stdin: &[u8],
    limit: usize,
    deadline: Instant,
    git: bool,
) -> Result<Vec<u8>> {
    if Instant::now() >= deadline {
        return Err("remote_timeout");
    }
    let (output, writer) = UnixStream::pair().map_err(|_| "service")?;
    let mut child = cmd
        .stdin(Stdio::piped())
        .stdout(Stdio::from(OwnedFd::from(writer)))
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| "service")?;
    drop(cmd);
    let data = (|| {
        // The only stdin writes are a short curl header or an empty Git input.
        child
            .stdin
            .take()
            .ok_or("service")?
            .write_all(stdin)
            .map_err(|_| "service")?;
        let bytes = frame(&output, limit, deadline, false).map_err(|_| {
            if Instant::now() >= deadline {
                "remote_timeout"
            } else {
                "remote_limit"
            }
        })?;
        while Instant::now() < deadline {
            if let Some(status) = child.try_wait().map_err(|_| "service")? {
                return match (status.code(), git) {
                    (Some(0), _) => Ok(bytes),
                    (Some(2), true) => Err("remote_changed"),
                    (Some(3), true) => Err("remote_diverged"),
                    (_, true) => Err("remote_git"),
                    (Some(28), _) => Err("remote_timeout"),
                    (Some(63), _) => Err("remote_limit"),
                    _ => Err("remote_network"),
                };
            }
            thread::sleep(Duration::from_millis(5));
        }
        Err("remote_timeout")
    })();
    if data.is_err() {
        let _ = child.kill();
    }
    let _ = child.wait();
    data
}

// The credential is consumed from a pipe on stdin, never argv, environment,
// the repository, a config file in the worker, or the agent's tool protocol.
// A separate anonymous, sealed descriptor carries only the public request body.
fn body_file(data: &[u8], uid: u32, gid: u32) -> Result<File> {
    // SAFETY: the name is a static NUL-terminated string. We take ownership
    // of the new Linux descriptor exactly once after checking for errors.
    let fd = unsafe {
        libc::memfd_create(
            c"codex-publish".as_ptr(),
            libc::MFD_CLOEXEC | libc::MFD_ALLOW_SEALING,
        )
    };
    if fd < 0 {
        return Err("service");
    }
    let mut file = unsafe { File::from_raw_fd(fd) };
    file.write_all(data)
        .and_then(|_| file.rewind())
        .map_err(|_| "service")?;
    let seals = libc::F_SEAL_SEAL | libc::F_SEAL_WRITE | libc::F_SEAL_SHRINK | libc::F_SEAL_GROW;
    // SAFETY: fd remains owned by file for both calls below.
    if unsafe { libc::fcntl(fd, libc::F_ADD_SEALS, seals) } < 0
        || unsafe { libc::fchown(fd, uid, gid) } != 0
    {
        return Err("service");
    }
    file.set_permissions(Permissions::from_mode(0o400))
        .map_err(|_| "service")?;
    Ok(file)
}

enum Endpoint<'a> {
    Refs,
    Push,
    Head(&'a str),
    Pulls(u64),
    Create,
}

fn http(
    project: &Project,
    binding: &Binding,
    endpoint: Endpoint,
    data: Option<&[u8]>,
    deadline: Instant,
) -> Result<Vec<u8>> {
    let repo = &binding.repo;
    let git = format!("https://github.com/{repo}.git");
    let api = format!("https://api.github.com/repos/{repo}");
    let mut cmd = Command::new("/usr/bin/curl");
    cmd.env_clear()
        .current_dir("/")
        .gid(project.gid)
        .uid(project.uid)
        .args([
            "-q",
            "--silent",
            "--proto",
            "=https",
            "--max-redirs",
            "0",
            "--connect-timeout",
            "4",
            "--max-time",
            "8",
            "--max-filesize",
            "2097152",
            "--cacert",
            "/etc/ssl/certs/ca-certificates.crt",
            "--user-agent",
            "codex-istore",
            "--header",
            "@-",
            "--write-out",
            "\n%{http_code}",
        ]);
    let auth = if matches!(endpoint, Endpoint::Refs | Endpoint::Push) {
        let basic = STANDARD.encode(format!("x-access-token:{}", binding.token));
        format!("Authorization: Basic {basic}\n")
    } else {
        cmd.args(["--header", "Accept: application/vnd.github+json"]);
        format!("Authorization: Bearer {}\n", binding.token)
    };
    let url = match endpoint {
        Endpoint::Refs => format!("{git}/info/refs?service=git-receive-pack"),
        Endpoint::Push => {
            cmd.args([
                "--header",
                "Content-Type: application/x-git-receive-pack-request",
                "--header",
                "Accept: application/x-git-receive-pack-result",
            ]);
            format!("{git}/git-receive-pack")
        }
        Endpoint::Head(branch) if valid_branch(branch) => format!("{api}/git/ref/heads/{branch}"),
        Endpoint::Pulls(page) => format!("{api}/pulls?state=open&per_page=15&page={page}"),
        Endpoint::Create => {
            cmd.args(["--header", "Content-Type: application/json"]);
            format!("{api}/pulls")
        }
        _ => return Err("invalid"),
    };
    cmd.args(["--url", &url]);
    transmit(cmd, project.uid, project.gid, &auth, data, deadline).map_err(|code| match code {
        "remote_not_found" if matches!(endpoint, Endpoint::Head(_)) => "remote_unpushed",
        "remote_not_found" => "remote_access",
        _ => code,
    })
}

fn transmit(
    mut cmd: Command,
    uid: u32,
    gid: u32,
    auth: &str,
    data: Option<&[u8]>,
    deadline: Instant,
) -> Result<Vec<u8>> {
    let body = data.map(|bytes| body_file(bytes, uid, gid)).transpose()?;
    if let Some(file) = &body {
        let fd = file.as_raw_fd();
        cmd.args(["--data-binary", &format!("@/proc/self/fd/{fd}")]);
        // SAFETY: fcntl is async-signal-safe and clears CLOEXEC only in this
        // child, not for any concurrent workspace processes.
        unsafe {
            cmd.pre_exec(move || {
                if libc::fcntl(fd, libc::F_SETFD, 0) < 0 {
                    return Err(std::io::Error::last_os_error());
                }
                Ok(())
            });
        }
    }
    let mut bytes = run(cmd, auth.as_bytes(), REPLY + 4, deadline, false)?;
    let split = bytes.len().checked_sub(4).ok_or("remote_network")?;
    match &bytes[split..] {
        b"\n200" | b"\n201" => {
            bytes.truncate(split);
            Ok(bytes)
        }
        b"\n401" | b"\n403" => Err("remote_access"),
        b"\n404" => Err("remote_not_found"),
        b"\n422" => Err("remote_pr"),
        _ => Err("remote_network"),
    }
}

// Smart HTTP v0. Request only report-status (no side-band); one explicit
// old->new ref change provides compare-and-swap if another push races ours.
fn packet(out: &mut Vec<u8>, payload: &str) {
    out.extend_from_slice(format!("{:04x}", payload.len() + 4).as_bytes());
    out.extend_from_slice(payload.as_bytes());
}

fn packets(mut data: &[u8]) -> Result<Vec<&[u8]>> {
    let mut result = Vec::new();
    while !data.is_empty() {
        let header = data.get(..4).ok_or("remote_protocol")?;
        if !header.iter().all(u8::is_ascii_hexdigit) {
            return Err("remote_protocol");
        }
        let n = usize::from_str_radix(
            std::str::from_utf8(header).map_err(|_| "remote_protocol")?,
            16,
        )
        .map_err(|_| "remote_protocol")?;
        if n == 0 {
            result.push(&data[..0]);
            data = &data[4..];
        } else {
            let row = data.get(4..n).ok_or("remote_protocol")?;
            result.push(row.strip_suffix(b"\n").unwrap_or(row));
            data = &data[n..];
        }
        if result.len() > 20000 {
            return Err("remote_limit");
        }
    }
    Ok(result)
}

fn advertisement(data: &[u8], branch: &str, base: &str) -> Result<(String, String)> {
    let rows = packets(data)?;
    if rows.len() < 4
        || rows[0] != b"# service=git-receive-pack"
        || !rows[1].is_empty()
        || !rows.last().is_some_and(|r| r.is_empty())
    {
        return Err("remote_protocol");
    }
    let reference = format!("refs/heads/{branch}");
    let excluded = format!("refs/heads/{base}");
    let mut old = String::new();
    let mut common = String::new();
    for (i, row) in rows[2..rows.len() - 1].iter().enumerate() {
        let mut fields = row.split(|&c| c == 0);
        let line = fields.next().ok_or("remote_protocol")?;
        if i == 0
            && !fields
                .next()
                .is_some_and(|caps| caps.split(|&c| c == b' ').any(|c| c == b"report-status"))
        {
            return Err("remote_protocol");
        }
        let oid = std::str::from_utf8(line.get(..40).ok_or("remote_protocol")?)
            .map_err(|_| "remote_protocol")?;
        if !sha(oid) || line.get(40) != Some(&b' ') {
            return Err("remote_protocol");
        }
        if &line[41..] == reference.as_bytes() {
            old = oid.to_owned();
        }
        if &line[41..] == excluded.as_bytes() {
            common = oid.to_owned();
        }
    }
    Ok((old, common))
}

fn update(old: &str, target: &Target, pack: &[u8]) -> Result<Vec<u8>> {
    if !pack.starts_with(b"PACK")
        || pack.len() > LIMIT
        || !valid_branch(&target.branch)
        || !sha(&target.head)
        || target.head == ZERO
        || (!old.is_empty() && !sha(old))
    {
        return Err("remote_git");
    }
    let mut out = Vec::with_capacity(pack.len() + 300);
    let before = if old.is_empty() { ZERO } else { old };
    packet(
        &mut out,
        &format!(
            "{before} {} refs/heads/{}\0report-status\n",
            target.head, target.branch
        ),
    );
    out.extend_from_slice(b"0000");
    out.extend_from_slice(pack);
    Ok(out)
}

fn pushed(bytes: &[u8], branch: &str) -> Result<()> {
    let rows = packets(bytes)?;
    if rows.len() != 3
        || rows[0] != b"unpack ok"
        || rows[1] != format!("ok refs/heads/{branch}").as_bytes()
        || !rows[2].is_empty()
    {
        return Err("remote_rejected");
    }
    Ok(())
}

fn tip(project: &Project, binding: &Binding, deadline: Instant) -> Result<Target> {
    let bytes = local_git(project, &[], deadline)?;
    let text = std::str::from_utf8(&bytes).map_err(|_| "remote_git")?;
    let mut lines = text.lines();
    let branch = lines
        .next()
        .and_then(|s| s.strip_prefix("refs/heads/"))
        .ok_or("remote_git")?;
    let head = lines.next().ok_or("remote_git")?;
    if !valid_branch(branch) || !sha(head) || head == ZERO || lines.next().is_some() {
        return Err("remote_git");
    }
    Ok(Target {
        branch: branch.to_owned(),
        head: head.to_owned(),
        project: project.project.clone(),
        repo: binding.repo.clone(),
    })
}

fn pull_summary(repo: &str, item: &Value) -> Result<Value> {
    let number = item["number"]
        .as_u64()
        .filter(|n| *n > 0)
        .ok_or("remote_protocol")?;
    let text = |value: &Value| {
        value
            .as_str()
            .unwrap_or_default()
            .chars()
            .filter(|c| !c.is_control())
            .take(240)
            .collect::<String>()
    };
    Ok(json!({
        "number": number, "url": format!("https://github.com/{repo}/pull/{number}"),
        "title": text(&item["title"]), "author": text(&item["user"]["login"]),
        "head": text(&item["head"]["ref"]), "base": text(&item["base"]["ref"]),
        "draft":item["draft"].as_bool().unwrap_or_default()
    }))
}

fn pull_body(target: &Target, data: &Value) -> Result<Value> {
    let base = data["base"].as_str().ok_or("invalid")?;
    let title = data["title"].as_str().ok_or("invalid")?.trim();
    let body = data["body"].as_str().ok_or("invalid")?;
    let draft = data["draft"].as_bool().ok_or("invalid")?;
    if !valid_branch(base)
        || base == target.branch
        || title.is_empty()
        || title.chars().count() > 256
        || title.chars().any(char::is_control)
        || body.len() > 10000
        || body.contains('\0')
    {
        return Err("invalid");
    }
    Ok(json!({"base":base, "head":target.branch, "title":title, "body":body, "draft":draft}))
}

fn parse_json(bytes: &[u8]) -> Result<Value> {
    serde_json::from_slice(bytes).map_err(|_| "remote_protocol")
}

pub fn handle(
    project: &Project,
    server: &Server,
    session: &str,
    command: &str,
    payload: &Value,
    write: bool,
) -> Result<Value> {
    if !payload.is_object()
        || session.is_empty()
        || server.closed()
        || project.uid == 0
        || project.gid == 0
    {
        return Err("access");
    }
    let _guard = BUSY.try_lock().map_err(|_| "busy")?;
    let deadline = Instant::now() + Duration::from_secs(24);
    let binding = Binding::read(&project.project, std::path::Path::new(CONFIG))?;
    let local_deadline = || deadline.min(Instant::now() + Duration::from_secs(4));
    match command {
        "remote_info" => {
            let mut out = json!({"repository":binding.repo,"base":binding.base});
            if let Ok(target) = tip(project, &binding, local_deadline()) {
                out["branch"] = json!(target.branch);
                out["head"] = json!(target.head);
                if write && project.can_write {
                    out["ticket"] = json!(target.issue(session)?);
                }
            }
            return Ok(out);
        }
        "remote_list" => {
            if payload["repository"] != binding.repo {
                return Err("remote_changed");
            }
            let page = payload["page"]
                .as_u64()
                .filter(|n| (1..=1000).contains(n))
                .ok_or("invalid")?;
            let data = parse_json(&http(
                project,
                &binding,
                Endpoint::Pulls(page),
                None,
                deadline,
            )?)?;
            let items = data
                .as_array()
                .ok_or("remote_protocol")?
                .iter()
                .take(15)
                .map(|pr| pull_summary(&binding.repo, pr))
                .collect::<Result<Vec<_>>>()?;
            return Ok(
                json!({"repository":binding.repo,"more":items.len()==15 && page<1000,"pulls":items}),
            );
        }
        "remote_create" | "remote_push" if !write || !project.can_write => {
            return Err("project_readonly")
        }
        "remote_create" | "remote_push" => {}
        _ => return Err("invalid"),
    }
    let target = tip(project, &binding, local_deadline())?;
    target.confirm(session, payload)?;
    if command == "remote_push" {
        let refs = http(project, &binding, Endpoint::Refs, None, deadline)?;
        let (old, common) = advertisement(&refs, &target.branch, &binding.base)?;
        if old == target.head {
            return Ok(json!({"unchanged": true}));
        }
        let pack = local_git(
            project,
            &[&target.branch, &target.head, &old, &common],
            deadline,
        )?;
        let bytes = update(&old, &target, &pack)?;
        drop(pack);
        if server.closed() {
            return Err("project_changed");
        }
        let status = http(project, &binding, Endpoint::Push, Some(&bytes), deadline)?;
        pushed(&status, &target.branch)?;
        return Ok(json!({"pushed":true,"head":target.head}));
    }
    let params = pull_body(&target, payload)?;
    let commit = http(
        project,
        &binding,
        Endpoint::Head(&target.branch),
        None,
        deadline,
    )?;
    if parse_json(&commit)?["object"]["sha"] != target.head {
        return Err("remote_unpushed");
    }
    if server.closed() {
        return Err("project_changed");
    }
    let data = http(
        project,
        &binding,
        Endpoint::Create,
        Some(params.to_string().as_bytes()),
        deadline,
    )?;
    Ok(json!({"pull":pull_summary(&binding.repo, &parse_json(&data)?)?}))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        fs,
        path::{Path, PathBuf},
    };

    fn target(head: &str) -> Target {
        Target {
            project: "/mnt/disk/project".into(),
            repo: "team/lib".into(),
            branch: "topic".into(),
            head: head.to_owned(),
        }
    }

    #[test]
    fn binding_rejects_url_overrides_credentials_and_invalid_refs() {
        let mut entry = json!({"repository":"demo/repo","token":"test_1234567890_abcdef"});
        assert!(Binding::parse(&entry).is_ok());
        for s in [
            "https://other.test/team/repo",
            "team/repo?x",
            "owner/../repo",
            "team/repo.git",
            "team/..",
            "a:b@host/repo",
        ] {
            entry["repository"] = json!(s);
            assert!(Binding::parse(&entry).is_err(), "{s}");
        }
        entry["repository"] = json!("demo/repo");
        entry["token"] = json!("test_1234567890_abcdef\nX-Injected: y");
        assert!(Binding::parse(&entry).is_err());
        for name in [
            "",
            "-f",
            "refs/tags/x:",
            "HEAD",
            "x/../y",
            "a//b",
            "a.lock",
            "x\nother",
            "topic?",
        ] {
            assert!(!valid_branch(name), "{name}");
        }
        assert!(valid_branch("release/v2.0"));
    }

    #[test]
    fn config_requires_a_private_single_link_root_file_and_an_exact_project_match() {
        let temp = Temp::new();
        let path = temp.0.join("config");
        let alias = temp.0.join("alias");
        let entry = json!({"repository":"demo/repo","token":"test_1234567890_abcdef"});
        let config = json!({"projects": {"/mnt/demo": entry}});
        fs::write(&path, config.to_string()).unwrap();
        fs::set_permissions(&path, Permissions::from_mode(0o644)).unwrap();
        assert!(Binding::read("/mnt/demo", &path).is_err());
        fs::set_permissions(&path, Permissions::from_mode(0o600)).unwrap();
        let is_root = fs::metadata(&path).unwrap().uid() == 0;
        assert_eq!(Binding::read("/mnt/demo", &path).is_ok(), is_root);
        assert!(Binding::read("/mnt/other", &path).is_err());
        std::os::unix::fs::symlink(&path, &alias).unwrap();
        assert!(Binding::read("/mnt/demo", &alias).is_err());
        fs::remove_file(&alias).unwrap();
        fs::hard_link(&path, &alias).unwrap();
        assert!(Binding::read("/mnt/demo", &path).is_err());
    }

    #[test]
    fn tickets_are_session_bound_and_cannot_be_replayed_or_used_for_a_new_tip() {
        let a = target(&"a".repeat(40));
        let mut input = json!({"repository":a.repo,"head":a.head,"branch":a.branch,"confirm":true,"ticket":a.issue("user").unwrap()});
        assert!(a.confirm("wrong", &input).is_err());
        assert!(a.confirm("user", &input).is_ok());
        assert!(a.confirm("user", &input).is_err());
        input["ticket"] = json!(a.issue("user").unwrap());
        assert!(target(&"b".repeat(40)).confirm("user", &input).is_err());
        input["ticket"] = json!(a.issue("user").unwrap());
        input["confirm"] = json!(false);
        assert!(a.confirm("user", &input).is_err());
    }

    #[test]
    fn pull_request_contains_only_supported_fields_and_uses_a_trusted_url() {
        let t = target(&"c".repeat(40));
        let mut data = json!({"base":"main","title":"Fix tests","body":"Changes","draft":true, "head":"other"});
        let request = pull_body(&t, &data).unwrap();
        assert_eq!(request["head"], "topic");
        assert_eq!(request["draft"], true);
        data["base"] = json!("topic");
        assert!(pull_body(&t, &data).is_err());
        let summary=pull_summary(&t.repo,&json!({"number":28,"title":"Fix tests","html_url":"javascript:bad", "token":"sensitive"})).unwrap();
        assert_eq!(summary["url"], "https://github.com/team/lib/pull/28");
        assert!(!summary.to_string().contains("sensitive"));
        assert!(pushed(b"000eunpack ok\n0000", "topic").is_err());
        for invalid in [b"0010".as_slice(), b"0001", b"0gag", b"0000"] {
            assert!(advertisement(invalid, "topic", "main").is_err());
        }
    }

    #[test]
    fn curl_uses_a_private_header_and_separate_binary_body_against_loopback() {
        use std::net::TcpListener;
        if !Path::new("/usr/bin/curl").is_file() {
            return;
        }
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let host = listener.local_addr().unwrap();
        let mock = thread::spawn(move || {
            let (mut socket, _) = listener.accept().unwrap();
            socket
                .set_read_timeout(Some(Duration::from_secs(4)))
                .unwrap();
            let mut request = Vec::new();
            let mut buf = [0; 512];
            while request.len() < 4096 && !request.ends_with(b"PACK\0\xff") {
                let count = socket.read(&mut buf).unwrap();
                if count == 0 {
                    break;
                }
                request.extend_from_slice(&buf[..count]);
            }
            assert!(request.starts_with(b"POST /push HTTP/1.1\r\n"));
            assert!(
                String::from_utf8_lossy(&request).contains("Authorization: Bearer mock_secret\r\n")
            );
            assert!(request.ends_with(b"\r\n\r\nPACK\0\xff"));
            socket
                .write_all(
                    b"HTTP/1.1 201 Created\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}",
                )
                .unwrap();
        });
        let mut cmd = Command::new("/usr/bin/curl");
        cmd.env_clear().current_dir("/").args([
            "-q",
            "--silent",
            "--max-time",
            "3",
            "--header",
            "@-",
            "--write-out",
            "\n%{http_code}",
        ]);
        cmd.arg(format!("http://{host}/push"));
        let uid = unsafe { libc::getuid() };
        let gid = unsafe { libc::getgid() };
        let (uid, gid) = if uid == 0 {
            cmd.uid(65534).gid(65534);
            (65534, 65534)
        } else {
            (uid, gid)
        };
        let result = transmit(
            cmd,
            uid,
            gid,
            "Authorization: Bearer mock_secret\n",
            Some(b"PACK\0\xff"),
            Instant::now() + Duration::from_secs(4),
        )
        .unwrap();
        assert_eq!(result, b"{}");
        mock.join().unwrap();
    }

    struct Temp(PathBuf);
    impl Temp {
        fn new() -> Self {
            let path = std::env::temp_dir().join(format!(
                "codex-remote-{}-{}",
                std::process::id(),
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap()
                    .as_nanos()
            ));
            fs::create_dir(&path).unwrap();
            Self(path)
        }
    }
    impl Drop for Temp {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn git(dir: &Path, args: &[&str], input: &[u8]) -> Vec<u8> {
        let mut cmd = Command::new("/usr/bin/git");
        cmd.env_clear()
            .env("PATH", "/usr/bin:/bin")
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .args(args)
            .current_dir(dir);
        run(
            cmd,
            input,
            65536,
            Instant::now() + Duration::from_secs(3),
            false,
        )
        .unwrap()
    }

    fn pack(repo: &Path, args: &[&str]) -> Result<Vec<u8>> {
        let dir = Temp::new();
        let mut cmd = Command::new("/bin/sh");
        cmd.current_dir(&dir.0)
            .env_clear()
            .env("PATH", "/usr/bin:/bin")
            .args(["-c", GIT_SCRIPT, "publish"])
            .arg(repo)
            .args(args);
        run(
            cmd,
            &[],
            LIMIT,
            Instant::now() + Duration::from_secs(3),
            true,
        )
    }

    #[test]
    fn publish_to_an_offline_git_receive_pack_without_trusting_project_config() {
        if !Path::new("/usr/bin/git").is_file() {
            return;
        }
        let src = Temp::new();
        let dest = Temp::new();
        git(&dest.0, &["init", "--bare", "--template="], &[]);
        git(&src.0, &["init", "--template=", "-b", "topic"], &[]);
        let mut previous = String::new();
        let mut history = Vec::new();
        for i in 0..2 {
            fs::write(src.0.join("contents.txt"), format!("Iteration {i}\n")).unwrap();
            git(&src.0, &["add", "contents.txt"], &[]);
            git(
                &src.0,
                &[
                    "-c",
                    "user.name=Test",
                    "-c",
                    "user.email=user@example.invalid",
                    "commit",
                    "-m",
                    "test",
                ],
                &[],
            );
            git(&src.0, &["pack-refs", "--all"], &[]);
            let head = String::from_utf8(git(&src.0, &["rev-parse", "HEAD"], &[]))
                .unwrap()
                .trim()
                .to_owned();
            let original = fs::read(src.0.join(".git/config")).unwrap();
            // An ordinary invocation inside the source directory would reject this config.
            fs::write(src.0.join(".git/config"), b"[invalid config\n").unwrap();
            let description = String::from_utf8(pack(&src.0, &[]).unwrap()).unwrap();
            assert_eq!(description, format!("refs/heads/topic\n{head}\n"));
            let mut refs = Vec::new();
            packet(&mut refs, "# service=git-receive-pack\n");
            refs.extend_from_slice(b"0000");
            refs.extend(git(
                &dest.0,
                &["receive-pack", "--stateless-rpc", "--advertise-refs", "."],
                &[],
            ));
            let (old, base) = advertisement(&refs, "topic", "main").unwrap();
            assert_eq!(old, previous);
            let bytes = pack(&src.0, &["topic", &head, &old, &base]).unwrap();
            let body = update(&old, &target(&head), &bytes).unwrap();
            let res = git(&dest.0, &["receive-pack", "--stateless-rpc", "."], &body);
            pushed(&res, "topic").unwrap();
            let actual = git(&dest.0, &["rev-parse", "refs/heads/topic"], &[]);
            assert_eq!(actual, format!("{head}\n").as_bytes());
            fs::write(src.0.join(".git/config"), original).unwrap();
            previous = head;
            history.push(previous.clone());
        }
        git(&src.0, &["reset", "--soft", &history[0]], &[]);
        assert_eq!(
            pack(&src.0, &["topic", &history[0], &history[1], ""]),
            Err("remote_diverged")
        );
        assert_eq!(
            pack(&src.0, &["topic", &history[1], &history[0], ""]),
            Err("remote_changed")
        );
    }
}
