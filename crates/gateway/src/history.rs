//! Native history, public transcript projection and catalog operations.
//! User-controlled IDs are resolved against this sandbox's working directory.
//! Never forward tool output, private reasoning or account identifiers.
use crate::{protocol::Result, server::Server};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::time::{Duration, Instant};

pub fn text(source: &str, max: usize) -> String {
    source
        .chars()
        .filter(|c| !c.is_control() || matches!(c, '\t' | '\n'))
        .take(max)
        .collect()
}

fn string(value: &Value) -> &str {
    value.as_str().unwrap_or_default()
}
fn list(value: &Value) -> &[Value] {
    value.as_array().map_or(&[], Vec::as_slice)
}
fn first<'a>(a: &'a Value, b: &'a Value) -> &'a str {
    a.as_str()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| string(b))
}
fn length(value: &Value) -> usize {
    serde_json::to_vec(value).map_or(usize::MAX, |v| v.len())
}
fn bounded(entries: impl IntoIterator<Item = Value>, mut bytes: usize) -> Vec<Value> {
    entries
        .into_iter()
        .take_while(|v| {
            let size = length(v).saturating_add(1);
            if size > bytes {
                return false;
            }
            bytes -= size;
            true
        })
        .collect()
}

pub fn message(item: &Value) -> Option<Value> {
    let mut images = 0;
    let (role, body) = match string(&item["type"]) {
        "agentMessage" => ("agent", string(&item["text"]).to_owned()),
        "exitedReviewMode" => ("agent", string(&item["review"]).to_owned()),
        "userMessage" => {
            let mut parts = Vec::new();
            for part in list(&item["content"]) {
                match string(&part["type"]) {
                    "text" => parts.push(string(&part["text"])),
                    "image" | "localImage" => images += 1,
                    _ => {}
                }
            }
            ("user", parts.join("\n"))
        }
        _ => return None,
    };
    let body = text(&body, 8000);
    if body.is_empty() && images == 0 {
        return None;
    }
    let mut row = json!({"role":role,"text":body});
    if images > 0 {
        row["images"] = json!(images);
    }
    Some(row)
}

pub fn activity(item: &Value) -> Option<Value> {
    let (kind, title) = match string(&item["type"]) {
        "reasoning" => (
            "reasoning",
            list(&item["summary"])
                .iter()
                .filter_map(Value::as_str)
                .collect::<Vec<_>>()
                .join("\n\n"),
        ),
        "commandExecution" => ("command", string(&item["command"]).to_owned()),
        "fileChange" => (
            "files",
            list(&item["changes"])
                .iter()
                .take(5)
                .filter_map(|v| v["path"].as_str())
                .collect::<Vec<_>>()
                .join("\n"),
        ),
        "mcpToolCall" | "dynamicToolCall" => (
            "tool",
            [
                first(&item["server"], &item["namespace"]),
                string(&item["tool"]),
            ]
            .into_iter()
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>()
            .join(" · "),
        ),
        "collabAgentToolCall" => ("agent", string(&item["tool"]).to_owned()),
        "webSearch" => ("search", string(&item["query"]).to_owned()),
        "plan" => ("plan", string(&item["text"]).to_owned()),
        "contextCompaction" => ("compaction", String::new()),
        _ => return None,
    };
    if title.is_empty() && kind != "compaction" {
        return None;
    }
    Some(json!({
        "kind":kind,"id":text(string(&item["id"]),128),
        "title":text(&title,if kind=="reasoning" {2500} else {420}),
        "status":text(string(&item["status"]),30)
    }))
}

fn counters(source: &Value, fields: &[&str]) -> Value {
    if !source.is_object() {
        return Value::Null;
    }
    let mut result = json!({});
    for &key in fields {
        result[key] = if source[key].is_number() {
            source[key].clone()
        } else {
            Value::Null
        };
    }
    result
}

pub fn token_usage(data: &Value) -> Value {
    if !data["total"].is_object() || !data["last"].is_object() {
        return Value::Null;
    }
    let keys = [
        "totalTokens",
        "inputTokens",
        "outputTokens",
        "cachedInputTokens",
        "reasoningOutputTokens",
    ];
    json!({"last":counters(&data["last"],&keys),"total":counters(&data["total"],&keys),
        "modelContextWindow":data["modelContextWindow"].as_u64()})
}

pub fn questions(raw: &Value) -> Result<Value> {
    let mut ids = HashSet::new();
    let mut result = vec![];
    if !(1..=3).contains(&list(raw).len()) {
        return Err("answer_invalid");
    }
    for entry in list(raw) {
        let id = string(&entry["id"]);
        let question = string(&entry["question"]);
        let options = list(&entry["options"]);
        if id.is_empty()
            || id.len() > 512
            || !ids.insert(id)
            || question.trim().is_empty()
            || (!entry["options"].is_null() && !entry["options"].is_array())
            || options.len() > 5
        {
            return Err("answer_invalid");
        }
        let mut choices = vec![];
        for option in options {
            let label = string(&option["label"]);
            if label.trim().is_empty() || label.chars().count() > 240 {
                return Err("answer_invalid");
            }
            choices.push(json!({"label":text(label,75),"value":label,
                "description":text(string(&option["description"]),100)}));
        }
        result.push(json!({"id":id,"header":text(string(&entry["header"]),70),
            "question":text(question,340),"options":choices,
            "other":entry["isOther"]==true || options.is_empty(),"secret":entry["isSecret"]==true}));
    }
    Ok(Value::Array(result))
}

pub fn public_questions(clean: &Value) -> Value {
    Value::Array(
        list(clean)
            .iter()
            .map(|question| {
                let options: Vec<_> = list(&question["options"])
                    .iter()
                    .map(|entry| {
                        json!({
                            "label":entry["label"],"description":entry["description"]
                        })
                    })
                    .collect();
                json!({"header":question["header"],"question":question["question"],
            "other":question["other"],"secret":question["secret"],"options":options})
            })
            .collect(),
    )
}

pub fn answers(clean: &Value, json_answers: &str) -> Result<Value> {
    let entries: Value = serde_json::from_str(json_answers).map_err(|_| "answer_invalid")?;
    if list(clean).is_empty() || list(clean).len() != list(&entries).len() {
        return Err("answer_invalid");
    }
    let mut result = json!({});
    for (question, entry) in list(clean).iter().zip(list(&entries)) {
        let val = if let Some(index) = entry.get("option") {
            let i = index.as_u64().ok_or("answer_invalid")?;
            string(&question["options"][i as usize]["value"])
        } else if question["other"] == true {
            let answer = string(&entry["text"]);
            if answer.len() > 4096 {
                return Err("answer_invalid");
            }
            if question["secret"] == true {
                answer
            } else {
                answer.trim()
            }
        } else {
            return Err("answer_invalid");
        };
        if val.is_empty() {
            return Err("answer_invalid");
        }
        result[string(&question["id"])] = json!({"answers":[val]});
    }
    Ok(json!({"answers":result}))
}

pub fn list_models(s: &Server) -> Result<Value> {
    let response = s.request(
        "model/list",
        json!({"limit":100,"includeHidden":false}),
        5000,
    )?;
    let models=list(&response["data"]).iter().filter(|m| m["hidden"]!=true && m["model"].is_string()).map(|m|{
        let efforts:Vec<_>=list(&m["supportedReasoningEfforts"]).iter().filter_map(|e|e["reasoningEffort"].as_str()).collect();
        json!({"id":m["model"],"name":text(first(&m["displayName"],&m["model"]),90),
            "efforts":efforts,"effort":m["defaultReasoningEffort"],"default":m["isDefault"]==true,
            "image":m["inputModalities"].is_null()||list(&m["inputModalities"]).iter().any(|v|v=="image")})
    });
    Ok(Value::Array(bounded(models, 14000)))
}

fn summary(thread: &Value) -> Value {
    json!({"id":thread["id"],"title":text(first(&thread["name"],&thread["preview"]),100),
        "updatedAt":thread["updatedAt"].as_u64().unwrap_or(0)})
}

fn valid_id(id: &str) -> bool {
    id.len() == 36
        && id.bytes().enumerate().all(|(i, b)| {
            if matches!(i, 8 | 13 | 18 | 23) {
                b == b'-'
            } else {
                b.is_ascii_hexdigit()
            }
        })
}

fn belongs(thread: &Value, cwd: &str) -> bool {
    thread["cwd"] == cwd && valid_id(string(&thread["id"])) && thread["parentThreadId"].is_null()
}

fn read_metadata(s: &Server, cwd: &str, id: &str, timeout: u64) -> Result<Value> {
    if !valid_id(id) {
        return Err("invalid");
    }
    let mut reply = s.request(
        "thread/read",
        json!({"threadId":id,"includeTurns":false}),
        timeout,
    )?;
    let record = reply.get_mut("thread").ok_or("invalid")?.take();
    if !belongs(&record, cwd) || record["id"] != id || string(&record["path"]).is_empty() {
        return Err("invalid");
    }
    Ok(record)
}

fn archived(record: &Value) -> bool {
    string(&record["path"]).contains("/archived_sessions/")
}

pub fn check_thread(s: &Server, cwd: &str, id: &str, is_archived: bool) -> Result<Value> {
    let record = read_metadata(s, cwd, id, 3000)?;
    if archived(&record) != is_archived {
        return Err("invalid");
    }
    Ok(summary(&record))
}

pub fn list_threads(s: &Server, cwd: &str, forks: &[String]) -> Result<Value> {
    let data = s.request(
        "thread/list",
        json!({"cwd":cwd,"limit":25,"sortKey":"updated_at"}),
        4000,
    )?;
    let mut result: Vec<_> = list(&data["data"])
        .iter()
        .filter(|v| belongs(v, cwd) && !archived(v))
        .map(summary)
        .collect();
    // 0.166.0 omits a persisted fork until its first prompt. Recover only
    // remembered forks for this directory and keep the entire lookup bounded.
    let until = Instant::now() + Duration::from_millis(1400);
    for id in forks.iter().take(25) {
        if result.iter().any(|v| v["id"] == id.as_str()) {
            continue;
        }
        let left = until.saturating_duration_since(Instant::now()).as_millis() as u64;
        if left == 0 {
            break;
        }
        if let Ok(record) = read_metadata(s, cwd, id, left) {
            if !archived(&record) {
                result.push(summary(&record));
            }
        }
    }
    result.sort_by_key(|v| std::cmp::Reverse(v["updatedAt"].as_u64().unwrap_or(0)));
    result.truncate(25);
    Ok(Value::Array(result))
}

fn fit_entry(mut value: Value, key: &str, size: usize) -> Option<Value> {
    if length(&value) < size {
        return Some(value);
    }
    let source = value[key].take();
    let free = size.saturating_sub(length(&value) + 8);
    let mut used = 0;
    let body: String = string(&source)
        .chars()
        .take_while(|c| {
            used += if matches!(c, '\n' | '\t' | '\\' | '"') {
                2
            } else {
                c.len_utf8()
            };
            used <= free
        })
        .collect();
    if body.is_empty() {
        return None;
    }
    value[key] = json!(body + "…");
    (length(&value) < size).then_some(value)
}

// Preserve whole page boundaries even when an unusually long answer exceeds
// the browser budget. The native cursor advances past *all* returned turns.
fn project_turn(turn: &Value, budget: usize) -> Value {
    let source = list(&turn["items"]);
    let prompt = source.iter().position(|item| item["type"] == "userMessage");
    let select = |project: fn(&Value) -> Option<Value>, key: &str, mut size: usize| {
        let mut values = vec![];
        let rows = source
            .iter()
            .enumerate()
            .rev()
            .filter(|(i, _)| Some(*i) != prompt);
        for row in rows.filter_map(|(_, item)| project(item)).take(12) {
            let Some(value) = fit_entry(row, key, size) else {
                break;
            };
            size -= length(&value) + 1;
            values.push(value);
        }
        values.reverse();
        values
    };
    let trace = select(activity, "title", 3500.min(budget / 4));
    // Keep the original question visible even after many progress updates.
    let remaining = budget.saturating_sub(250 + length(&json!(trace)));
    let question = prompt.and_then(|i| message(&source[i]));
    let reserve = question
        .as_ref()
        .map_or(0, |v| (length(v) + 1).min(remaining / 3));
    let mut items = select(message, "text", remaining - reserve);
    if let Some(question) = question {
        let room = remaining.saturating_sub(length(&json!(items)));
        if let Some(entry) = fit_entry(question, "text", room) {
            items.insert(0, entry);
        }
    }
    json!({"id":text(string(&turn["id"]),128),"state":text(string(&turn["status"]),30),
        "items":items,"trace":trace})
}

pub fn turn_page(s: &Server, thread: &str, cursor: &str) -> Result<Value> {
    if !valid_id(thread) || cursor.len() > 2048 {
        return Err("invalid");
    }
    for limit in [8, 4, 2, 1] {
        let mut params = json!({"threadId":thread,"limit":limit,"itemsView":"full"});
        if !cursor.is_empty() {
            params["cursor"] = json!(cursor);
        }
        let response = match s.request("thread/turns/list", params, 5500) {
            Err("response_too_large") if limit > 1 => continue,
            value => value?,
        };
        let source = list(&response["data"]);
        let mut bytes = 52000usize;
        let mut turns = Vec::new();
        for (i, turn) in source.iter().enumerate() {
            let remaining = source.len() - i - 1;
            let row = project_turn(turn, bytes.saturating_sub(remaining * 1800));
            bytes = bytes.saturating_sub(length(&row) + 1);
            turns.push(row);
        }
        turns.reverse();
        return Ok(json!({"turns":turns,"cursor":string(&response["nextCursor"])}));
    }
    Err("history")
}

fn quota(raw: &Value) -> Value {
    if !raw.is_object() {
        return Value::Null;
    }
    let keys = ["usedPercent", "windowDurationMins", "resetsAt"];
    let credits = &raw["credits"];
    let credits = if credits.is_object() {
        json!({"balance":credits["balance"].as_str().map(|v|text(v,40)),
            "hasCredits":credits["hasCredits"]==true,"unlimited":credits["unlimited"]==true})
    } else {
        Value::Null
    };
    json!({"planType":text(string(&raw["planType"]),60),"primary":counters(&raw["primary"],&keys),
           "secondary":counters(&raw["secondary"],&keys),"credits":credits})
}

// Independent calls may succeed even when one entitlement or endpoint is unavailable.
// Use the same multiplexed subprocess, never a second copy of the account state.
fn pair<A: Send, B>(a: impl FnOnce() -> A + Send, b: impl FnOnce() -> B) -> Result<(A, B)> {
    std::thread::scope(|scope| {
        let left = std::thread::Builder::new()
            .spawn_scoped(scope, a)
            .map_err(|_| "busy")?;
        let right = b();
        Ok((left.join().map_err(|_| "server")?, right))
    })
}

pub fn usage(s: &Server) -> Result<Value> {
    let account = s
        .request("account/read", json!({"refreshToken":false}), 3000)
        .unwrap_or_default();
    let (limits, totals) = pair(
        || {
            s.request(
                "account/rateLimits/read",
                json!({"excludeResetCreditDetails":true}),
                8000,
            )
            .unwrap_or_default()
        },
        || {
            s.request("account/usage/read", json!({}), 8000)
                .unwrap_or_default()
        },
    )?;
    let profile = &account["account"];
    let public = if profile["type"] == "chatgpt" {
        json!({"planType":text(string(&profile["planType"]),60)})
    } else {
        Value::Null
    };
    Ok(
        json!({"account":public,"rateLimits":quota(&limits["rateLimits"]),
        "summary":counters(&totals["summary"],&["lifetimeTokens","peakDailyTokens","currentStreakDays",
                    "longestStreakDays","longestRunningTurnSec"])}),
    )
}

fn search(s: &Server, cwd: &str, args: &Value) -> Result<Value> {
    let query = string(&args["query"]).trim();
    let cursor = string(&args["cursor"]);
    if args.get("query").is_some_and(|v| !v.is_string())
        || args.get("archived").is_some_and(|v| !v.is_boolean())
        || query.chars().count() > 200
    {
        return Err("invalid");
    }
    let is_archived = args["archived"] == true;
    let mut options = json!({"limit":25,"sortKey":"updated_at","archived":is_archived});
    if !cursor.is_empty() {
        options["cursor"] = json!(cursor);
    }
    let method = if query.is_empty() {
        options["cwd"] = json!(cwd);
        "thread/list"
    } else {
        // Full-text search has no native cwd argument. Filter before exposing
        // either a snippet or a thread ID to the browser.
        options["searchTerm"] = json!(query);
        "thread/search"
    };
    let result = s.request(method, options, 8000)?;
    let rows: Vec<_> = list(&result["data"])
        .iter()
        .filter_map(|row| {
            let thread = if query.is_empty() {
                row
            } else {
                &row["thread"]
            };
            if !belongs(thread, cwd) {
                return None;
            }
            let mut item = summary(thread);
            if let Some(snippet) = row["snippet"].as_str() {
                item["snippet"] = json!(text(snippet, 200));
            }
            Some(item)
        })
        .collect();
    Ok(json!({"threads":rows,"cursor":string(&result["nextCursor"])}))
}

fn fork(s: &Server, cwd: &str, id: &str, turn: Option<&str>) -> Result<Value> {
    let mut params = json!({"threadId":id,"cwd":cwd,"approvalPolicy":"never","permissions":"istore-read","excludeTurns":true});
    if let Some(turn) = turn {
        params["lastTurnId"] = json!(turn);
    }
    let res = s.request("thread/fork", params, 18000)?;
    let new = &res["thread"];
    if !belongs(new, cwd) {
        return Err("command");
    }
    Ok(json!({"thread":new["id"],"summary":summary(new)}))
}

pub fn desktop(s: &Server, cwd: &str, command: &str, args: &Value) -> Result<Value> {
    if !args.is_object()
        || args
            .get("cursor")
            .is_some_and(|v| !v.is_string() || string(v).len() > 2048)
    {
        return Err("invalid");
    }
    let thread = string(&args["thread"]);
    match command {
        "open" => {
            let id = string(&args["id"]);
            let row = check_thread(s, cwd, id, false)?;
            Ok(json!({"thread":id,"summary":row}))
        }
        "search" => search(s, cwd, args),
        "history" => {
            check_thread(s, cwd, thread, false)?;
            turn_page(s, thread, string(&args["cursor"]))
        }
        "usage" => usage(s),
        "fork" | "revert" => {
            let turn = string(&args["turn"]);
            if turn.is_empty()
                || turn.len() > 128
                || !turn
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-'))
            {
                return Err("invalid");
            }
            check_thread(s, cwd, thread, false)?;
            if command == "fork" {
                return fork(s, cwd, thread, Some(turn));
            }
            s.request(
                "thread/resume",
                json!({"threadId":thread,"cwd":cwd,"approvalPolicy":"never",
                "permissions":"istore-read","excludeTurns":true}),
                8000,
            )?;
            s.request(
                "thread/revert",
                json!({"threadId":thread,"beforeTurnId":turn}),
                12000,
            )?;
            Ok(json!({}))
        }
        _ => Err("invalid"),
    }
}

pub fn thread_action(s: &Server, cwd: &str, command: &str, id: &str, value: &str) -> Result<Value> {
    let metadata = read_metadata(s, cwd, id, 3000)?;
    let is_archived = archived(&metadata);
    if command != "delete" && is_archived != (command == "unarchive") {
        return Err("invalid");
    }
    let params = json!({"threadId":id});
    match command {
        "archive" => {
            s.request("thread/archive", params, 18000)?;
        }
        "delete" => {
            s.request("thread/delete", params, 18000).map_err(|e| {
                if e == "command" {
                    "delete"
                } else {
                    e
                }
            })?;
        }
        "unarchive" => {
            let reply = s.request("thread/unarchive", params, 18000)?;
            if !reply["thread"]["forkedFromId"].is_null() {
                return Ok(json!({"restoredFork":id}));
            }
        }
        "rename" if !value.trim().is_empty() && value.trim().len() <= 160 => {
            s.request(
                "thread/name/set",
                json!({"threadId":id,"name":value.trim()}),
                8000,
            )?;
        }
        "fork" => return fork(s, cwd, id, None),
        _ => return Err("invalid"),
    }
    Ok(json!({}))
}

fn reference_key(kind: &str, value: &str) -> String {
    let hash = Sha256::new()
        .chain_update(kind.as_bytes())
        .chain_update([0])
        .chain_update(value.as_bytes())
        .finalize();
    hash[..16].iter().map(|b| format!("{b:02x}")).collect()
}

fn word(c: char) -> bool {
    c.is_alphanumeric() || matches!(c, '_' | '-')
}

fn slug(name: &str) -> String {
    let mut output = String::new();
    let mut separator = false;
    for c in name.to_lowercase().chars() {
        if word(c) {
            if separator && !output.is_empty() {
                output.push('-');
            }
            output.push(c);
            separator = false;
        } else {
            separator = true;
        }
    }
    output.trim_matches('-').to_owned()
}

fn mentions(prompt: &str) -> Vec<&str> {
    let mut names = Vec::new();
    for (index, _) in prompt.match_indices('$') {
        if prompt[..index]
            .chars()
            .next_back()
            .is_some_and(|c| word(c) || c == '$')
        {
            continue;
        }
        let rest = &prompt[index + 1..];
        let mut end = rest.find(|c| !word(c)).unwrap_or(rest.len());
        if end == 0 {
            continue;
        }
        if let Some(right) = rest[end..].strip_prefix(':') {
            let size = right.find(|c| !word(c)).unwrap_or(right.len());
            if size > 0 {
                end += 1 + size;
            }
        }
        let name = &rest[..end];
        if !names.contains(&name) {
            names.push(name);
        }
        if names.len() == 64 {
            break;
        }
    }
    names
}

struct Plugin {
    id: String,
    name: String,
    market: String,
    path: Option<String>,
    installed: bool,
    installable: bool,
}
fn can_toggle(id: &str) -> bool {
    !id.is_empty()
        && id
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"@_-".contains(&c))
}

pub struct Catalog {
    version: String,
    skills: Option<Vec<Value>>,
    apps: Option<Vec<Value>>,
    plugins: HashMap<String, Plugin>,
    installed: Option<Value>,
}

impl Default for Catalog {
    fn default() -> Self {
        Self {
            version: crate::runtime::uuid(),
            skills: None,
            apps: None,
            plugins: HashMap::new(),
            installed: None,
        }
    }
}

impl Catalog {
    pub fn version(&self) -> String {
        self.version.clone()
    }

    fn installed(&mut self, s: &Server, cwd: &str, timeout: u64) -> Result<&Value> {
        if self.installed.is_none() {
            let reply = s.request("plugin/installed", json!({"cwds":[cwd]}), timeout)?;
            self.installed = Some(reply);
        }
        self.installed.as_ref().ok_or("catalog")
    }

    fn skills(&mut self, s: &Server, cwd: &str) -> Result<Value> {
        // Let the native plugin inventory settle before the first skills/list.
        let _ = self.installed(s, cwd, 2700);
        let response = s.request(
            "skills/list",
            json!({"cwds":[cwd],"forceReload":true}),
            2400,
        )?;
        let scope = list(&response["data"])
            .iter()
            .find(|v| v["cwd"] == cwd)
            .ok_or("catalog")?;
        let mut refs = Vec::new();
        let mut entries = Vec::new();
        for skill in list(&scope["skills"]) {
            let name = string(&skill["name"]);
            let path = string(&skill["path"]);
            if skill["enabled"] != true || name.is_empty() || path.is_empty() {
                continue;
            }
            let key = reference_key("skill", path);
            refs.push(json!({"key":key,"name":name,"type":"skill","path":path}));
            entries.push(json!({"key":key,"name":text(name,110),
                "description":text(first(&skill["shortDescription"],&skill["description"]),150),
                "plugin":text(string(&skill["pluginId"]),100)}));
        }
        self.skills = Some(refs);
        // Keep the tail of large inventories reachable by shortening descriptions first.
        let count = entries.len();
        for cap in [60, 0] {
            if length(&json!(entries)) <= 44000 {
                break;
            }
            for item in &mut entries {
                item["description"] = json!(text(string(&item["description"]), cap));
            }
        }
        let shown = bounded(entries, 44000);
        Ok(
            json!({"skills":shown,"skillErrors":!list(&scope["errors"]).is_empty()||shown.len()<count}),
        )
    }

    fn apps(&mut self, s: &Server) -> Result<Value> {
        let reply = s.request("app/installed", json!({}), 4400)?;
        let mut entries = Vec::new();
        let mut refs = Vec::new();
        for app in list(&reply["apps"]) {
            let id = string(&app["id"]);
            if app["enabled"] != true || app["callable"] != true || id.is_empty() {
                continue;
            }
            let name = first(&app["runtimeName"], &app["id"]);
            let key = reference_key("app", id);
            refs.push(json!({"key":key,"type":"mention","name":name,"path":format!("app://{id}")}));
            entries.push(json!({"key":key,"name":text(name,90),"slug":slug(name)}));
        }
        self.apps = Some(refs);
        let count = entries.len();
        let shown = bounded(entries, 10000);
        Ok(json!({"apps":shown,"appErrors":shown.len()<count}))
    }

    fn plugins(&mut self, s: &Server, cwd: &str) -> Result<Value> {
        let (local, installed) = pair(
            || {
                s.request(
                    "plugin/list",
                    json!({"cwds":[cwd],"marketplaceKinds":["local"]}),
                    4750,
                )
            },
            || self.installed(s, cwd, 4400),
        )?;
        if local.is_err() && installed.is_err() {
            return Err("catalog");
        }
        let mut errors = local.is_err() || installed.is_err();
        let mut index: HashMap<String, Plugin> = HashMap::new();
        let mut items = HashMap::new();
        for response in [local.as_ref().ok(), installed.ok()].into_iter().flatten() {
            errors |= !list(&response["marketplaceLoadErrors"]).is_empty();
            for market in list(&response["marketplaces"]) {
                let name = string(&market["name"]);
                let path = market["path"].as_str().filter(|s| !s.is_empty());
                for item in list(&market["plugins"]) {
                    let id = string(&item["id"]);
                    if id.is_empty() || name.is_empty() {
                        continue;
                    }
                    let key = reference_key("plugin", &format!("{name}\0{id}"));
                    if index.get(&key).is_some_and(|p| p.path.is_some()) {
                        continue;
                    }
                    let installed = item["installed"] == true;
                    let installable = matches!(
                        string(&item["installPolicy"]),
                        "AVAILABLE" | "INSTALLED_BY_DEFAULT"
                    );
                    index.insert(
                        key.clone(),
                        Plugin {
                            id: id.into(),
                            name: string(&item["name"]).into(),
                            market: name.into(),
                            path: path.map(str::to_owned),
                            installed,
                            installable,
                        },
                    );
                    items.insert(key.clone(),json!({"key":key,"market":text(first(&market["interface"]["displayName"],&market["name"]),90),
                        "name":text(first(&item["interface"]["displayName"],&item["name"]),90),"installed":installed,
                        "enabled":item["enabled"]==true,"canInstall":installable,"canToggle":can_toggle(id)}));
                }
            }
        }
        self.plugins = index;
        let mut plugins: Vec<_> = items.into_values().collect();
        plugins.sort_by(|a, b| {
            (
                a["installed"] != true,
                string(&a["name"]),
                string(&a["key"]),
            )
                .cmp(&(
                    b["installed"] != true,
                    string(&b["name"]),
                    string(&b["key"]),
                ))
        });
        let count = plugins.len();
        let shown = bounded(plugins, 18000);
        Ok(json!({"plugins":shown,"pluginErrors":errors||shown.len()<count}))
    }

    pub fn read(&mut self, s: &Server, cwd: &str, kind: &str) -> Result<Value> {
        let mut display = match kind {
            "" | "skills" => self.skills(s, cwd),
            "apps" => self.apps(s),
            "plugins" => self.plugins(s, cwd),
            "mention" => {
                let mut apps = Self::default();
                let (applications, skills) = pair(|| apps.apps(s), || self.skills(s, cwd))?;
                let mut result = json!({"skills":[],"apps":[],"appErrors":true,"skillErrors":true});
                if let Ok(view) = skills {
                    result["skills"] = view["skills"].clone();
                    result["skillErrors"] = view["skillErrors"].clone();
                }
                if let Ok(view) = applications {
                    self.apps = apps.apps;
                    result["apps"] = view["apps"].clone();
                    result["appErrors"] = view["appErrors"].clone();
                }
                Ok(result)
            }
            "archived" => {
                let result = search(s, cwd, &json!({"archived":true})).map_err(|_| "catalog")?;
                return Ok(json!({"archived":result["threads"]}));
            }
            "mcp" => {
                let result = s
                    .request(
                        "mcpServerStatus/list",
                        json!({"detail":"toolsAndAuthOnly","limit":40}),
                        4500,
                    )
                    .map_err(|_| "catalog")?;
                let view = list(&result["data"]).iter().map(|item| {
                    json!({
                        "name":text(string(&item["name"]),100),"auth":item["authStatus"].as_str(),
                        "tools":item["tools"].as_object().map_or(0,|obj|obj.len())
                    })
                });
                return Ok(json!({"mcp":bounded(view,6000)}));
            }
            _ => return Err("invalid"),
        }
        .map_err(|_| "catalog")?;
        display["version"] = json!(self.version);
        Ok(display)
    }

    pub fn action(&mut self, s: &Server, cwd: &str, command: &str, key: &str) -> Result<Value> {
        let result = self.plugin_action(s, cwd, command, key);
        *self = Self::default();
        result
    }

    fn plugin_action(&self, s: &Server, cwd: &str, command: &str, key: &str) -> Result<Value> {
        if command == "add_marketplace" {
            s.request("marketplace/add", json!({"source":cwd}), 22000)
                .map_err(|_| "marketplace")?;
            return Ok(json!({}));
        }
        let plugin = self.plugins.get(key).ok_or("catalog")?;
        let (method, params) = match command {
            "install" if !plugin.installed && plugin.installable => (
                "plugin/install",
                json!({
                    "marketplacePath":plugin.path, "remoteMarketplaceName":plugin.path.is_none().then_some(&plugin.market),
                    "pluginName":plugin.name
                }),
            ),
            "remove" if plugin.installed => ("plugin/uninstall", json!({"pluginId":plugin.id})),
            "enable" | "disable" if plugin.installed && can_toggle(&plugin.id) => (
                "config/value/write",
                json!({
                    "keyPath":format!("plugins.{}.enabled",plugin.id),"value":command=="enable","mergeStrategy":"upsert"
                }),
            ),
            _ => return Err("invalid"),
        };
        let result = s.request(method, params, 23000).map_err(|_| "plugin")?;
        if command == "install" {
            Ok(json!({"appsNeedingAuth":list(&result["appsNeedingAuth"]).len()}))
        } else {
            Ok(json!({}))
        }
    }

    pub fn references(
        &mut self,
        s: &Server,
        cwd: &str,
        prompt: &str,
        json_keys: &str,
    ) -> Result<Vec<Value>> {
        let keys: Vec<String> = serde_json::from_str(json_keys).map_err(|_| "invalid")?;
        if keys.len() > 12
            || keys
                .iter()
                .any(|key| key.len() != 32 || !key.bytes().all(|c| c.is_ascii_hexdigit()))
        {
            return Err("invalid");
        }
        let mut explicit = HashMap::new();
        for key in keys {
            let reference = self
                .skills
                .iter()
                .chain(self.apps.iter())
                .flatten()
                .find(|item| item["key"] == key)
                .ok_or("catalog")?;
            let name = string(&reference["name"]);
            let slug = if reference["type"] == "skill" {
                name.to_owned()
            } else {
                slug(name)
            };
            explicit.insert(slug, reference.clone());
        }
        let names = mentions(prompt);
        if names.iter().any(|name| !explicit.contains_key(*name)) && self.skills.is_none() {
            let _ = self.skills(s, cwd);
        }
        let skills = self.skills.as_deref().unwrap_or_default();
        if self.apps.is_none()
            && names.iter().any(|name| {
                !explicit.contains_key(*name) && !skills.iter().any(|item| item["name"] == *name)
            })
        {
            let _ = self.apps(s);
        }
        let skills = self.skills.as_deref().unwrap_or_default();
        let apps = self.apps.as_deref().unwrap_or_default();
        let mut result = Vec::new();
        for name in names {
            let matched = explicit
                .get(name)
                .or_else(|| skills.iter().find(|entry| entry["name"] == name))
                .or_else(|| {
                    apps.iter()
                        .find(|entry| slug(string(&entry["name"])) == name)
                });
            if let Some(entry) = matched {
                result
                    .push(json!({"type":entry["type"],"name":entry["name"],"path":entry["path"]}));
            }
        }
        Ok(result)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command;
    use std::sync::mpsc::Receiver;

    const ID: &str = "01988888-1111-7666-babc-000000000000";
    const FORK: &str = "01988888-1111-7666-babc-000000000001";
    const CWD: &str = "/workspace";

    fn row(id: &str) -> Value {
        json!({"id":id,"name":"Example","cwd":CWD,"path":"/home/codex/sessions/test","updatedAt":50,
            "preview":"private body","extra":"private metadata"})
    }

    // A synthetic stdio child checks each native method and a precondition in
    // the request body. No external CLI, model, account or network is involved.
    fn fixture(sequence: Vec<(&str, &str, Value)>) -> (Server, Receiver<Value>) {
        let mut script = String::new();
        for (i, (method, pattern, result)) in sequence.into_iter().enumerate() {
            let reply = json!({"id":i+1,"result":result})
                .to_string()
                .replace('\'', "'\"'\"'");
            script.push_str(&format!(
                r#"
                read -r msg
                case "$msg" in *'"method":"{method}"'*) ;; *) exit 1;; esac
                case "$msg" in *'{pattern}'*) ;; *) exit 1;; esac
                printf '%s\n' '{reply}'
            "#
            ));
        }
        script.push_str("read -r end\n");
        let mut cmd = Command::new("/bin/sh");
        cmd.args(["-ec", &script]);
        Server::spawn(cmd).unwrap()
    }

    #[test]
    fn request_answers_preserve_labels_and_hide_internal_fields() {
        let original = "选择".repeat(90);
        let q=questions(&json!([
            {"id":"secret-id","header":"Which?","question":"Pick one","options":[{"label":original}]},
            {"id":"notes","question":"Details","isSecret":true}
        ])).unwrap();
        let public = public_questions(&q);
        assert!(!public.to_string().contains("secret-id"));
        assert!(public[0]["options"][0].get("value").is_none());
        assert_eq!(
            string(&public[0]["options"][0]["label"]).chars().count(),
            75
        );
        assert_eq!(
            answers(&q, r#"[{"option":0},{"text":" unchanged "}]"#).unwrap(),
            json!({"answers":{"secret-id":{"answers":[original]},"notes":{"answers":[" unchanged "]}}})
        );
        assert_eq!(
            answers(&q, r#"[{"option":1},{"text":"no"}]"#),
            Err("answer_invalid")
        );
        assert_eq!(
            answers(&q, r#"[{"text":"no"},{"text":"no"}]"#),
            Err("answer_invalid")
        );
        assert!(questions(&json!([{"id":"x","question":"q"},{"id":"x","question":"q2"}])).is_err());
    }

    #[test]
    fn public_transcript_omits_tool_results_reasoning_contents_and_image_paths() {
        let row = project_turn(
            &json!({"id":"turn","status":"completed","items":[
                {"type":"userMessage","content":[{"type":"text","text":"Question"},{"type":"localImage","path":"/private/image"}]},
                {"type":"reasoning","id":"r","summary":["Public summary"],"content":["private chain"]},
                {"type":"mcpToolCall","id":"m","server":"docs","tool":"read","result":"private data"},
                {"type":"agentMessage","text":"Answer"}
            ]}),
            10000,
        );
        assert_eq!(
            row["items"],
            json!([{"role":"user","text":"Question","images":1},{"role":"agent","text":"Answer"}])
        );
        assert_eq!(row["trace"][0]["title"], "Public summary");
        assert_eq!(row["trace"][1]["title"], "docs · read");
        assert!(!row.to_string().contains("private"));
        let tokens = token_usage(
            &json!({"total":{"totalTokens":99,"raw":"private"},"last":{"inputTokens":50},"modelContextWindow":2048}),
        );
        assert_eq!(tokens["last"]["inputTokens"], 50);
        assert_eq!(tokens["total"]["totalTokens"], 99);
        assert!(!tokens.to_string().contains("private"));
    }

    #[test]
    fn history_paging_keeps_order_and_a_bounded_page() {
        let data: Vec<_> = (1..=8)
            .rev()
            .map(|i| {
                json!({"id":format!("turn-{i}"),"status":"completed",
            "items":[{"type":"userMessage","content":[{"type":"text","text":"问题"}]},
                     {"type":"agentMessage","text":"回复\n\"".repeat(1120)}]})
            })
            .collect();
        let (s, _rx) = fixture(vec![(
            "thread/turns/list",
            r#""cursor":"older""#,
            json!({"data":data,"nextCursor":"next"}),
        )]);
        let page = turn_page(&s, ID, "older").unwrap();
        assert_eq!(page["cursor"], "next");
        assert_eq!(page["turns"][0]["id"], "turn-1");
        assert_eq!(page["turns"][7]["id"], "turn-8");
        assert!(length(&page) < 56000);
        for turn in list(&page["turns"]) {
            assert_eq!(turn["items"][0]["text"], "问题");
            assert_eq!(turn["items"][1]["role"], "agent");
        }
    }

    #[test]
    fn archived_and_fulltext_results_never_expose_other_directories() {
        let mut other = row(FORK);
        other["cwd"] = json!("/mnt/other");
        let (s, _rx) = fixture(vec![
            (
                "thread/search",
                r#""searchTerm":"中文""#,
                json!({"data":[
                {"thread":row(ID),"snippet":"中文"},
                {"thread":other,"snippet":"private excerpt"}
            ],"nextCursor":"next"}),
            ),
            (
                "thread/list",
                r#""archived":true"#,
                json!({"data":[other,row(ID)]}),
            ),
            (
                "thread/read",
                r#""includeTurns":false"#,
                json!({"thread":other}),
            ),
        ]);
        let page = desktop(&s, CWD, "search", &json!({"query":" 中文 "})).unwrap();
        assert_eq!(
            page,
            json!({"threads":[{"id":ID,"title":"Example","updatedAt":50,"snippet":"中文"}],"cursor":"next"})
        );
        let mut catalog = Catalog::default();
        assert_eq!(
            catalog.read(&s, CWD, "archived").unwrap()["archived"],
            json!([summary(&row(ID))])
        );
        assert_eq!(thread_action(&s, CWD, "delete", FORK, ""), Err("invalid"));
    }

    #[test]
    fn forks_are_recovered_and_revert_targets_history_only() {
        let (s, _rx) = fixture(vec![
            (
                "thread/list",
                r#""cwd":"/workspace""#,
                json!({"data":[row(ID)]}),
            ),
            ("thread/read", FORK, json!({"thread":row(FORK)})),
            ("thread/read", ID, json!({"thread":row(ID)})),
            (
                "thread/fork",
                r#""lastTurnId":"turn-3""#,
                json!({"thread":row(FORK)}),
            ),
            ("thread/read", ID, json!({"thread":row(ID)})),
            ("thread/resume", r#""permissions":"istore-read""#, json!({})),
            ("thread/revert", r#""beforeTurnId":"turn-4""#, json!({})),
        ]);
        let recent = list_threads(&s, CWD, &[FORK.to_owned()]).unwrap();
        assert_eq!(list(&recent).len(), 2);
        let fork = desktop(&s, CWD, "fork", &json!({"thread":ID,"turn":"turn-3"})).unwrap();
        assert_eq!(fork["thread"], FORK);
        assert_eq!(
            desktop(&s, CWD, "revert", &json!({"thread":ID,"turn":"turn-4"})),
            Ok(json!({}))
        );
    }

    #[test]
    fn catalog_resolves_only_known_references_and_respects_explicit_duplicate_selection() {
        let (s, _rx) = fixture(vec![
            ("plugin/installed", CWD, json!({"marketplaces":[]})),
            (
                "skills/list",
                CWD,
                json!({"data":[{"cwd":CWD,"skills":[
                    {"enabled":true,"name":"test:技能","path":"/project/skill"},
                    {"enabled":true,"name":"test:技能","path":"/home/plugin"},
                    {"enabled":false,"name":"hidden","path":"/hidden"}
                ]}]}),
            ),
            (
                "app/installed",
                "",
                json!({"apps":[{"enabled":true,"callable":true,"id":"test_app","runtimeName":"Demo App"}]}),
            ),
        ]);
        let mut catalog = Catalog::default();
        let skills = catalog.read(&s, CWD, "skills").unwrap();
        assert_eq!(list(&skills["skills"]).len(), 2);
        let refkey = &skills["skills"][1]["key"];
        assert!(!skills.to_string().contains("/home/"));
        let refs = catalog
            .references(
                &s,
                CWD,
                "$test:技能 then $demo-app, $test:技能",
                &json!([refkey]).to_string(),
            )
            .unwrap();
        assert_eq!(
            refs,
            vec![
                json!({"type":"skill","name":"test:技能","path":"/home/plugin"}),
                json!({"type":"mention","name":"Demo App","path":"app://test_app"})
            ]
        );
        assert_eq!(
            catalog.references(&s, CWD, "hello", &json!(["a".repeat(32)]).to_string()),
            Err("catalog")
        );
        assert_eq!(
            mentions("cost$ignored, $$skip, $one:two. $三_4"),
            vec!["one:two", "三_4"]
        );
    }

    #[test]
    fn plugin_keys_are_bound_to_native_records_and_config_names_are_constrained() {
        let mut catalog = Catalog::default();
        let key = reference_key("plugin", "market\0sample@market");
        catalog.plugins.insert(
            key.clone(),
            Plugin {
                id: "sample@market".to_owned(),
                name: "sample".to_owned(),
                market: "market".to_owned(),
                path: None,
                installed: true,
                installable: true,
            },
        );
        let (s, _rx) = fixture(vec![(
            "config/value/write",
            "plugins.sample@market.enabled",
            json!({}),
        )]);
        assert!(catalog.action(&s, CWD, "disable", &key).is_ok());
        assert_eq!(catalog.action(&s, CWD, "remove", &key), Err("catalog"));
        assert!(!can_toggle("foo.bar"));
        assert!(!can_toggle("foo[0]"));
        assert_eq!(
            quota(&json!({"accountId":"private","primary":{"usedPercent":20,"id":"private"}}))
                ["primary"]["usedPercent"],
            20
        );
    }
}
