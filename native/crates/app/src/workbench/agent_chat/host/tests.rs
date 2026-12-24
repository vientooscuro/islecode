use super::super::super::debug_service::DebugFocus;
use super::super::super::islands::tests::{Folder, click, run, shown, window};
use super::*;
use crate::debug::session::{Session as Debuggee, StackFrame};
use crate::host_sync::{HostMessage, HostSync};
use gpui::{Entity, TestAppContext, VisualTestContext};
use std::sync::mpsc::{Receiver, channel};

type Host = Receiver<HostMessage>;

/// A chat whose worker and extension host are the test.
fn chat<'a>(folder: &Folder, cx: &'a mut TestAppContext) -> (Entity<Workbench>, Host, &'a mut VisualTestContext) {
    let (wb, cx) = window(folder, "islands", cx);
    let host = connect(&wb, cx);
    (wb, host, cx)
}

fn connect(wb: &Entity<Workbench>, cx: &mut VisualTestContext) -> Host {
    let (sender, host) = channel();
    wb.update(cx, |wb, _| {
        wb.workspace_trust.enabled = false;
        wb.host = HostSync::new(sender);
    });
    run(wb, "islecode.agents.focus", cx);
    host
}

fn begin(wb: &Entity<Workbench>, cx: &mut VisualTestContext) -> Caller {
    wb.update(cx, |wb, _| {
        let session = wb.agent_chat.active_mut();
        session.turns.push(Turn { question: "Go".into(), ..Default::default() });
        let job = Job::new(session.provider, "Running");
        let caller = Caller { key: session.key.clone(), worker: job.cancel.clone() };
        session.job = Some(job);
        wb.agent_chat.reset_view();
        caller
    })
}

fn send(wb: &Entity<Workbench>, caller: &Caller, tool: HostTool, (path, text): (&str, &str), plan: Option<Plan>, cx: &mut VisualTestContext) -> Receiver<HostReply> {
    let (reply, answer) = channel();
    let call = HostCall { tool, path: path.into(), text: text.into(), plan };
    wb.update(cx, |wb, cx| wb.agent_message(&caller.key, &caller.worker, Message::Event(Event::Host { call, reply }), cx));
    cx.run_until_parked();
    answer
}

/// The next request to an extension, answered.
fn respond(host: &Host, answer: Value, cx: &mut VisualTestContext) -> Value {
    cx.run_until_parked();
    let mut message = host.try_iter().find(|message| message.method == "$executeContributedCommand" && message.args[0] == XCODE).expect("a request to the extension");
    let _ = message.reply.take().unwrap().send(Ok(answer));
    cx.run_until_parked();
    message.args.remove(1)
}

fn tools(wb: &Entity<Workbench>, cx: &mut VisualTestContext) -> Vec<HostTool> {
    wb.read_with(cx, |wb, _| wb.agent_host_tools(wb.agent_chat.active()))
}

#[cfg(unix)]
fn task(cx: &mut TestAppContext) -> (crate::git_log::tests::TestRepository, Tree, Entity<Workbench>, Host, &mut VisualTestContext) {
    use super::super::super::part_grid::tests::{open, stores};
    let repo = crate::git_log::tests::TestRepository::new("agent-host");
    repo.commit("sample.txt", "original\n", "base");
    let tree = Tree::create(&repo.root, &new_key()).unwrap();
    let stores = stores();
    stores.workspace.lock().unwrap().set("workbench.panelpart.activepanelid", super::super::super::output_view::OUTPUT_VIEW_ID.into());
    let (wb, cx) = open(Some(repo.root.clone()), &stores, cx);
    let host = connect(&wb, cx);
    wb.update(cx, |wb, _| {
        let session = wb.agent_chat.active_mut();
        session.root = Some(repo.root.clone());
        session.key = tree.key.clone();
    });
    (repo, tree, wb, host, cx)
}

#[cfg(unix)]
#[gpui::test]
fn a_task_builds_in_its_worktree_and_a_stop_ends_xcodebuild(cx: &mut TestAppContext) {
    let (repo, tree, wb, host, cx) = task(cx);
    assert!(tools(&wb, cx).is_empty(), "nothing can build this folder");
    wb.update(cx, |wb, _| wb.context_keys.insert("rscode.xcode.active".into(), json!(true)));
    assert_eq!(tools(&wb, cx), [HostTool::Build, HostTool::Test]);
    let caller = begin(&wb, cx);

    let asked = send(&wb, &caller, HostTool::Test, ("", "AppTests/Map"), None, cx);
    let prepared = json!({ "id": "7", "command": "xcodebuild -only-testing:AppTests/Map test", "grant": "xcodebuild test", "label": "Trail (Debug)" });
    let request = respond(&host, prepared, cx);
    assert_eq!((&request["type"], &request["action"], &request["filter"]), (&json!("prepare"), &json!("test"), &json!("AppTests/Map")));
    assert_eq!((&request["worktree"], &request["root"]), (&json!(tree.path), &json!(repo.root)));
    let question = asked.try_recv().unwrap().ask.expect("a question");
    assert!(question.detail.starts_with("xcodebuild -only-testing:AppTests/Map test\n") && question.detail.contains(tree.path.to_str().unwrap()));
    assert_eq!((question.grant.as_str(), &question.plan), ("true xcodebuild test", &Plan::Xcode("7".into())));

    let hidden = send(&wb, &caller, HostTool::Build, ("", ""), None, cx);
    respond(&host, json!({ "id": "8", "command": "xcodebuild \u{202e}clean" }), cx);
    let refused = hidden.try_recv().unwrap();
    assert!(refused.failed && refused.ask.is_none(), "the user could not see what runs");

    let failed = send(&wb, &caller, HostTool::Build, ("", ""), Some(Plan::Xcode("9".into())), cx);
    let request = respond(&host, json!({ "ok": false, "errorCount": 1, "warningCount": 0, "errors": [{ "file": "a.swift", "line": 1, "column": 2, "message": "no" }] }), cx);
    assert_eq!(request, json!({ "type": "run", "id": "9", "bare": false }));
    assert!(failed.try_recv().unwrap().text.contains("a.swift:1:2: error: no"));

    let stopped = send(&wb, &caller, HostTool::Build, ("", ""), Some(question.plan), cx);
    assert!(stopped.try_recv().is_err());
    wb.update(cx, |wb, cx| wb.stop_active_agent(cx));
    cx.run_until_parked();
    let calls: Vec<HostMessage> = host.try_iter().filter(|message| message.method == "$executeContributedCommand").collect();
    assert_eq!(calls.iter().map(|message| &message.args[1]).collect::<Vec<_>>(), [&json!({ "type": "run", "id": "7", "bare": false }), &json!({ "type": "cancel", "id": "7" })]);
    let _ = calls.into_iter().last().unwrap().reply.unwrap().send(Ok(json!({})));
    cx.run_until_parked();
    assert!(stopped.try_recv().unwrap().failed);
}

#[cfg(unix)]
#[gpui::test]
fn a_command_of_the_user_runs_in_the_worktree(cx: &mut TestAppContext) {
    let (repo, tree, wb, _host, cx) = task(cx);
    // The command runs on a thread of its own.
    cx.executor().allow_parking();
    let caller = begin(&wb, cx);
    wb.update(cx, |wb, _| {
        wb.set_agent_command(&caller.key, false, Some("a\nb".into()));
        assert!(wb.agent_chat.active().notice.as_ref().unwrap().contains("one command line"));
        wb.set_agent_command(&caller.key, false, Some("echo built > made.txt; echo 'made.txt:1:1: error: too short'; exit 2".into()));
    });
    assert_eq!(tools(&wb, cx), [HostTool::Build], "no tests are known");
    let question = send(&wb, &caller, HostTool::Build, ("", ""), None, cx).try_recv().unwrap().ask.unwrap();
    assert!(question.detail.starts_with("echo built") && !tree.path.join("made.txt").exists());
    let answer = send(&wb, &caller, HostTool::Build, ("", ""), Some(question.plan), cx);
    let began = std::time::Instant::now();
    let reply = loop {
        cx.run_until_parked();
        if let Ok(reply) = answer.try_recv() {
            break reply;
        }
        assert!(began.elapsed() < Duration::from_secs(20));
        std::thread::sleep(Duration::from_millis(10));
    };
    assert!(reply.failed && reply.note == "failed" && reply.text.contains("made.txt:1:1: error: too short"));
    assert!(tree.path.join("made.txt").exists() && !repo.root.join("made.txt").exists());
}

#[gpui::test]
fn a_question_of_the_window_reaches_the_user_in_any_chat_and_never_allows_itself(cx: &mut TestAppContext) {
    let folder = Folder::new("agent-host-question");
    let (wb, _host, cx) = chat(&folder, cx);
    let caller = begin(&wb, cx);
    let ask = |cx: &mut VisualTestContext| {
        let (reply, answer) = channel();
        let event = Event::Approval { step: Step::new(StepKind::Host, "Variables"), title: "Share?".into(), detail: "All".into(), read_only: false, reply };
        wb.update(cx, |wb, cx| {
            wb.allow_agent_project_reads(&[Provider::Codex]);
            wb.allow_agent_project_reads(&[Provider::Claude]);
            wb.agent_message(&caller.key, &caller.worker, Message::Event(event), cx);
        });
        cx.run_until_parked();
        answer
    };
    let allowed = ask(cx);
    assert!(allowed.try_recv().is_err() && shown(cx, "agents-allow-project").is_none(), "leave to read files is not leave to share values");
    click("agents-allow", cx);
    assert_eq!(allowed.try_recv(), Ok(true));
    let denied = ask(cx);
    click("agents-deny", cx);
    assert_eq!(denied.try_recv(), Ok(false));
}

#[gpui::test]
fn a_screenshot_is_offered_with_a_booted_simulator_and_not_to_a_local_model(cx: &mut TestAppContext) {
    let folder = Folder::new("agent-host-picture");
    let (wb, host, cx) = chat(&folder, cx);
    let state = |booted: bool| json!({ "container": "/w/App.xcodeproj", "simulator": { "udid": "12345678-1234-1234-1234-123456789ABC", "name": "iPhone Air", "booted": booted } });
    assert!(tools(&wb, cx).is_empty());
    wb.update(cx, |wb, cx| {
        wb.context_keys.insert("rscode.xcode.active".into(), json!(true));
        wb.refresh_agent_host(cx);
    });
    if !cfg!(target_os = "macos") {
        return assert!(tools(&wb, cx).is_empty());
    }
    assert_eq!(respond(&host, state(true), cx), json!({ "type": "state" }));
    assert_eq!(tools(&wb, cx), [HostTool::Screenshot]);
    wb.update(cx, |wb, _| wb.agent_chat.active_mut().provider = Provider::Local);
    assert!(tools(&wb, cx).is_empty());
    wb.update(cx, |wb, _| wb.agent_chat.active_mut().provider = Provider::Claude);

    let caller = begin(&wb, cx);
    let asked = send(&wb, &caller, HostTool::Screenshot, ("", ""), None, cx);
    respond(&host, state(true), cx);
    let question = asked.try_recv().unwrap().ask.unwrap();
    assert_eq!((question.title.as_str(), question.plan), ("Send Pictures of iPhone Air to Claude Code?", Plan::Simulator("12345678-1234-1234-1234-123456789ABC".into())));
    let asked = send(&wb, &caller, HostTool::Screenshot, ("", ""), None, cx);
    respond(&host, state(false), cx);
    assert!(asked.try_recv().unwrap().text.contains("has to run the app"));

    let image = || Arc::new(gpui::Image::from_bytes(gpui::ImageFormat::Png, vec![1]));
    wb.update_in(cx, |wb, window, cx| {
        wb.agent_chat.active_mut().job = None;
        for _ in 0..media::MOST {
            wb.attach_screenshot("iPhone Air", image().into(), window, cx).unwrap();
        }
        assert!(wb.attach_screenshot("iPhone Air", image().into(), window, cx).is_err());
        let session = wb.agent_chat.active();
        assert!(session.attachments.len() == media::MOST && session.attachments[0].label == "Simulator · iPhone Air" && session.job.is_none());
    });
}

/// A program that stopped on an exception in the project's own file, called from a library.
fn paused(folder: &Folder, wb: &Entity<Workbench>, cx: &mut VisualTestContext) {
    let frame = |id, name: &str, path: String, line| StackFrame { id, name: name.into(), source: json!({ "path": path }), line, column: 1, end_line: line, end_column: 1, ..Default::default() };
    let own = folder.0.join("OzmaBot/api/auth.py").display().to_string();
    wb.update(cx, |wb, _| {
        let mut session = Debuggee::new("s".into(), 1, json!({ "name": "s", "type": "python", "request": "launch" }), json!({}), None, json!({}));
        session.initialized = true;
        session.capabilities = json!({ "supportsExceptionInfoRequest": true, "supportsEvaluateForHovers": true });
        session.set_threads(&[json!({ "id": 1, "name": "main" })]);
        session.stop_threads(&json!({ "reason": "exception", "threadId": 1 }));
        session.threads[0].frames = vec![frame(10, "load", own, 3), frame(11, "start", "/Users/ann/private/lib/runner.py".into(), 9)];
        wb.debug.sessions = vec![session];
        wb.debug.focus = DebugFocus { session: Some("s".into()), thread: Some(1), frame: Some(10) };
    });
}

fn home() -> String {
    crate::home_dir().unwrap().display().to_string()
}

fn values(request: &Value) -> Value {
    let row = |name: &str, value: &str, reference: i64| json!({ "name": name, "value": value, "type": "T", "variablesReference": reference });
    match (request["command"].as_str().unwrap(), request["arguments"]["variablesReference"].as_i64()) {
        ("exceptionInfo", _) => json!({ "exceptionId": "ValueError", "description": "no such user", "details": { "stackTrace": format!("File \"{}/lib/x.py\"", home()) } }),
        ("scopes", _) => json!({ "scopes": [
            { "name": "Locals", "variablesReference": 1 }, { "name": "Registers", "variablesReference": 8 }, { "name": "Modules", "variablesReference": 9, "expensive": true },
        ] }),
        (_, Some(1)) => {
            let mut lazy = row("size", "", 7);
            lazy["presentationHint"] = json!({ "lazy": true });
            let mut items = row("items", "[…]", 5);
            items["indexedVariables"] = json!(5000);
            json!({ "variables": [row("user", "User", 2), row("apiToken", "abc-value", 0), row("count", "3", 0), lazy, items, row("entry", "Entry", 6), row("settings", "{'password': 'dict-value'}", 10)] })
        }
        (_, Some(2)) => json!({ "variables": [row("name", "Ann", 0), row("password", "hunter2", 0)] }),
        (_, Some(6)) => json!({ "variables": [row("key", "\"apiKey\"", 0), row("value", "\"live-value\"", 0)] }),
        (_, Some(10)) => json!({ "variables": [row("'password'", "'dict-value'", 0), row("'theme'", "'dark'", 0)] }),
        (_, Some(5)) => {
            let from = request["arguments"]["start"].as_u64().expect("a page of the array");
            let count = request["arguments"]["count"].as_u64().unwrap();
            json!({ "variables": (from..from + count).map(|index| row(&format!("[{index}]"), &format!("item {index}"), 0)).collect::<Vec<_>>() })
        }
        other => panic!("nobody may ask for {other:?}"),
    }
}

fn from_adapter(wb: &Entity<Workbench>, message: Value, cx: &mut VisualTestContext) {
    let request = exthost::session::ForwardedRequest { req: 1, proxy: "MainThreadDebugService", method: "$acceptDAMessage".into(), args: vec![json!(1), message] };
    wb.update_in(cx, |wb, window, cx| drop(wb.handle_debug_request(request, window, cx)));
    cx.run_until_parked();
}

/// Answers the debugger's requests until there are none, and gives their names.
fn adapter(wb: &Entity<Workbench>, host: &Host, cx: &mut VisualTestContext) -> Vec<String> {
    let mut commands = Vec::new();
    loop {
        cx.run_until_parked();
        let requests: Vec<Value> = host.try_iter().filter(|message| message.method == "$sendDAMessage").map(|message| message.args[1].clone()).collect();
        if requests.is_empty() {
            return commands;
        }
        for request in requests {
            commands.push(request["command"].as_str().unwrap().to_owned());
            from_adapter(wb, json!({ "type": "response", "seq": 0, "request_seq": request["seq"], "success": true, "command": request["command"], "body": values(&request) }), cx);
        }
    }
}

#[gpui::test]
fn the_paused_program_is_read_without_running_its_code(cx: &mut TestAppContext) {
    let folder = Folder::new("agent-host-debugger");
    let (wb, host, cx) = chat(&folder, cx);
    paused(&folder, &wb, cx);
    assert_eq!(tools(&wb, cx), [HostTool::Stack, HostTool::Variables]);
    let caller = begin(&wb, cx);
    let question = send(&wb, &caller, HostTool::Stack, ("", ""), None, cx).try_recv().unwrap().ask.unwrap();
    assert_eq!((question.title.as_str(), &question.plan), ("Share Variables With Codex?", &Plan::Debugger));
    let read = |tool, path: &str, text: &str, cx: &mut VisualTestContext| {
        let answer = send(&wb, &caller, tool, (path, text), Some(Plan::Debugger), cx);
        assert!(adapter(&wb, &host, cx).iter().all(|command| command != "evaluate"));
        answer.try_recv().unwrap()
    };

    let stack = read(HostTool::Stack, "", "", cx).text;
    assert!(stack.contains("Exception: ValueError\nno such user\n") && stack.contains("#0 load at api/auth.py:3\n#1 start at runner.py\n"), "{stack}");
    assert!(stack.contains("File \"~/lib/x.py\"") && !stack.contains(&home()) && !stack.contains("/Users/ann"));

    let variables = read(HostTool::Variables, "0", "", cx).text;
    for line in ["  user: T = User\n    name: T = Ann\n    password: T = [hidden", "  apiToken: T = [hidden", "  count: T = 3\n", "  size: T = [not read", "    [0]: T = item 0\n"] {
        assert!(variables.contains(line), "{line}: {variables}");
    }
    assert!(!variables.contains("hunter2") && !variables.contains("abc-value") && variables.contains("[more]"));

    assert_eq!(read(HostTool::Variables, "#0", "user.name", cx).text, "#0 load at api/auth.py:3\nname: T = Ann\n");
    let entry = read(HostTool::Variables, "", "entry.value", cx).text;
    assert!(entry.contains("[hidden") && !entry.contains("live-value"), "{entry}");
    let settings = read(HostTool::Variables, "", "settings", cx).text;
    assert!(settings.contains("dark") && !settings.contains("dict-value") && !variables.contains("dict-value"), "{settings}");
    assert!(read(HostTool::Variables, "", "items[4321]", cx).text.contains("item 4321"));
    assert!(read(HostTool::Variables, "", "user.password.first", cx).text.contains("[hidden"));
    assert!(read(HostTool::Variables, "", "size.width", cx).text.contains("would run code"));
    assert!(read(HostTool::Variables, "", "exit()", cx).text.contains("no variable exit()"));
    assert!(read(HostTool::Variables, "7", "", cx).text.contains("no such frame"));
}

#[gpui::test]
fn an_answer_for_an_older_stop_is_refused(cx: &mut TestAppContext) {
    let folder = Folder::new("agent-host-resumed");
    let (wb, host, cx) = chat(&folder, cx);
    paused(&folder, &wb, cx);
    let caller = begin(&wb, cx);
    let stack = send(&wb, &caller, HostTool::Stack, ("", ""), Some(Plan::Debugger), cx);
    adapter(&wb, &host, cx);
    assert!(!stack.try_recv().unwrap().failed);

    let silent = send(&wb, &caller, HostTool::Variables, ("0", ""), Some(Plan::Debugger), cx);
    cx.executor().advance_clock(Duration::from_secs(13));
    cx.run_until_parked();
    assert!(silent.try_recv().unwrap().text.contains("in time"), "a debugger that hangs does not hold the turn");
    host.try_iter().for_each(drop);

    let late = send(&wb, &caller, HostTool::Variables, ("0", ""), Some(Plan::Debugger), cx);
    from_adapter(&wb, json!({ "type": "event", "seq": 0, "event": "continued", "body": { "threadId": 1 } }), cx);
    adapter(&wb, &host, cx);
    assert!(late.try_recv().unwrap().text.starts_with("The program runs again."));
    assert!(tools(&wb, cx).is_empty());
    assert!(send(&wb, &caller, HostTool::Stack, ("", ""), None, cx).try_recv().unwrap().text.starts_with("The program runs again."));

    paused(&folder, &wb, cx);
    let moved = send(&wb, &caller, HostTool::Variables, ("0", ""), Some(Plan::Debugger), cx);
    assert!(moved.try_recv().unwrap().text.contains("stopped somewhere else"));
}

#[gpui::test]
fn explain_this_stop_fills_a_draft_and_sends_nothing(cx: &mut TestAppContext) {
    let folder = Folder::new("agent-host-explain");
    let (wb, host, cx) = chat(&folder, cx);
    run(&wb, "islecode.agents.explainStop", cx);
    assert!(wb.read_with(cx, |wb, _| wb.agent_chat.active().attachments.is_empty()));
    paused(&folder, &wb, cx);
    run(&wb, "islecode.agents.explainStop", cx);
    run(&wb, "islecode.agents.explainStop", cx);
    adapter(&wb, &host, cx);
    wb.read_with(cx, |wb, _| {
        let session = wb.agent_chat.active();
        assert_eq!(session.attachments.len(), 1, "a second press adds nothing");
        let item = &session.attachments[0];
        assert_eq!(item.label, "Paused Program · api/auth.py:3");
        for part in ["no such user", "Frame #0, api/auth.py:3\n", ">     3  name = os.name\n", "name: T = Ann"] {
            assert!(item.text.contains(part), "{part}: {}", item.text);
        }
        assert!(!item.text.contains("hunter2") && item.roots == [folder.0.join("OzmaBot")]);
        assert!(session.input.value.starts_with("Explain why") && session.job.is_none() && session.turns.is_empty());
        assert!(!wb.agent_chat.host.explaining);
    });
}
