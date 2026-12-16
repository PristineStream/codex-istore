//! Exercise dispatch through the real stdio reader and writer without a Codex
//! account. The child echoes client frames as test notifications. A dedicated
//! envelope lets the test feed synthetic App Server frames down the same pipe.
use super::*;
use std::{process::Command, sync::mpsc::Receiver, time::Duration};

const SESSION: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const OTHER: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const A: &str = "01988888-1111-7666-babc-000000000001";
const B: &str = "01988888-1111-7666-babc-000000000002";

struct Peer(Receiver<Value>);

fn fixture() -> (Instance, Peer) {
    let mut command = Command::new("/bin/sh");
    command.env_clear().args([
        "-ec",
        r#"
        while IFS= read -r line; do
            case "$line" in
                '{"emit":'*) frame=${line#*:}; printf '%s\n' "${frame%?}" ;;
                *) printf '{"method":"test/client","params":%s}\n' "$line" ;;
            esac
        done
    "#,
    ]);
    let (server, events) = Server::spawn(command).unwrap();
    let project = Project {
        project: "/fixture".into(),
        cwd: "/workspace".into(),
        home: "/fixture/home".into(),
        release: "/fixture/release".into(),
        images: "/fixture/images".into(),
        uid: 1001,
        gid: 1001,
        can_write: true,
    };
    let instance = Instance {
        project,
        server,
        auth: Mutex::new(json!({"state":"connected"})),
        fallback: false,
        gate: Default::default(),
        cache: Mutex::new(Cache {
            models: json!([]),
            model_state: "ready",
            ..Default::default()
        }),
        tasks: Default::default(),
        catalog: Default::default(),
        images: Default::default(),
        schedules: Default::default(),
    };
    (instance, Peer(events))
}

impl Peer {
    fn next(&self) -> Value {
        self.0
            .recv_timeout(Duration::from_secs(3))
            .expect("timed out waiting for test peer")
    }

    fn client(&self) -> Value {
        let mut frame = self.next();
        assert_eq!(frame["method"], "test/client", "{frame}");
        frame["params"].take()
    }

    fn request(&self, method: &str) -> Value {
        let msg = self.client();
        assert_eq!(msg["method"], method, "{msg}");
        assert!(msg["id"].is_number());
        msg
    }

    fn emit(&self, ws: &Instance, frame: Value) {
        ws.server.write(json!({"emit":frame})).unwrap();
    }

    fn reply(&self, ws: &Instance, msg: &Value, result: Value) {
        self.emit(ws, json!({"id":msg["id"],"result":result}));
    }

    // Drain through a marker, avoiding sleeps or racing the notification thread.
    fn pump(&self, ws: &Instance) {
        self.emit(ws, json!({"method":"test/marker"}));
        loop {
            let frame = self.next();
            if frame["method"] == "test/marker" {
                break;
            }
            assert_ne!(frame["method"], "test/client", "unexpected request {frame}");
            ws.event(frame)
        }
    }
}

fn send(text: &str, mode: &str) -> Value {
    json!({"expected":"/fixture","text":text,"mode":mode,"thread":"","session":SESSION})
}

fn command(name: &str, payload: Value) -> Value {
    json!({"expected":"/fixture","command":name,"session":SESSION,"mode":"read","payload":payload.to_string()})
}

fn view(ws: &Instance, receipt: &Value) -> Value {
    ws.tasks
        .lock()
        .unwrap()
        .get(string(receipt, "task"))
        .unwrap()
        .view(SESSION, true)
}

#[test]
fn concurrent_sends_keep_streams_steering_answers_and_interrupts_separate() {
    let (ws, peer) = fixture();
    let (read, write) = thread::scope(|scope| {
        let reader = scope.spawn(|| ws.dispatch("send", &send("Read", "read")));
        let writer = scope.spawn(|| ws.dispatch("send", &send("Write", "write")));
        // Neither gets a reply until both sends have reached native thread/start.
        let starts = [peer.request("thread/start"), peer.request("thread/start")];
        for req in starts.iter().rev() {
            assert_eq!(req["params"]["cwd"], "/workspace");
            assert_eq!(req["params"]["approvalPolicy"], "never");
            let thread = match string(&req["params"], "permissions") {
                "istore-read" => A,
                "istore-write" => B,
                _ => panic!("wrong permissions {req}"),
            };
            peer.reply(&ws, req, json!({"thread":{"id":thread}}));
        }
        let turns = [peer.request("turn/start"), peer.request("turn/start")];
        for req in turns.iter().rev() {
            let p = &req["params"];
            let (turn, text, profile) = match string(p, "threadId") {
                A => ("turn-a", "Read", "istore-read"),
                B => ("turn-b", "Write", "istore-write"),
                _ => panic!("unexpected native thread {req}"),
            };
            assert_eq!(p["input"][0]["text"], text);
            assert_eq!(p["permissions"], profile);
            peer.reply(&ws, req, json!({"turn":{"id":turn}}));
        }
        (
            reader.join().unwrap().unwrap(),
            writer.join().unwrap().unwrap(),
        )
    });
    assert_eq!(read["thread"], A);
    assert_eq!(write["thread"], B);
    assert_ne!(read["task"], write["task"]);
    assert_eq!(
        ws.dispatch("send", &send("Another", "write")),
        Err("writer_busy")
    );
    assert_eq!(
        ws.dispatch(
            "thread_action",
            &json!({"thread":A,"expected":"/fixture","command":"archive"})
        ),
        Err("busy")
    );
    for (thread, turn, delta) in [
        (A, "turn-a", "Hel"),
        (B, "turn-b", "Other"),
        (A, "stale", "ignored"),
        (A, "turn-a", "lo"),
    ] {
        peer.emit(&ws,json!({"method":"item/agentMessage/delta","params":{"threadId":thread,"turnId":turn,"itemId":"same","delta":delta}}));
    }
    peer.emit(&ws,json!({"method":"thread/tokenUsage/updated","params":{"threadId":A,"turnId":"turn-a","tokenUsage":{"total":{"totalTokens":30},"last":{"inputTokens":10},"modelContextWindow":1200}}}));
    peer.pump(&ws);
    ws.cache
        .lock()
        .unwrap()
        .pages
        .insert(A.into(), json!({"turns":[],"cursor":""}));
    let snapshot = ws
        .snapshot(json!({}), &json!({"thread":A,"session":SESSION}))
        .unwrap();
    assert_eq!(snapshot["tasks"].as_array().unwrap().len(), 2);
    assert_eq!(snapshot["current"]["items"][1]["text"], "Hello");
    assert_eq!(snapshot["tokenUsage"]["total"]["totalTokens"], 30);
    assert_eq!(view(&ws, &write)["items"][1]["text"], "Other");

    let steer = |id: &str| {
        command(
            "steer",
            json!({"thread":id,"task":read["task"],"text":"More detail"}),
        )
    };
    assert_eq!(ws.dispatch("desktop", &steer(B)), Err("steer"));
    thread::scope(|scope| {
        let call = scope.spawn(|| ws.dispatch("desktop", &steer(A)));
        let req = peer.request("turn/steer");
        assert_eq!(req["params"]["expectedTurnId"], "turn-a");
        assert_eq!(req["params"]["threadId"], A);
        assert_eq!(req["params"]["input"][0]["text"], "More detail");
        peer.reply(&ws, &req, json!({"turnId":"turn-a"}));
        call.join().unwrap().unwrap();
    });
    assert_eq!(view(&ws, &read)["items"][2]["text"], "More detail");
    peer.emit(&ws,json!({"method":"item/tool/requestUserInput","id":77,"params":{"threadId":A,"turnId":"turn-a",
        "questions":[{"id":"pick","question":"Which?","options":[{"label":"Left"},{"label":"Right"}]}]}}));
    peer.pump(&ws);
    let waiting = view(&ws, &read);
    assert_eq!(waiting["waitingForInput"], true);
    assert_eq!(ws.dispatch("desktop", &steer(A)), Err("steer"));
    assert_eq!(
        ws.dispatch("stop", &json!({"thread":A,"task":write["task"]})),
        Err("stop")
    );
    thread::scope(|scope| {
        let call = scope.spawn(|| ws.dispatch("stop", &write));
        let req = peer.request("turn/interrupt");
        assert_eq!(req["params"], json!({"threadId":B,"turnId":"turn-b"}));
        peer.reply(&ws, &req, json!({}));
        call.join().unwrap().unwrap();
    });
    assert_eq!(view(&ws, &write)["state"], "stopping");
    peer.emit(&ws,json!({"method":"turn/completed","params":{"threadId":B,"turn":{"id":"turn-b","status":"interrupted"}}}));
    peer.pump(&ws);
    assert_eq!(view(&ws, &write)["state"], "interrupted");
    assert_eq!(view(&ws, &read)["state"], "running");

    let mut answer = json!({"task":read["task"],"token":"expired","answers":"[{\"option\":8}]"});
    assert_eq!(ws.dispatch("answer", &answer), Err("answer_expired"));
    answer["token"] = waiting["inputRequest"]["token"].clone();
    assert_eq!(ws.dispatch("answer", &answer), Err("answer_invalid"));
    answer["answers"] = json!("[{\"option\":1}]");
    ws.dispatch("answer", &answer).unwrap();
    assert_eq!(
        peer.client(),
        json!({"id":77,"result":{"answers":{"pick":{"answers":["Right"]}}}})
    );
    assert_eq!(ws.dispatch("answer", &answer), Err("answer_expired"));
    peer.emit(&ws,json!({"method":"item/completed","params":{"threadId":A,"turnId":"turn-a","item":{"type":"agentMessage","id":"done","text":"Final"}}}));
    peer.emit(&ws,json!({"method":"turn/completed","params":{"threadId":A,"turn":{"id":"turn-a","status":"completed"}}}));
    peer.pump(&ws);
    assert_eq!(view(&ws, &read)["items"][3]["text"], "Final");
    assert_eq!(view(&ws, &read)["state"], "completed");
    assert!(!ws.tasks.lock().unwrap().active());
    assert!(!ws.cache.lock().unwrap().pages.contains_key(A));
    ws.server.close();
}

#[test]
fn submission_retries_are_session_scoped_even_before_native_thread_exists() {
    let (ws, peer) = fixture();
    let mut params = send("Test", "read");
    params["submission"] = json!("cccccccccccccccccccccccccccccccc");
    let receipt = thread::scope(|scope| {
        let call = scope.spawn(|| ws.dispatch("send", &params));
        let req = peer.request("thread/start");
        let pending = ws.dispatch("send", &params).unwrap();
        assert_eq!(pending["thread"], "");
        ws.dispatch("stop", &pending).unwrap();
        peer.reply(&ws, &req, json!({"thread":{"id":A}}));
        let original = call.join().unwrap().unwrap();
        assert_eq!(original["task"], pending["task"]);
        original
    });
    assert_eq!(receipt["thread"], A);
    assert_eq!(view(&ws, &receipt)["state"], "interrupted");
    assert_eq!(ws.dispatch("send", &params).unwrap(), receipt);
    params["session"] = json!(OTHER);
    thread::scope(|scope| {
        let call = scope.spawn(|| ws.dispatch("send", &params));
        let req = peer.request("thread/start");
        peer.reply(&ws, &req, json!({"thread":{"id":B}}));
        let req = peer.request("turn/start");
        assert_eq!(req["params"]["threadId"], B);
        peer.reply(&ws, &req, json!({"turn":{"id":"second"}}));
        let other = call.join().unwrap().unwrap();
        assert_ne!(other["task"], receipt["task"]);
        assert_eq!(ws.dispatch("send", &params).unwrap(), other);
    });
    let snapshot = |session: &str| ws.snapshot(json!({}), &json!({"session":session})).unwrap();
    assert!(snapshot(SESSION)["tasks"][0]["submission"].is_null());
    assert_eq!(
        snapshot(OTHER)["tasks"][0]["submission"],
        params["submission"]
    );
    peer.pump(&ws);
    ws.server.close();
}

#[test]
fn native_device_login_and_partial_account_usage_never_publish_identity() {
    let (ws, peer) = fixture();
    *ws.auth.lock().unwrap() = json!({"state":"signed_out"});
    assert_eq!(
        ws.dispatch("send", &send("Test", "read")),
        Err("signed_out")
    );
    thread::scope(|scope| {
        let call = scope.spawn(|| ws.dispatch("login", &json!({})));
        let req = peer.request("account/login/start");
        assert_eq!(req["params"]["type"], "chatgptDeviceCode");
        peer.reply(&ws,&req,json!({"loginId":"private-login-id","verificationUrl":"https://auth.openai.com/codex/device","userCode":"TEST-123"}));
        call.join().unwrap().unwrap();
    });
    let snapshot = || ws.snapshot(json!({}), &json!({})).unwrap();
    let pending = snapshot();
    assert_eq!(pending["auth"]["code"], "TEST-123");
    assert!(pending["auth"].get("loginId").is_none());
    for (login_id, expected) in [("unrelated", "code"), ("private-login-id", "connected")] {
        peer.emit(&ws,json!({"method":"account/login/completed","params":{"loginId":login_id,"success":true}}));
        peer.pump(&ws);
        assert_eq!(snapshot()["auth"]["state"], expected);
    }
    assert!(snapshot()["auth"].get("code").is_none());
    thread::scope(|scope| {
        let call = scope.spawn(|| ws.dispatch("desktop", &command("usage", json!({}))));
        let req = peer.request("account/read");
        peer.reply(&ws,&req,json!({"account":{"type":"chatgpt","planType":"plus","email":"private@example.invalid"}}));
        let requests = [peer.client(), peer.client()];
        for req in requests.iter().rev() {
            match string(req, "method") {
                "account/rateLimits/read" => peer.emit(
                    &ws,
                    json!({"id":req["id"],"error":{"code":-32603,"message":"private error"}}),
                ),
                "account/usage/read" => peer.reply(
                    &ws,
                    req,
                    json!({"summary":{"lifetimeTokens":42,"id":"private-account-id"}}),
                ),
                _ => panic!("unexpected usage request {req}"),
            }
        }
        let info = call.join().unwrap().unwrap();
        assert_eq!(info["account"]["planType"], "plus");
        assert_eq!(info["summary"]["lifetimeTokens"], 42);
        assert!(info["rateLimits"].is_null());
        assert!(!info.to_string().contains("private"));
    });
    ws.server.close();
}

#[test]
fn plan_mode_resumes_only_matching_threads_and_uses_read_permissions() {
    let (ws, peer) = fixture();
    ws.cache.lock().unwrap().models = json!([{"default":true,"id":"fixture","efforts":["high"]}]);
    let params = json!({"expected":"/fixture","thread":A,"mode":"write","collaboration":"plan",
        "text":"Make a plan","effort":"high","session":SESSION});
    thread::scope(|scope| {
        let check = |cwd: &str| {
            let req = peer.request("thread/read");
            assert_eq!(req["params"]["threadId"], A);
            peer.reply(
                &ws,
                &req,
                json!({"thread":{"id":A,"cwd":cwd,"path":"/home/codex/sessions/example"}}),
            );
        };
        let denied = scope.spawn(|| ws.dispatch("send", &params));
        check("/mnt/other");
        assert_eq!(denied.join().unwrap(), Err("invalid"));
        let call = scope.spawn(|| ws.dispatch("send", &params));
        check("/workspace");
        let resume = peer.request("thread/resume");
        assert_eq!(resume["params"]["permissions"], "istore-read");
        assert_eq!(resume["params"]["excludeTurns"], true);
        peer.reply(&ws, &resume, json!({"thread":{"id":A}}));
        let req = peer.request("turn/start");
        assert_eq!(req["params"]["permissions"], "istore-read");
        let mode = &req["params"]["collaborationMode"];
        assert_eq!(mode["mode"], "plan");
        assert_eq!(mode["settings"]["model"], "fixture");
        assert_eq!(mode["settings"]["reasoning_effort"], "high");
        peer.reply(&ws, &req, json!({"turn":{"id":"plan-turn"}}));
        let receipt = call.join().unwrap().unwrap();
        assert_eq!(view(&ws, &receipt)["mode"], "read");
    });
    ws.server.close();
}

#[test]
fn pty_bytes_stay_ordered_and_bound_to_caller_and_permission_profile() {
    let (ws, peer) = fixture();
    let tty = thread::scope(|scope| {
        let call = scope.spawn(|| {
            ws.dispatch(
                "project_tools",
                &command("pty_open", json!({"rows":25,"cols":90})),
            )
        });
        let req = peer.request("command/exec");
        assert_eq!(req["params"]["permissionProfile"], "istore-read");
        assert_eq!(req["params"]["tty"], true);
        let id = &req["params"]["processId"];
        for bytes in ["YQ==", "YmM="] {
            peer.emit(&ws,json!({"method":"command/exec/outputDelta","params":{"processId":id,"deltaBase64":bytes}}));
        }
        peer.reply(&ws, &req, json!({"exitCode":0}));
        peer.pump(&ws);
        let tty = call.join().unwrap().unwrap();
        assert_eq!(tty["id"], *id);
        tty
    });
    let read = command("pty_read", tty.clone());
    for (field, value, error) in [
        ("session", OTHER, "pty_closed"),
        ("mode", "write", "pty_closed"),
        ("expected", "/elsewhere", "project_changed"),
    ] {
        let mut denied = read.clone();
        denied[field] = json!(value);
        assert_eq!(ws.dispatch("project_tools", &denied), Err(error));
    }
    let bytes = ws.dispatch("project_tools", &read).unwrap();
    assert_eq!(bytes["data"], "YWJj");
    assert_eq!(bytes["cursor"], 3);
    let done = ws
        .dispatch(
            "project_tools",
            &command("pty_read", json!({"cursor":3,"id":tty["id"]})),
        )
        .unwrap();
    assert_eq!(done["exitCode"], 0);
    ws.dispatch("project_tools", &command("pty_close", tty))
        .unwrap();
    assert_eq!(ws.dispatch("project_tools", &read), Err("pty_closed"));
    ws.server.close();
}

#[test]
fn rejected_start_can_be_retried_without_losing_busy_thread() {
    let (ws, peer) = fixture();
    let mut p = send("try again", "read");
    p["submission"] = json!("dddddddddddddddddddddddddddddddd");
    thread::scope(|s| {
        let first = s.spawn(|| ws.dispatch("send", &p));
        let request = peer.request("thread/start");
        peer.emit(
            &ws,
            json!({"id":request["id"],"error":{"code":-1,"message":"unavailable"}}),
        );
        assert!(first.join().unwrap().is_err());
        let retry = s.spawn(|| ws.dispatch("send", &p));
        let request = peer.request("thread/start");
        peer.reply(&ws, &request, json!({"thread":{"id":B}}));
        let turn = peer.request("turn/start");
        peer.reply(&ws, &turn, json!({"turn":{"id":"retry"}}));
        assert_eq!(retry.join().unwrap().unwrap()["thread"], B);
    });
}

#[test]
fn schedules_are_durable_account_scoped_and_reject_stale_edits() {
    use std::fs;
    use std::os::unix::fs::MetadataExt;
    // Schedule storage is deliberately restricted to root, as on an iStore device.
    if fs::metadata("/proc/self").unwrap().uid() != 0 {
        return;
    }
    let (mut ws, peer) = fixture();
    let root = std::env::temp_dir().join(format!("schedule-test-{}", uuid()));
    fs::create_dir(&root).unwrap();
    let project = root.to_string_lossy().into_owned();
    ws.project.project = project.clone();
    ws.project.home = root.join("home").to_string_lossy().into_owned();
    let execute = |command: &str, payload: Value, user: &str| {
        let p = json!({"command":command,"expected":project,"payload":payload.to_string()});
        thread::scope(|s| {
            let job = s.spawn(|| ws.dispatch("automation", &p));
            let account = peer.request("account/read");
            peer.reply(
                &ws,
                &account,
                json!({"account":{"type":"chatgpt","email":"test@example.invalid"}}),
            );
            let sessions = peer.request("accountSession/list");
            peer.reply(
                &ws,
                &sessions,
                json!({"sessions":[{"userId":user,"isActive":true}]}),
            );
            job.join().unwrap()
        })
    };
    let a = execute("list", json!({}), "a").unwrap();
    let saved=execute("save",json!({"scope":a["scope"],"name":"test","mode":"read","time":"10:00","day":2,"repeat":"weekly","prompt":"check"}),"a").unwrap();
    assert_eq!(saved["jobs"][0]["name"], "test");
    assert!(execute("list", json!({}), "b").unwrap()["jobs"]
        .as_array()
        .unwrap()
        .is_empty());
    let key = json!({"scope":a["scope"],"id":saved["jobs"][0]["id"],"revision":saved["jobs"][0]["revision"]});
    assert_eq!(
        execute("toggle", key.clone(), "b"),
        Err("automation_changed")
    );
    assert_eq!(
        execute("toggle", key.clone(), "a").unwrap()["jobs"][0]["enabled"],
        false
    );
    assert_eq!(execute("remove", key, "a"), Err("automation_changed"));
    assert_eq!(
        execute("list", json!({}), "a").unwrap()["jobs"][0]["enabled"],
        false
    );
    fs::remove_dir_all(root).unwrap();
}
