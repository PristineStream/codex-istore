//! A thread can own one active turn. Limits are reserved before any RPC so
//! two concurrent sends can't both start a turn or edit the same checkout.
use crate::{
    history,
    images::Files,
    protocol::Result,
    runtime::{id, now, string, uuid},
};
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};

pub const MAX: usize = 4;
struct Question {
    key: Value,
    token: String,
    questions: Value,
}
pub struct Task {
    pub key: String,
    pub thread: String,
    pub turn: String,
    pub state: String,
    session: String,
    submission: String,
    started: i64,
    kind: String,
    write: bool,
    pub error: String,
    activity: String,
    pub files: Files,
    items: Vec<Value>,
    trace: Vec<Value>,
    questions: VecDeque<Question>,
    pub usage: Value,
    pub steering: bool,
    pub stopping_at: i64,
}
#[derive(Default)]
pub struct Tasks {
    pub entries: VecDeque<Task>,
    receipts: HashMap<(String, String), (i64, String, String)>,
    pub changing: bool,
    pub writer: bool,
}
impl Tasks {
    pub fn active(&self) -> bool {
        self.entries.iter().any(Task::active)
    }
    pub fn writing(&self) -> bool {
        self.writer || self.entries.iter().any(|t| t.active() && t.write)
    }
    pub fn position(&self, key: &str) -> Result<usize> {
        self.entries.iter().position(|t| t.key == key).ok_or("stop")
    }
    pub fn get(&mut self, key: &str) -> Result<&mut Task> {
        let i = self.position(key)?;
        Ok(&mut self.entries[i])
    }
    pub fn received(&mut self, p: &Value) -> Option<Value> {
        self.receipts.retain(|_, (until, _, _)| *until > now());
        self.receipts
            .get(&(string(p, "session").into(), string(p, "submission").into()))
            .map(|(_, key, thread)| json!({"task":key,"thread":thread}))
    }
    pub fn forget_receipt(&mut self, key: &str) {
        self.receipts.retain(|_, (_, task, _)| task != key);
    }
    pub fn available(&self, thread: &str, write: bool) -> Result<()> {
        if self.changing
            || self
                .entries
                .iter()
                .any(|t| t.active() && !thread.is_empty() && t.thread == thread)
        {
            return Err("busy");
        }
        if self.entries.iter().filter(|t| t.active()).count() >= MAX {
            return Err("task_limit");
        }
        if write && self.writing() {
            return Err("writer_busy");
        }
        Ok(())
    }
    pub fn reserve(
        &mut self,
        p: &Value,
        kind: &str,
        write: bool,
        files: Files,
        count: usize,
    ) -> Result<String> {
        let thread = string(p, "thread");
        self.available(thread, write)?;
        let session = string(p, "session");
        let submission = string(p, "submission");
        if !thread.is_empty() {
            self.entries.retain(|t| t.thread != thread)
        }
        while self.entries.len() >= 16 {
            if let Some(i) = self.entries.iter().rposition(|t| !t.active()) {
                self.entries.remove(i);
            } else {
                return Err("busy");
            }
        }
        let key = uuid();
        if !submission.is_empty() {
            if self.receipts.len() >= 128 {
                if let Some(k) = self
                    .receipts
                    .iter()
                    .min_by_key(|(_, v)| v.0)
                    .map(|(k, _)| k.clone())
                {
                    self.receipts.remove(&k);
                }
            }
            self.receipts.insert(
                (session.into(), submission.into()),
                (now() + 600000, key.clone(), thread.into()),
            );
        }
        self.entries.push_front(Task {
            key: key.clone(),
            thread: thread.into(),
            turn: String::new(),
            state: "running".into(),
            session: session.into(),
            submission: submission.into(),
            started: now() / 1000,
            kind: kind.into(),
            write,
            error: String::new(),
            activity: if kind.is_empty() { "thinking" } else { kind }.into(),
            files,
            items: vec![
                json!({"role":"user","text":history::text(string(p,"text"),8000),"images":count}),
            ],
            trace: vec![],
            questions: VecDeque::new(),
            usage: Value::Null,
            steering: false,
            stopping_at: 0,
        });
        Ok(key)
    }
    pub fn bind(&mut self, key: &str, thread: &str) -> Result<()> {
        if thread.is_empty()
            || self
                .entries
                .iter()
                .any(|t| t.key != key && t.active() && t.thread == thread)
        {
            return Err("turn");
        }
        self.get(key)?.thread = thread.into();
        for (_, k, id) in self.receipts.values_mut() {
            if k == key {
                *id = thread.into()
            }
        }
        Ok(())
    }
    pub fn event(&mut self, frame: &Value) -> Result<bool> {
        let p = &frame["params"];
        let method = string(frame, "method");
        let thread = string(p, "threadId");
        let Some(task) = self
            .entries
            .iter_mut()
            .find(|t| t.active() && !thread.is_empty() && t.thread == thread)
        else {
            return Err("invalid");
        };
        if method == "serverRequest/resolved" {
            task.questions.retain(|q| q.key != p["requestId"]);
            return Ok(false);
        }
        let turn = p["turnId"]
            .as_str()
            .unwrap_or_else(|| string(&p["turn"], "id"));
        if turn.is_empty() || (!task.turn.is_empty() && task.turn != turn) {
            return Err("invalid");
        }
        match method {
            "item/tool/requestUserInput" => {
                if task.state != "running" || task.turn != turn || task.questions.len() >= 4 {
                    return Err("answer_expired");
                }
                let questions = history::questions(&p["questions"])?;
                task.questions.push_back(Question {
                    key: frame["id"].clone(),
                    token: id(),
                    questions,
                });
            }
            "thread/tokenUsage/updated" => task.usage = history::token_usage(&p["tokenUsage"]),
            "turn/started" => task.turn = turn.into(),
            "item/agentMessage/delta" => {
                task.agent(&p["itemId"], string(p, "delta"), true);
                task.activity = "responding".into();
            }
            "item/reasoning/summaryTextDelta" => {
                let prev = task
                    .trace
                    .iter()
                    .find(|t| t["id"] == p["itemId"])
                    .map(|v| string(v, "title"))
                    .unwrap_or("");
                let text = history::text(&format!("{}{}", prev, string(p, "delta")), 2500);
                task.record(&json!({"type":"reasoning","summary":[text],"id":p["itemId"]}));
            }
            "item/started" | "item/completed" => {
                let item = &p["item"];
                let done = method == "item/completed";
                if done || item["type"] != "contextCompaction" {
                    task.record(item)
                }
                match (string(item, "type"), done) {
                    ("commandExecution", false) => task.activity = "command".into(),
                    ("fileChange", false) => task.activity = "editing".into(),
                    ("agentMessage", true) => task.agent(&item["id"], string(item, "text"), false),
                    ("exitedReviewMode", true) if item["review"].is_string() => {
                        task.agent(&item["id"], string(item, "review"), false)
                    }
                    _ => {}
                }
            }
            "turn/completed" => {
                task.turn = turn.into();
                let state = match string(&p["turn"], "status") {
                    "completed" => "completed",
                    "interrupted" => "interrupted",
                    _ => "failed",
                };
                task.finish(state, if state == "failed" { "turn" } else { "" });
                return Ok(true);
            }
            _ => {}
        }
        Ok(false)
    }
}
impl Task {
    pub fn active(&self) -> bool {
        matches!(self.state.as_str(), "running" | "stopping")
    }
    pub fn waiting(&self) -> bool {
        !self.questions.is_empty()
    }
    pub fn steerable(&self) -> bool {
        !self.steering
            && self.state == "running"
            && !self.turn.is_empty()
            && self.kind.is_empty()
            && !self.waiting()
    }
    pub fn answer(&self, p: &Value) -> Result<Value> {
        let q = self
            .questions
            .front()
            .filter(|q| self.state == "running" && q.token == p["token"])
            .ok_or("answer_expired")?;
        Ok(json!({"id":q.key,"result":history::answers(&q.questions,string(p,"answers"))?}))
    }
    pub fn answered(&mut self) {
        self.questions.pop_front();
    }
    pub fn finish(&mut self, state: &str, error: &str) {
        self.state = state.into();
        self.error = error.into();
        self.activity.clear();
        self.questions.clear();
        self.files = Files::default();
    }
    pub fn push(&mut self, item: Value) {
        self.items.push(item);
        if self.items.len() > 12 {
            self.items.remove(1);
        }
    }
    fn agent(&mut self, key: &Value, part: &str, append: bool) {
        if !self.items.iter().any(|i| i["id"] == *key) {
            self.push(json!({"role":"agent","text":"","id":key}))
        }
        if let Some(item) = self
            .items
            .iter_mut()
            .find(|v| v["id"] == *key && v["role"] == "agent")
        {
            let current = if append { string(item, "text") } else { "" };
            item["text"] = json!(history::text(&format!("{current}{part}"), 10000));
        }
    }
    fn record(&mut self, item: &Value) {
        let Some(data) = history::activity(item) else {
            return;
        };
        if let Some(entry) = self.trace.iter_mut().find(|v| v["id"] == data["id"]) {
            *entry = data
        } else {
            self.trace.push(data);
            if self.trace.len() > 20 {
                self.trace.remove(0);
            }
        }
    }
    pub fn summary(&self) -> Value {
        json!({"id":self.thread,"title":history::text(string(&self.items[0],"text"),100),"updatedAt":self.started})
    }
    pub fn view(&self, session: &str, detail: bool) -> Value {
        let mut r = json!({"task":self.key,"thread":self.thread,"id":self.turn,"state":self.state,
            "activity":self.activity,"waitingForInput":self.waiting(),"steerable":self.steerable(),"error":self.error,
            "startedAt":self.started,"mode":if self.write{"write"}else{"read"}});
        if self.session == session && !self.submission.is_empty() {
            r["submission"] = json!(self.submission)
        }
        if detail {
            if let Some(q) = self.questions.front() {
                r["inputRequest"] =
                    json!({"token":q.token,"questions":history::public_questions(&q.questions)})
            }
            r["items"] = tail(&self.items, 56000);
            r["trace"] = tail(&self.trace, 14000);
        }
        r
    }
}
pub fn tail(entries: &[Value], budget: usize) -> Value {
    let mut size = 0;
    let mut out: Vec<_> = entries
        .iter()
        .rev()
        .take_while(|entry| {
            size += entry.to_string().len() + 1;
            size <= budget
        })
        .collect();
    out.reverse();
    json!(out)
}
#[cfg(test)]
mod tests {
    use super::*;
    fn start(tasks: &mut Tasks, thread: &str, edit: bool) -> Result<String> {
        tasks.reserve(
            &json!({"thread":thread,"text":"test"}),
            "",
            edit,
            Files::default(),
            0,
        )
    }
    #[test]
    fn independent_turns_and_stale_events() {
        let mut t = Tasks::default();
        let a = start(&mut t, "a", true).unwrap();
        let b = start(&mut t, "b", false).unwrap();
        for key in [&a, &b] {
            t.get(key).unwrap().turn = key.clone();
        }
        assert!(t.event(&json!({"method":"turn/completed","params":{"threadId":"a","turn":{"id":b,"status":"completed"}}})).is_err());
        for (thread, turn, delta) in [("a", &a, "first"), ("b", &b, "second")] {
            t.event(&json!({"method":"item/agentMessage/delta","params":{"threadId":thread,"turnId":turn,"itemId":"same","delta":delta}})).unwrap();
        }
        assert_eq!(t.get(&a).unwrap().items[1]["text"], "first");
        assert_eq!(t.get(&b).unwrap().items[1]["text"], "second");
        t.event(&json!({"method":"turn/completed","params":{"threadId":"b","turn":{"id":b,"status":"interrupted"}}})).unwrap();
        assert!(t.get(&a).unwrap().active());
        assert!(!t.get(&b).unwrap().active());
    }
    #[test]
    fn reserve_is_per_thread_and_at_most_one_writer() {
        let mut t = Tasks::default();
        start(&mut t, "a", true).unwrap();
        assert_eq!(start(&mut t, "b", true), Err("writer_busy"));
        assert_eq!(start(&mut t, "a", false), Err("busy"));
        for _ in 1..MAX {
            start(&mut t, "", false).unwrap();
        }
        assert_eq!(start(&mut t, "", false), Err("task_limit"));
    }
    #[test]
    fn retry_receipts_are_scoped_to_session() {
        let mut t = Tasks::default();
        let mut p = json!({"thread":"","submission":"abc","session":"one"});
        let key = t.reserve(&p, "", false, Files::default(), 0).unwrap();
        t.bind(&key, "created").unwrap();
        assert_eq!(t.received(&p).unwrap()["thread"], "created");
        p["session"] = json!("two");
        assert!(t.received(&p).is_none());
        assert!(t.get(&key).unwrap().view("two", true)["submission"].is_null());
    }
}
