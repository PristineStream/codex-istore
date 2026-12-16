//! Files and local Git. Commands run through the selected App Server so the
//! gateway never has to open an arbitrary user-supplied path.
use crate::{protocol::Result, runtime::Project, server::Server, terminal};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

const EDIT_LIMIT: usize = 12 * 1024;
const PREVIEW_LIMIT: usize = 24 * 1024;
const CAPTURE: usize = 40 * 1024;
const READ: &str = "istore-read";
const WRITE: &str = "istore-write";
const GIT_WRITE: &str = "istore-local-git";

// Each filename and body is a separate argv element. Resolve the parent with
// physical directory traversal and refuse symbolic links, including the leaf.
const DIRECTORY: &str = r#"
target="$PWD"
if [ -n "$1" ]; then target="${PWD%/}/$1"; fi
cd -P "$target" && [ "$PWD" = "$target" ] || exit 30
"#;
const LIST: &str = r#"
for path in ./.[!.]* ./..?* ./*; do
    [ "$path" != ./.git ] && [ ! -L "$path" ] || continue
    if [ -d "$path" ]; then kind=d
    elif [ -f "$path" ]; then kind=f
    else continue
    fi
    printf '%s%s\0' "$kind" "$path"
done
"#;
const LOCATE: &str = r#"
file="./$2"
[ ! -L "$file" ] || exit 30
"#;
const PREVIEW: &str = r#"
[ -f "$file" ] && [ -r "$file" ] || exit 30
head -c 24577 "$file" || exit 30
"#;
const SAVE: &str = r#"
umask 077
tmp=$(mktemp ./.codex-edit.XXXXXX) || exit 30
trap 'rm -f "$tmp"' EXIT
if [ -n "$3" ]; then
    [ -f "$file" ] && [ -w "$file" ] || exit 30
    hash=$(sha256sum < "$file") || exit 30
    [ "${hash%% *}" = "$3" ] || exit 31
    cp -p "$file" "$tmp" || exit 30
    printf %s "$4" > "$tmp" || exit 30
    [ ! -L "$file" ] && [ "$(sha256sum < "$file")" = "$hash" ] || exit 31
    mv -fT "$tmp" "$file" || exit 30
else
    printf %s "$4" > "$tmp" || exit 30
    ln -T "$tmp" "$file" || exit 31
fi
"#;

// Fixed Git operations ignore global settings, hooks, pagers and network
// transports. Reject repositories that would invoke external filters.
const GIT_SETUP: &str = r#"
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 GIT_TERMINAL_PROMPT=0
export GIT_ALLOW_PROTOCOL='' GIT_NO_LAZY_FETCH=1 GIT_ATTR_NOSYSTEM=1
g() {
    /usr/bin/git --no-pager --no-optional-locks --literal-pathspecs \
        -c core.hooksPath=/dev/null -c core.fsmonitor=false -c core.quotePath=false \
        -c submodule.recurse=false -c log.showSignature=false -c gc.auto=0 -c maintenance.auto=false "$@"
}
"#;
const GIT: &str = r#"
[ -d .git ] && [ ! -L .git ] && [ -f .git/HEAD ] || exit 32
[ -f .git/config ] && [ ! -L .git/config ] && [ ! -e .git/config.worktree ] && [ ! -e .git/commondir ] || exit 33
keys=$(g config --file .git/config --no-includes --name-only --list) || exit 33
if printf '%s\n' "$keys" | grep -Eiq '^(include(if)?|filter)\.|^core\.worktree$|^merge\..*\.driver$'; then exit 33; fi
[ "$(g rev-parse --show-toplevel)" = "$PWD" ] || exit 32
revision() {
    { cat .git/HEAD; g rev-parse --verify HEAD 2>/dev/null || :; if [ -f .git/index ]; then sha256sum < .git/index; fi; } | sha256sum | cut -d' ' -f1
}
"#;
const STATUS: &str = r#"
branch=$(g symbolic-ref --quiet --short HEAD || g rev-parse --short HEAD) || exit 32
printf '%s\0%s\0' "$branch" "$(revision)"
g status --porcelain=v1 -z --no-renames --untracked-files=all --ignore-submodules=all
"#;
const REFS: &str = r#"
g for-each-ref --count=100 --format='%(refname:strip=2)' refs/heads || exit 34
printf '\0'
if g rev-parse --verify HEAD >/dev/null 2>&1; then g log -n 30 --no-show-signature --format='%H %s'; fi
"#;
const GUARD: &str = r#"
[ "$(revision)" = "$1" ] || exit 31
shift
"#;
const STAGE: &str = r#"[ ! -d "$1" ] && g add -- "$1""#;
const UNSTAGE: &str = r#"[ ! -d "$1" ] && g reset -q -- "$1""#;
const COMMIT: &str = r#"
g diff --cached --ignore-submodules=none --no-ext-diff --no-textconv --raw --no-renames |
    grep -Eq '^:160000 |^:[0-9]+ 160000 ' && exit 33
g -c user.name="$1" -c user.email="$2" commit --no-gpg-sign -m "$3""#;
const CREATE_BRANCH: &str =
    r#"g check-ref-format --branch "$1" && g switch --no-guess --no-overwrite-ignore -c "$1""#;
const SWITCH_BRANCH: &str =
    r#"g check-ref-format --branch "$1" && g switch --no-guess --no-overwrite-ignore "$1""#;
const INIT: &str = r#"[ ! -e .git ] && [ ! -L .git ] && g init -q --template= -b main"#;

fn valid_path(path: &str) -> bool {
    path.len() <= 1024
        && !path.contains(|c: char| c.is_control() || c == '\u{fffd}')
        && path
            .split('/')
            .all(|part| !matches!(part, "" | "." | ".." | ".git") && part.len() <= 255)
}

fn valid_branch(name: &str) -> bool {
    name != "HEAD"
        && !name.contains("..")
        && name.chars().count() <= 128
        && name
            .chars()
            .next()
            .is_some_and(|c| c.is_alphanumeric() || c == '_')
        && name
            .chars()
            .all(|c| c.is_alphanumeric() || "_./-".contains(c))
}

fn valid_hash(hash: &str) -> bool {
    hash.bytes()
        .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}

fn valid_commit(hash: &str) -> bool {
    matches!(hash.len(), 40 | 64) && valid_hash(hash)
}

fn field<'a>(payload: &'a Value, name: &str) -> Result<&'a str> {
    payload[name]
        .as_str()
        .filter(|v| !v.contains('\0'))
        .ok_or("invalid")
}

fn operation(command: &str, payload: &Value, write: bool) -> Result<(&'static str, Vec<String>)> {
    let path = || field(payload, "path").and_then(|s| valid_path(s).then_some(s).ok_or("invalid"));
    let branch =
        || field(payload, "branch").and_then(|s| valid_branch(s).then_some(s).ok_or("invalid"));
    let params = |profile, script: String, values: &[&str]| {
        let mut args = vec!["/bin/sh".into(), "-c".into(), script, "codex-istore".into()];
        args.extend(values.iter().map(|v| v.to_string()));
        Ok((profile, args))
    };
    match command {
        "list" => {
            let dir = field(payload, "path")?;
            if !dir.is_empty() && !valid_path(dir) {
                return Err("invalid");
            }
            params(READ, [DIRECTORY, LIST].concat(), &[dir])
        }
        "search" => {
            let query = field(payload, "query")?;
            if query.chars().count() > 128 || query.contains(char::is_control) {
                return Err("invalid");
            }
            let mut escaped = String::new();
            for ch in query.chars() {
                if "\\*?[".contains(ch) {
                    escaped.push('\\');
                }
                escaped.push(ch);
            }
            params(
                READ,
                r#"if [ "$PWD" = / ]; then
    find . \( -path ./proc -o -path ./sys -o -path ./dev -o -name .git \) -prune -o -type f -ipath "*$1*" -print0
else
    find . -name .git -prune -o -type f -ipath "*$1*" -print0
fi"#.into(),
                &[&escaped],
            )
        }
        "read" | "save" => {
            let file = path()?;
            let (dir, name) = file.rsplit_once('/').unwrap_or(("", file));
            if command == "read" {
                return params(READ, [DIRECTORY, LOCATE, PREVIEW].concat(), &[dir, name]);
            }
            if !write {
                return Err("project_readonly");
            }
            let text = field(payload, "text")?;
            let rev = field(payload, "revision")?;
            if text.len() > EDIT_LIMIT || !(rev.is_empty() || (rev.len() == 64 && valid_hash(rev)))
            {
                return Err("invalid");
            }
            params(
                WRITE,
                [DIRECTORY, LOCATE, SAVE].concat(),
                &[dir, name, rev, text],
            )
        }
        "run" => {
            let script = field(payload, "line")?;
            if script.len() > 4096 || script.trim().is_empty() {
                return Err("invalid");
            }
            params(if write { WRITE } else { READ }, script.into(), &[])
        }
        "status" | "refs" => params(
            READ,
            [
                GIT_SETUP,
                GIT,
                if command == "status" { STATUS } else { REFS },
            ]
            .concat(),
            &[],
        ),
        "diff" => {
            let flags =
                " --no-ext-diff --no-textconv --no-color --no-renames --ignore-submodules=all ";
            let (prefix, suffix, value) = match field(payload, "kind")? {
                "commit" => {
                    let hash = field(payload, "hash")?;
                    if !valid_commit(hash) {
                        return Err("invalid");
                    }
                    ("g show --format=", r#""$1" --"#, hash)
                }
                "branch" => ("g diff", r#""refs/heads/$1...HEAD" --"#, branch()?),
                "staged" => ("g diff --cached", r#"-- "$1""#, path()?),
                "unstaged" => ("g diff", r#"-- "$1""#, path()?),
                "untracked" => (
                    r#"[ -f "$1" ] && [ ! -L "$1" ] && [ "$(readlink -f "./$1")" = "$PWD/$1" ] || exit 30
g diff --no-index"#,
                    r#"-- /dev/null "$1" || [ "$?" = 1 ]"#,
                    path()?,
                ),
                _ => return Err("invalid"),
            };
            params(
                READ,
                [GIT_SETUP, GIT, prefix, flags, suffix].concat(),
                &[value],
            )
        }
        "init" | "stage" | "unstage" | "commit" | "create_branch" | "switch_branch" => {
            if !write {
                return Err("project_readonly");
            }
            if command == "init" {
                return params(GIT_WRITE, [GIT_SETUP, INIT].concat(), &[]);
            }
            let rev = field(payload, "revision")?;
            if rev.len() != 64 || !valid_hash(rev) {
                return Err("invalid");
            }
            let (script, values) = match command {
                "stage" => (STAGE, vec![rev, path()?]),
                "unstage" => (UNSTAGE, vec![rev, path()?]),
                "create_branch" => (CREATE_BRANCH, vec![rev, branch()?]),
                "switch_branch" => (SWITCH_BRANCH, vec![rev, branch()?]),
                "commit" => {
                    let name = field(payload, "name")?;
                    let email = field(payload, "email")?;
                    let message = field(payload, "message")?;
                    if [name, email, message].iter().any(|v| {
                        v.trim().is_empty() || v.len() > 512 || v.contains(char::is_control)
                    }) || name.contains(['<', '>'])
                        || email.contains(['<', '>'])
                        || email.contains(char::is_whitespace)
                        || !email.split_once('@').is_some_and(|(a, b)| {
                            !a.is_empty() && !b.is_empty() && !b.contains('@')
                        })
                    {
                        return Err("invalid");
                    }
                    (COMMIT, vec![rev, name.trim(), email, message.trim()])
                }
                _ => return Err("invalid"),
            };
            params(GIT_WRITE, [GIT_SETUP, GIT, GUARD, script].concat(), &values)
        }
        _ => Err("invalid"),
    }
}

// The socket budget applies to the JSON representation, including escaping.
fn clip(text: &str, budget: usize) -> (&str, bool) {
    let mut size = 2;
    for (i, ch) in text.char_indices() {
        size += match ch {
            '\n' | '\t' | '\r' | '"' | '\\' | '\u{8}' | '\u{c}' => 2,
            '\0'..='\u{1f}' => 6,
            _ => ch.len_utf8(),
        };
        if size > budget {
            return (&text[..i], true);
        }
    }
    (text, text.len() >= CAPTURE || text.contains('\u{fffd}'))
}

fn entries(command: &str, text: &str) -> Result<Value> {
    let mut fields = text.split('\0');
    let mut result = json!({});
    if command == "status" {
        let branch = fields.next().ok_or("command")?;
        let rev = fields.next().ok_or("command")?;
        if branch.len() > 1024 || rev.len() != 64 || !valid_hash(rev) {
            return Err("command");
        }
        result["branch"] = json!(branch);
        result["revision"] = json!(rev);
    }
    let mut rows = Vec::new();
    let mut truncated = text.len() >= CAPTURE || (!text.is_empty() && !text.ends_with('\0'));
    let mut budget = 42000usize;
    let max = if command == "search" { 100 } else { 500 };
    let mut fields = fields.peekable();
    while let Some(row) = fields.next() {
        // The last item may have been cut mid-filename by the output limit.
        if fields.peek().is_none() {
            break;
        }
        if rows.len() >= max {
            truncated = true;
            break;
        }
        let offset = if command == "search" { 2 } else { 3 };
        let Some(path) = row.get(offset..).filter(|v| valid_path(v)) else {
            truncated = true;
            continue;
        };
        let entry = match command {
            "list" => json!({"name":path,"directory":row.starts_with('d')}),
            "status" => json!({"path":path,"status":row.get(..2).ok_or("command")?}),
            _ => json!(path),
        };
        let size = entry.to_string().len() + 1;
        if size > budget {
            truncated = true;
            break;
        }
        budget -= size;
        rows.push(entry);
    }
    if command == "list" {
        rows.sort_by(|a, b| {
            b["directory"]
                .as_bool()
                .cmp(&a["directory"].as_bool())
                .then_with(|| a["name"].as_str().cmp(&b["name"].as_str()))
        });
    }
    result[if command == "status" {
        "changes"
    } else {
        "files"
    }] = Value::Array(rows);
    result["truncated"] = json!(truncated);
    Ok(result)
}

fn format_result(command: &str, profile: &str, result: &Value) -> Result<Value> {
    let code = result["exitCode"].as_i64().ok_or("command")?;
    let stdout = result["stdout"].as_str().ok_or("command")?;
    if command == "run" {
        let (out, partial) = clip(stdout, 29000);
        let (err, short) = clip(result["stderr"].as_str().unwrap_or(""), 15000);
        return Ok(json!({"stdout":out,"stderr":err,"exitCode":code,"truncated":partial||short}));
    }
    if code != 0 {
        return Err(match code {
            30 => "file_access",
            31 => "conflict",
            32 => "review_project",
            33 => "git_config",
            124 => "tools_timeout",
            _ if profile == GIT_WRITE => "git_write",
            _ => "command",
        });
    }
    match command {
        "read" => {
            let partial = stdout.len() > PREVIEW_LIMIT;
            let preview = if partial {
                stdout.strip_suffix('\u{fffd}').unwrap_or(stdout)
            } else {
                stdout
            };
            if preview.contains(['\0', '\u{fffd}']) {
                return Err("binary");
            }
            let (text, clipped) = clip(preview, 39500);
            let editable = !clipped && !partial && stdout.len() <= EDIT_LIMIT;
            let rev = if editable {
                format!("{:x}", Sha256::digest(stdout.as_bytes()))
            } else {
                String::new()
            };
            Ok(json!({"text":text,"truncated":partial||clipped,"editable":editable,"revision":rev}))
        }
        "diff" => {
            let (text, truncated) = clip(stdout, 39500);
            Ok(json!({"text":text,"truncated":truncated}))
        }
        "refs" => {
            let (names, log) = stdout.split_once('\0').ok_or("command")?;
            let mut bytes = 0;
            let branches: Vec<_> = names
                .lines()
                .filter(|n| valid_branch(n))
                .take_while(|n| {
                    bytes += n.len() + 3;
                    bytes <= 38000
                })
                .collect();
            let commits: Vec<_> = log
                .lines()
                .filter_map(|line| {
                    let (hash, title) = line.split_once(' ')?;
                    valid_commit(hash).then(|| json!({"hash":hash,"title":clip(title,320).0}))
                })
                .take(30)
                .collect();
            Ok(json!({"branches":branches,"commits":commits}))
        }
        "list" | "search" | "status" => entries(command, stdout),
        _ => Ok(json!({"ok":true})),
    }
}

pub fn handle(
    project: &Project,
    server: &Server,
    session: &str,
    command: &str,
    payload: &Value,
    write: bool,
) -> Result<Value> {
    if !payload.is_object() {
        return Err("invalid");
    }
    if write && !project.can_write {
        return Err("project_readonly");
    }
    if command.starts_with("pty_") {
        return terminal::handle(project, server, session, command, payload, write);
    }
    let (profile, args) = operation(command, payload, write)?;
    let timeout = if command == "run" { 15000 } else { 7500 };
    let data=server.request("command/exec",json!({
        "command":args,"cwd":project.cwd,"permissionProfile":profile,"outputBytesCap":CAPTURE,"timeoutMs":timeout
    }),timeout+3500).map_err(|code| if code=="timeout" { "tools_timeout" } else { "command" })?;
    format_result(command, profile, &data)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unsafe_paths_and_modes_never_reach_the_shell() {
        for file in [
            "/etc/config",
            "a/../b",
            "aa/.git/index",
            "foo//bar",
            "foo/.",
            "foo\nbar",
            "\0",
        ] {
            assert!(operation("read", &json!({"path":file}), false).is_err());
            assert!(
                operation("save", &json!({"path":file,"revision":"","text":"x"}), true).is_err()
            );
        }
        for action in [
            "init",
            "stage",
            "unstage",
            "commit",
            "switch_branch",
            "create_branch",
        ] {
            assert_eq!(
                operation(action, &json!({}), false).unwrap_err(),
                "project_readonly"
            );
        }
        assert_eq!(
            operation(
                "save",
                &json!({"path":"abc","text":"","revision":""}),
                false
            )
            .unwrap_err(),
            "project_readonly"
        );
        assert!(operation(
            "save",
            &json!({"path":"abc","text":"a".repeat(EDIT_LIMIT+1),"revision":""}),
            true
        )
        .is_err());
        assert!(operation("run", &json!({"line":"a\0b"}), true).is_err());
        assert!(operation("stage", &json!({"path":"file","revision":"missing"}), true).is_err());
        assert!(operation(
            "switch_branch",
            &json!({"branch":"--detach","revision":"a".repeat(64)}),
            true
        )
        .is_err());
        assert!(operation("diff", &json!({"kind":"commit","hash":"--option"}), true).is_err());
        assert!(operation("unknown", &json!({}), true).is_err());
    }

    #[test]
    fn permission_profiles_and_argument_boundaries() {
        for (command, payload) in [
            ("run", json!({"line":"pwd"})),
            (
                "save",
                json!({"path":"dir/file","text":"body","revision":""}),
            ),
        ] {
            assert_eq!(operation(command, &payload, true).unwrap().0, WRITE);
        }
        assert_eq!(
            operation("run", &json!({"line":"pwd"}), false).unwrap().0,
            READ
        );
        assert_eq!(operation("status", &json!({}), true).unwrap().0, READ);
        let path = "-\";echo injected;\"$(uname)*";
        let (profile, args) = operation(
            "stage",
            &json!({"path":path,"revision":"a".repeat(64)}),
            true,
        )
        .unwrap();
        assert_eq!(profile, GIT_WRITE);
        assert_eq!(args.last().unwrap(), path);
        assert!(!args[2].contains(path));
        assert!(args[2].contains("--literal-pathspecs"));
        assert!(args[2].contains("core.hooksPath=/dev/null"));
    }

    #[test]
    fn cap_json_including_escapes_and_ignore_partial_filenames() {
        let data = format_result(
            "run",
            READ,
            &json!({
                "exitCode":1,"stdout":"\u{01}".repeat(CAPTURE),"stderr":"🧪".repeat(CAPTURE/4)
            }),
        )
        .unwrap();
        assert!(data.to_string().len() < 56000);
        assert_eq!(data["truncated"], true);
        assert_eq!(data["exitCode"], 1);
        let data = entries("search", "./one\0./two\0./par").unwrap();
        assert_eq!(data["files"], json!(["one", "two"]));
        assert_eq!(data["truncated"], true);
        let data = entries("list", "f./a\0d./z\0").unwrap();
        assert_eq!(data["files"][0], json!({"name":"z","directory":true}));
        let data = entries("status", &format!("main\0{}\0 M 名字\0", "a".repeat(64))).unwrap();
        assert_eq!(data["branch"], "main");
        assert_eq!(data["changes"], json!([{"path":"名字","status":" M"}]));
        assert!(entries("status", "invalid").is_err());
    }

    #[test]
    fn preview_preserves_utf8_and_checks_conflicts() {
        let preview =
            |text: &str| format_result("read", READ, &json!({"exitCode":0,"stdout":text}));
        let data = preview("abc").unwrap();
        assert_eq!(
            data["revision"],
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        assert_eq!(data["editable"], true);
        assert_eq!(preview("a\0b").unwrap_err(), "binary");
        let large = preview(&"x".repeat(PREVIEW_LIMIT + 1)).unwrap();
        assert_eq!(large["editable"], false);
        assert_eq!(large["truncated"], true);
        assert_eq!(large["revision"], "");
        assert_eq!(
            format_result("save", WRITE, &json!({"exitCode":31,"stdout":""})).unwrap_err(),
            "conflict"
        );
    }

    // Run fixed fixture cases only. Never use the root process to run a
    // project command, even in a disposable test directory.
    #[cfg(target_os = "linux")]
    #[test]
    fn real_files_and_git_roundtrip_as_unprivileged_user() {
        use std::{
            fs,
            os::unix::{
                fs::{chown, symlink, MetadataExt},
                process::CommandExt,
            },
            path::Path,
            process::Command,
        };
        if !Path::new("/usr/bin/git").exists() {
            return;
        }
        let dir = std::env::temp_dir().join(format!("cx-tools-test-{}", crate::runtime::id()));
        fs::create_dir(&dir).unwrap();
        struct Cleanup(std::path::PathBuf);
        impl Drop for Cleanup {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir_all(&self.0);
            }
        }
        let _cleanup = Cleanup(dir.clone());
        let root = fs::metadata("/proc/self").unwrap().uid() == 0;
        if root {
            chown(&dir, Some(65534), Some(65534)).unwrap();
        }
        let call = |name: &str, data: Value| -> Result<Value> {
            let (profile, args) = operation(name, &data, true)?;
            let mut command = Command::new(&args[0]);
            if root {
                command.uid(65534).gid(65534);
            }
            let result = command
                .args(&args[1..])
                .current_dir(&dir)
                .env_clear()
                .env("PATH", "/usr/bin:/bin")
                .env("HOME", &dir)
                .env("LANG", "C.UTF-8")
                .output()
                .unwrap();
            format_result(
                name,
                profile,
                &json!({"stdout":String::from_utf8_lossy(&result.stdout),"exitCode":result.status.code()}),
            )
        };
        let path = "-foo $(uname) [测试].txt";
        let create = json!({"path":path,"text":"one\n","revision":""});
        call("save", create.clone()).unwrap();
        assert_eq!(call("save", create).unwrap_err(), "conflict");
        symlink(path, dir.join("symlink")).unwrap();
        assert_eq!(
            call("read", json!({"path":"symlink"})).unwrap_err(),
            "file_access"
        );
        let original = call("read", json!({"path":path})).unwrap();
        let edit = json!({"path":path,"revision":original["revision"],"text":"two\n"});
        call("save", edit.clone()).unwrap();
        assert_eq!(call("save", edit).unwrap_err(), "conflict");
        assert_eq!(
            call("search", json!({"query":"测试"})).unwrap()["files"],
            json!([path])
        );
        call("init", json!({})).unwrap();
        let revision = || call("status", json!({})).unwrap()["revision"].clone();
        let stage = json!({"path":path,"revision":revision()});
        call("stage", stage.clone()).unwrap();
        assert_eq!(call("unstage", stage).unwrap_err(), "conflict");
        assert!(
            call("diff", json!({"kind":"staged","path":path})).unwrap()["text"]
                .as_str()
                .unwrap()
                .contains("+two")
        );
        call("unstage", json!({"path":path,"revision":revision()})).unwrap();
        call("stage", json!({"path":path,"revision":revision()})).unwrap();
        call("commit",json!({"name":"Test","email":"test@example.com","message":"Initial","revision":revision()})).unwrap();
        assert_eq!(
            call("refs", json!({})).unwrap()["commits"][0]["title"],
            "Initial"
        );
        call(
            "create_branch",
            json!({"branch":"feature/example","revision":revision()}),
        )
        .unwrap();
        assert_eq!(
            call("status", json!({})).unwrap()["branch"],
            "feature/example"
        );
        call(
            "switch_branch",
            json!({"branch":"main","revision":revision()}),
        )
        .unwrap();
        let config = dir.join(".git/config");
        let mut text = fs::read_to_string(&config).unwrap();
        text.push_str("\n[filter \"unsafe\"]\nclean = test\n");
        fs::write(config, text).unwrap();
        assert_eq!(call("status", json!({})).unwrap_err(), "git_config");
    }
}
