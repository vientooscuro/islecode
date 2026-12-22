use super::{
    log::{Log, Progress, Reader, Tokens, local_day},
    model::{Prices, State, period, resume_text, status},
    *,
};
use crate::{
    git_log::tests::TestRepository,
    workbench::islands::tests::{Folder, run, shown, window},
};
use gpui::{Entity, Modifiers, TestAppContext, VisualTestContext};
use serde_json::{Value, json};
use std::{fs, io::Write};

const CLAUDE: &str = "11111111-1111-4111-8111-111111111111";
const CODEX: &str = "22222222-2222-4222-8222-222222222222";
const CHILD: &str = "33333333-3333-4333-8333-333333333333";

fn stamp(time: i64) -> String {
    chrono::DateTime::from_timestamp(time, 0).unwrap().to_rfc3339()
}

fn now() -> i64 {
    chrono::Utc::now().timestamp()
}

fn write(path: &Path, rows: &[Value]) {
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, rows.iter().map(|row| format!("{row}\n")).collect::<String>()).unwrap();
}

fn append(path: &Path, row: &Value) {
    writeln!(fs::OpenOptions::new().append(true).open(path).unwrap(), "{row}").unwrap();
}

fn read(reader: &mut Reader, root: &Path) -> Progress {
    reader.read(&[root.to_owned()], &mut Vec::new(), &|| false)
}

fn claude(root: &Path, time: i64, kind: &str, message: Value) -> Value {
    json!({"type": kind, "cwd": root, "sessionId": CLAUDE, "gitBranch": "main", "timestamp": stamp(time), "message": message})
}

fn answer(root: &Path, time: i64, id: &str, reason: &str, content: Value) -> Value {
    let usage = json!({"input_tokens": 10, "cache_creation_input_tokens": 5, "cache_read_input_tokens": 100, "output_tokens": 20});
    claude(root, time, "assistant", json!({"id": id, "model": "model-a", "stop_reason": reason, "usage": usage, "content": content}))
}

fn tool(id: &str, name: &str, input: Value) -> Value {
    json!([{"type": "tool_use", "id": id, "name": name, "input": input}])
}

fn result(root: &Path, time: i64, id: &str) -> Value {
    claude(root, time, "user", json!({"content": [{"type": "tool_result", "tool_use_id": id, "content": "x"}]}))
}

fn codex(time: i64, kind: &str, payload: Value) -> Value {
    json!({"timestamp": stamp(time), "type": kind, "payload": payload})
}

fn spent(log: &Log) -> Tokens {
    log.days.values().fold(Tokens::default(), |mut sum, day| {
        sum.add(day.tokens());
        sum
    })
}

#[test]
fn claude_code_logs_are_followed_by_their_offset() {
    let folder = Folder::new("activity-claude");
    let root = folder.0.canonicalize().unwrap();
    let path = root.join(format!("{CLAUDE}.jsonl"));
    let start = 1_800_000_000;
    // Two rows of one message carry the same usage, and it counts once.
    write(&path, &[
        json!({"type": "mode", "mode": "x", "sessionId": CLAUDE}),
        claude(&root, start, "user", json!({"content": "Fix  the\nlogin form"})),
        answer(&root, start + 10, "m1", "tool_use", json!([{"type": "text", "text": "Looking"}])),
        answer(&root, start + 10, "m1", "tool_use", tool("t1", "Edit", json!({"file_path": root.join("src/login.rs"), "new_string": "secret"}))),
    ]);
    let mut reader = Reader::new(Provider::Claude, path.clone(), None);
    assert_eq!(read(&mut reader, &root), Progress::Done);
    assert_eq!((reader.log.id.as_str(), reader.log.title.as_deref(), reader.log.branch.as_deref()), (CLAUDE, Some("Fix the login form"), Some("main")));
    assert_eq!(spent(&reader.log), Tokens { input: 10, cache_write: 5, cached: 100, output: 20 });
    assert_eq!((reader.log.calls.len(), reader.log.calls[0].step.as_str()), (1, "Edit: login.rs"));
    let working = status(&reader.log, 0, start + 20);
    assert_eq!((working.state, working.since), (State::Working, start));

    // A line that is still being written waits for its end.
    let row = result(&root, start + 40, "t1").to_string();
    write!(fs::OpenOptions::new().append(true).open(&path).unwrap(), "{}", &row[..40]).unwrap();
    read(&mut reader, &root);
    assert_eq!(reader.log.calls.len(), 1);
    writeln!(fs::OpenOptions::new().append(true).open(&path).unwrap(), "{}", &row[40..]).unwrap();
    append(&path, &answer(&root, start + 60, "m2", "end_turn", json!([{"type": "text", "text": "Done. Shall I commit?"}])));
    read(&mut reader, &root);
    let day = reader.log.days.values().next().unwrap();
    assert_eq!((day.active, day.files.len(), day.tokens().output), (60, 1, 40));
    let asked = status(&reader.log, 0, start + 70);
    assert_eq!((asked.state, asked.since), (State::Waiting, start + 60));
    assert!(asked.reason.starts_with("Probably"));

    // A log that shrank is another one.
    write(&path, &[claude(&root, start, "user", json!({"content": "Again"}))]);
    read(&mut reader, &root);
    assert_eq!((reader.log.title.as_deref(), spent(&reader.log).is_empty()), (Some("Again"), true));
}

#[test]
fn a_log_of_another_project_is_left_after_its_first_folder() {
    let folder = Folder::new("activity-foreign");
    let root = folder.0.canonicalize().unwrap();
    let path = root.join(format!("{CLAUDE}.jsonl"));
    for outside in [root.join("other"), root.join("OzmaBot/../other")] {
        write(&path, &[claude(&outside, 1, "user", json!({"content": "private"}))]);
        assert_eq!(read(&mut Reader::new(Provider::Claude, path.clone(), None), &root.join("OzmaBot")), Progress::Foreign);
        write(&path, &[codex(1, "session_meta", json!({"id": CODEX, "cwd": outside}))]);
        assert_eq!(read(&mut Reader::new(Provider::Codex, path.clone(), None), &root.join("OzmaBot")), Progress::Foreign);
    }
}

#[test]
fn codex_logs_count_the_growth_of_the_running_total() {
    let folder = Folder::new("activity-codex");
    let root = folder.0.canonicalize().unwrap();
    let path = root.join(format!("rollout-{CODEX}.jsonl"));
    let total = |input: u64, cached: u64, output: u64| json!({"type": "token_count", "info": {"total_token_usage": {"input_tokens": input, "cached_input_tokens": cached, "output_tokens": output}}});
    let start = 1_800_000_000;
    write(&path, &[
        codex(start, "session_meta", json!({"id": CODEX, "session_id": CODEX, "cwd": root, "thread_source": "user", "source": "cli", "git": {"branch": "topic"}})),
        codex(start, "turn_context", json!({"cwd": root, "model": "model-b", "approval_policy": "on-request"})),
        codex(start, "event_msg", json!({"type": "task_started"})),
        codex(start, "event_msg", json!({"type": "item_completed", "item": {"type": "UserMessage", "content": [{"type": "text", "text": "Write tests"}]}})),
        codex(start + 5, "event_msg", total(100, 60, 7)),
        codex(start + 5, "event_msg", json!({"type": "token_count", "info": null})),
        codex(start + 9, "event_msg", total(250, 160, 9)),
        codex(start + 9, "event_msg", json!({"type": "item_completed", "item": {"type": "FileChange", "status": "completed", "changes": {root.join("a.rs").to_str().unwrap(): {"type": "add"}, "/elsewhere/b.rs": {}}}})),
        codex(start + 10, "response_item", json!({"type": "function_call", "name": "shell", "call_id": "c", "arguments": json!({"command": ["bash", "-lc", "cargo test"], "sandbox_permissions": "require_escalated"}).to_string()})),
    ]);
    let mut reader = Reader::new(Provider::Codex, path.clone(), None);
    assert_eq!(read(&mut reader, &root), Progress::Done);
    let log = &reader.log;
    assert_eq!((log.title.as_deref(), log.model.as_deref(), log.branch.as_deref(), log.parent.as_deref()), (Some("Write tests"), Some("model-b"), Some("topic"), None));
    assert_eq!(spent(log), Tokens { input: 90, cache_write: 0, cached: 160, output: 9 });
    assert_eq!(log.days.values().next().unwrap().files.len(), 1, "a file outside the project does not count");
    assert_eq!(status(log, 0, start + 15).state, State::Working);
    let approval = status(log, 0, start + 60);
    assert_eq!((approval.state, approval.step.as_str()), (State::Waiting, "shell: cargo test"));
    append(&path, &codex(start + 70, "event_msg", json!({"type": "task_complete"})));
    read(&mut reader, &root);
    assert_eq!(status(&reader.log, 0, start + 80).state, State::Idle);
    assert_eq!(status(&reader.log, 0, start + 80 + 3600).state, State::Finished);
}

#[test]
fn the_state_follows_the_last_events() {
    let folder = Folder::new("activity-state");
    let root = folder.0.canonicalize().unwrap();
    let path = root.join(format!("{CLAUDE}.jsonl"));
    let start = 1_800_000_000;
    let state = |rows: &[Value], touched: i64, now: i64| {
        write(&path, rows);
        let mut reader = Reader::new(Provider::Claude, path.clone(), None);
        read(&mut reader, &root);
        status(&reader.log, touched, now).state
    };
    let mut question = claude(&root, start, "user", json!({"content": "Go"}));
    let bash = answer(&root, start + 1, "m1", "tool_use", tool("t1", "Bash", json!({"command": "make"})));
    let started = json!({"type": "call-started", "sessionId": CLAUDE, "toolUseId": "t1"});
    let other = json!({"type": "call-started", "sessionId": CLAUDE, "toolUseId": "t0"});

    assert_eq!(state(&[question.clone()], 0, start + 5), State::Working);
    assert_eq!(state(&[question.clone(), bash.clone()], 0, start + 60), State::Working, "without a mode nothing says that a person approves");
    assert_eq!(state(&[question.clone(), bash.clone()], 0, start + 700), State::Stalled);
    assert_eq!(state(&[question.clone(), bash.clone()], start + 690, start + 700), State::Working, "a subagent still writes");
    assert_eq!(state(&[question.clone(), bash.clone()], 0, start + 13 * 3600), State::Finished);
    question["permissionMode"] = json!("default");
    assert_eq!(state(&[question.clone(), other, bash.clone()], 0, start + 60), State::Waiting);
    assert_eq!(state(&[question.clone(), bash.clone(), started], 0, start + 60), State::Working);
    let ask = answer(&root, start + 1, "m1", "tool_use", tool("t1", "AskUserQuestion", json!({"questions": []})));
    assert_eq!(state(&[question.clone(), ask], 0, start + 2), State::Waiting);
    let mut cancel = claude(&root, start + 2, "user", json!({"content": [{"type": "text", "text": "[Request interrupted by user]"}]}));
    cancel["interruptedByCancel"] = json!(true);
    assert_eq!(state(&[question.clone(), bash, cancel], 0, start + 5), State::Idle);
    let nested = json!({"type": "assistant", "isSidechain": true, "sessionId": CLAUDE, "timestamp": stamp(start + 3), "message": {"stop_reason": "end_turn", "content": []}});
    assert_eq!(state(&[question, nested], 0, start + 5), State::Working, "a subagent's end is not the session's");
}

#[test]
fn a_record_of_an_unknown_shape_does_not_stop_the_reader() {
    let folder = Folder::new("activity-shapes");
    let root = folder.0.canonicalize().unwrap();
    let path = root.join(format!("{CLAUDE}.jsonl"));
    write(&path, &[
        claude(&root, 1, "user", json!({"content": "First"})),
        json!({"type": "user", "message": "text", "cwd": 7}),
        json!([1, 2]),
        answer(&root, 5, "m1", "tool_use", tool("t1", "mcp__server__look_up", json!({"query": {"a": 1}, "file_path": ["x"], "url": "https://example.com"}))),
    ]);
    fs::OpenOptions::new().append(true).open(&path).unwrap().write_all(b"{\"type\":\"user\",\xff\n").unwrap();
    append(&path, &result(&root, 9, "t1"));
    let mut reader = Reader::new(Provider::Claude, path, None);
    read(&mut reader, &root);
    assert_eq!((reader.log.title.as_deref(), reader.log.last, reader.log.calls.len()), (Some("First"), 9, 0));
}

#[test]
fn the_scanner_joins_worktrees_and_subagents_and_skips_the_rest() {
    let test = TestRepository::new("activity-scan");
    test.commit("a.rs", "a", "a");
    let folder = Folder::new("activity-scan");
    let logs = folder.0.canonicalize().unwrap();
    let main = test.root.canonicalize().unwrap();
    let linked = logs.join("review");
    test.open().add_worktree(&linked, "topic").unwrap();
    let time = now() - 5;
    let name = |path: &Path| path.to_string_lossy().chars().map(|letter| if letter.is_ascii_alphanumeric() { letter } else { '-' }).collect::<String>();
    let projects = logs.join("projects");
    let session = projects.join(name(&linked)).join(format!("{CLAUDE}.jsonl"));
    write(&session, &[claude(&linked, time, "user", json!({"content": "In the worktree"})), answer(&linked, time, "m1", "tool_use", tool("t1", "Agent", json!({"description": "look"})))]);
    let mut nested = answer(&linked, time, "m9", "end_turn", json!([]));
    nested["isSidechain"] = json!(true);
    write(&session.with_extension("").join("subagents/agent-a1.jsonl"), &[nested]);
    write(&projects.join("-other-project").join(format!("{CHILD}.jsonl")), &[claude(&main, time, "user", json!({"content": "Never opened"}))]);
    let day = logs.join("sessions/2027/01/02");
    write(&day.join(format!("rollout-{CODEX}.jsonl")), &[codex(time, "session_meta", json!({"id": CODEX, "cwd": main.join("src")})), codex(time, "event_msg", json!({"type": "user_message", "message": "In a subfolder"}))]);
    let usage = json!({"type": "token_count", "info": {"total_token_usage": {"output_tokens": 50}}});
    write(&day.join(format!("rollout-{CHILD}.jsonl")), &[codex(time, "session_meta", json!({"id": CHILD, "session_id": CODEX, "cwd": main, "thread_source": "subagent"})), codex(time, "event_msg", usage)]);
    write(&day.join("rollout-foreign.jsonl"), &[codex(time, "session_meta", json!({"id": CHILD, "cwd": "/elsewhere"}))]);

    let mut scanner = Scanner::new(logs.join("sessions"), projects, vec![test.root.clone()], "git".into());
    let mut report = scanner.refresh(SystemTime::now());
    while report.more {
        report = scanner.refresh(SystemTime::now());
    }
    let mut rows: Vec<_> = report.entries.iter().map(|entry| (entry.log.title.clone().unwrap(), entry.subagents, spent(&entry.log).output, report.trees[entry.place.unwrap()].branch.clone().unwrap())).collect();
    rows.sort();
    assert_eq!(rows[0], ("In a subfolder".into(), 1, 50, report.trees[0].branch.clone().unwrap()));
    assert_eq!(rows[1], ("In the worktree".into(), 1, 40, "topic".into()));
    assert_eq!(rows.len(), 2);
    let same = scanner.refresh(SystemTime::now());
    assert!(Arc::ptr_eq(&same.entries, &report.entries), "unchanged logs are not read again");
    append(&session, &result(&linked, time + 1, "t1"));
    scanner.restart();
    let next = scanner.refresh(SystemTime::now());
    assert!(next.entries.iter().all(|entry| entry.log.calls.is_empty()));

    let sums = period(&next.entries, next.today..=next.today);
    assert_eq!((sums.agents[0].sessions, sums.agents[1].sessions, sums.total().day.tokens().output), (1, 1, 90));
    assert!(period(&next.entries, next.today - 9..=next.today - 8).sessions.is_empty());
}

#[test]
fn a_cost_needs_a_price_for_the_model() {
    let usage = |model: &str| [(Arc::from(model), Tokens { input: 1_000_000, cache_write: 1_000_000, cached: 2_000_000, output: 500_000 })].into_iter().collect();
    let prices = Prices::read(&json!({"model": {"input": 100, "output": 100}, "model-a": {"input": 2, "output": 10, "cachedInput": 0.5}, "broken": {"input": "1"}, "": {"input": 1, "output": 1}}));
    assert_eq!(prices.cost(&usage("model-a-2027")), Some((2. + 2. + 1. + 5., true)), "the longest match prices it, cache writes as input");
    assert_eq!(prices.cost(&usage("broken")), None);
    let mut mixed: std::collections::BTreeMap<_, _> = usage("model-a");
    mixed.extend(usage("unknown"));
    assert_eq!(model::cost_text(prices.cost(&mixed)), "$10.00+");
    assert!(Prices::read(&Value::Null).is_empty());
}

#[test]
fn numbers_are_short() {
    assert_eq!([0, 999, 1000, 12_345, 999_499, 999_500, 1_250_000, 3_400_000_000].map(model::count_text), ["0", "999", "1.0K", "12K", "999K", "1.0M", "1.2M", "3.4B"]);
    assert_eq!([-3, 59, 61, 3700, 90_000].map(model::duration_text), ["0s", "59s", "1m", "1h 01m", "1d 1h"]);
}

#[cfg(unix)]
#[test]
fn the_resume_command_quotes_the_folder_of_a_log() {
    assert_eq!(resume_text("codex resume x", Path::new("/w"), true).unwrap(), "codex resume x");
    assert_eq!(resume_text("codex resume x", Path::new("/w/it's $(id)"), false).unwrap(), r"cd '/w/it'\''s $(id)' && codex resume x");
    assert_eq!(resume_text("codex resume x", Path::new("/w/a\nb"), false), None);
}

fn settle(cx: &mut VisualTestContext) {
    for _ in 0..3 {
        cx.run_until_parked();
        cx.update(|window, _| window.refresh());
    }
    cx.run_until_parked();
}

/// A window whose project has one session at work and one that is over.
fn activity<'a>(folder: &Folder, cx: &'a mut TestAppContext) -> (Entity<Workbench>, &'a mut VisualTestContext) {
    cx.executor().allow_parking();
    let root = folder.0.canonicalize().unwrap();
    let project = root.join("OzmaBot");
    let time = now() - 20;
    let name: String = project.to_string_lossy().chars().map(|letter| if letter.is_ascii_alphanumeric() { letter } else { '-' }).collect();
    write(&root.join("projects").join(name).join(format!("{CLAUDE}.jsonl")), &[
        claude(&project, time, "user", json!({"content": "Fix the login form"})),
        answer(&project, time + 1, "m1", "tool_use", tool("t0", "Write", json!({"file_path": project.join("api/auth.py")}))),
        result(&project, time + 2, "t0"),
        answer(&project, time + 3, "m2", "tool_use", tool("t1", "Bash", json!({"command": "make"}))),
    ]);
    let finished = root.join(format!("sessions/2027/01/02/rollout-{CODEX}.jsonl"));
    write(&finished, &[
        codex(time - 90_000, "session_meta", json!({"id": CODEX, "cwd": project})),
        codex(time - 90_000, "event_msg", json!({"type": "user_message", "message": "Yesterday's work"})),
    ]);
    let (workbench, cx) = window(folder, "islands", cx);
    workbench.update(cx, |workbench, _| workbench.agent_activity.directories = Some((root.join("sessions"), root.join("projects"))));
    (workbench, cx)
}

#[gpui::test]
fn the_tab_lists_the_sessions_and_reads_only_while_it_shows(cx: &mut TestAppContext) {
    let folder = Folder::new("activity-tab");
    let (workbench, cx) = activity(&folder, cx);
    assert!(workbench.read_with(cx, |workbench, _| workbench.agent_activity.board.is_none() && !workbench.agent_activity.watching), "nothing is read at startup");
    run(&workbench, SHOW, cx);
    settle(cx);
    let (now_row, session) = (format!("agent-activity-now-{CLAUDE}"), format!("agent-activity-session-{CLAUDE}"));
    assert!(shown(cx, &now_row).is_some() && shown(cx, &session).is_some());
    let old = format!("agent-activity-session-{CODEX}");
    assert!(shown(cx, &old).is_none(), "yesterday is not today");
    for selector in [&now_row, &session] {
        let row = shown(cx, selector).unwrap();
        cx.simulate_mouse_move(row.center(), None, Modifiers::none());
        cx.executor().advance_clock(Duration::from_secs(2));
        settle(cx);
        assert!(workbench.read_with(cx, |workbench, _| workbench.hovers.shown_text().is_some()), "{selector} has a hover of several lines");
    }
    let week = shown(cx, "agent-activity-week").unwrap();
    cx.simulate_click(week.center(), Modifiers::none());
    settle(cx);
    assert!(shown(cx, &old).is_some());

    workbench.read_with(cx, |workbench, _| {
        let board = workbench.agent_activity.board.as_ref().unwrap();
        assert_eq!((board.current[0].1.state, board.current[0].1.step.as_str()), (State::Working, "Bash: make"));
        assert_eq!((board.chart.len(), board.chart[6].0), (7, local_day(now())));
    });
    run(&workbench, "workbench.action.closeActiveEditor", cx);
    cx.executor().advance_clock(EVERY * 2);
    settle(cx);
    assert!(workbench.read_with(cx, |workbench, _| !workbench.agent_activity.watching && workbench.agent_activity.scanner.is_some()));
}

#[gpui::test]
fn the_keyboard_moves_over_the_rows_and_the_actions_work_on_them(cx: &mut TestAppContext) {
    let folder = Folder::new("activity-keys");
    let (workbench, cx) = activity(&folder, cx);
    run(&workbench, SHOW, cx);
    settle(cx);
    let focused = |cx: &mut VisualTestContext| workbench.read_with(cx, |workbench, _| workbench.agent_activity.focused.clone());
    assert_eq!(workbench.update_in(cx, |workbench, window, _| workbench.key_context(window).get("listFocus").cloned()), Some(json!(true)));
    run(&workbench, "list.focusDown", cx);
    assert_eq!(focused(cx), Some(RowId::Now(CLAUDE.into())));
    run(&workbench, "list.focusLast", cx);
    let row = RowId::Session(CLAUDE.into());
    assert_eq!(focused(cx), Some(row.clone()));

    workbench.update(cx, |workbench, cx| workbench.copy_activity_command(&row, cx));
    let copied = cx.read_from_clipboard().and_then(|item| item.text()).unwrap();
    assert!(copied.ends_with(&format!("claude --resume {CLAUDE}")));
    workbench.update_in(cx, |workbench, window, cx| workbench.pick_activity_file(&row, window, cx));
    workbench.read_with(cx, |workbench, _| assert_eq!(workbench.quick_inputs.current().unwrap().title.as_deref(), Some("Changed Files")));
    let target = workbench.read_with(cx, |workbench, _| workbench.activity_target(&row).unwrap());
    assert_eq!(target.files.len(), 1);
    assert_eq!(target.folder, None, "the project is open here");
}

#[gpui::test]
fn a_session_opens_in_the_agents_panel(cx: &mut TestAppContext) {
    let folder = Folder::new("activity-open");
    let (workbench, cx) = activity(&folder, cx);
    run(&workbench, SHOW, cx);
    settle(cx);
    let row = RowId::Now(CLAUDE.into());
    for _ in 0..2 {
        // A session that started in the project's folder; the panel follows its log by itself.
        workbench.update_in(cx, |workbench, window, cx| {
            let start = workbench.workspace_folders()[0].clone();
            workbench.open_provider_chat(Provider::Claude, CLAUDE, &start, Some("Fix the login form".into()), window, cx);
        });
        cx.run_until_parked();
    }
    let key = workbench.read_with(cx, |workbench, _| {
        assert!(workbench.panel_view_visible(crate::workbench::agent_chat::PANEL));
        assert!(!workbench.can_open_provider_chat(Path::new("/elsewhere")));
        workbench.activity_target(&row).unwrap().chat
    });
    assert_eq!(key, None, "a chat without a message has no row of its own");
}

#[test]
#[ignore = "reads the real logs of this machine and prints only counts"]
fn live_logs_are_understood() {
    let (codex, claude) = log_directories().expect("home");
    let folder = std::env::var_os("ACTIVITY_FOLDER").map(PathBuf::from).expect("ACTIVITY_FOLDER");
    let mut scanner = Scanner::new(codex, claude, vec![folder], "git".into());
    let started = std::time::Instant::now();
    let mut slices = 0;
    let report = loop {
        slices += 1;
        let report = scanner.refresh(SystemTime::now());
        if !report.more {
            break report;
        }
    };
    let first = started.elapsed();
    let again = std::time::Instant::now();
    scanner.refresh(SystemTime::now());
    let untitled = report.entries.iter().filter(|entry| entry.log.title.is_none()).count();
    let board = Board::new(report);
    let states: Vec<_> = board.current.iter().map(|(_, status)| status.state).collect();
    println!("{} worktrees, {} sessions, {untitled} without a title, {} subagents, {slices} slices in {first:?}, next {:?}", board.report.trees.len(), board.report.entries.len(), board.report.entries.iter().map(|entry| entry.subagents).sum::<usize>(), again.elapsed());
    println!("now {states:?}, week {:?}", board.week.agents.each_ref().map(|sum| (sum.sessions, sum.day.active, sum.day.tokens(), sum.day.files.len(), sum.day.usage.len())));
}
