use super::super::islands::tests::{Folder, run, window};
use super::*;

#[gpui::test]
fn agent_replacement_requires_confirmation_and_rejects_stale_edits(cx: &mut gpui::TestAppContext) {
    let folder = Folder::new("agent-preview");
    let (wb, cx) = window(&folder, "islands", cx);
    let path = folder.0.join("OzmaBot/api/auth.py");
    wb.update_in(cx, |wb, window, cx| {
        wb.workspace_trust.enabled = false;
        wb.open_file_in_active_group("file", path, false, window, cx);
    });
    cx.run_until_parked();
    run(&wb, "islecode.toolWindow.agents", cx);
    wb.update_in(cx, |wb, window, cx| {
        let editor = wb.editors.active_mut().unwrap();
        editor.move_to(crate::editor::Position::new(0, 0), false);
        editor.move_to(crate::editor::Position::new(0, 6), true);
        wb.attach_agent_selection(window, cx);
    });
    cx.run_until_parked();
    wb.update_in(cx, |wb, window, cx| {
        assert!(wb.agent_chat.input().value.contains("auth.py:1-1\n```\nimport\n```"));
        let chat = &mut wb.agent_chat.chats[0];
        chat.turns.push(Turn {
            answer: "Try this:\n```python\nfrom\n```".into(),
            ..Default::default()
        });
        chat.finish(Ok(None));
        wb.preview_agent_replacement(0, window, cx);
    });
    cx.run_until_parked();
    let line = |cx: &mut gpui::VisualTestContext| wb.read_with(cx, |wb, _| wb.editors.active().unwrap().document().lines[0].clone());
    assert_eq!(line(cx), "import os");
    run(&wb, "refactorPreview.discard", cx);
    assert_eq!(line(cx), "import os");
    wb.update_in(cx, |wb, window, cx| {
        wb.preview_agent_replacement(0, window, cx);
        wb.select_agent_provider(Provider::Claude);
    });
    run(&wb, "refactorPreview.apply", cx);
    assert_eq!(line(cx), "import os");
    wb.update_in(cx, |wb, window, cx| {
        wb.select_agent_provider(Provider::Codex);
        wb.preview_agent_replacement(0, window, cx);
        wb.agent_chat.active_mut().turns.clear();
    });
    run(&wb, "refactorPreview.apply", cx);
    assert_eq!(line(cx), "import os");
    wb.update_in(cx, |wb, window, cx| {
        wb.agent_chat
            .active_mut()
            .turns
            .push(exchange("again".into(), "Try this:\n```python\nfrom\n```"));
        wb.preview_agent_replacement(0, window, cx);
    });
    run(&wb, "refactorPreview.apply", cx);
    assert_eq!(line(cx), "from os");
    wb.update_in(cx, |wb, window, cx| {
        let editor = wb.editors.active_mut().unwrap();
        editor.move_to(crate::editor::Position::new(0, 0), false);
        editor.move_to(crate::editor::Position::new(0, 4), true);
        wb.preview_agent_replacement(0, window, cx);
        wb.run_on_active_editor(|editor| editor.type_text("later"), cx);
    });
    run(&wb, "refactorPreview.apply", cx);
    assert_eq!(line(cx), "later os");
}

#[test]
fn stopped_turn_is_not_replayed() {
    let mut session = Session::new(Provider::Codex);
    session.turns.push(Turn {
        question: "first".into(),
        finished: Some("answer".into()),
        complete: true,
        ..Default::default()
    });
    session.turns.push(Turn {
        question: "private".into(),
        answer: "partial".into(),
        ..Default::default()
    });
    session.job = Some(Job::new(Provider::Codex, "Working"));
    session.job.as_mut().unwrap().stop();
    session.finish(Ok(None));
    let prompt = session.prompt("next", false);
    assert!(prompt.contains("answer") && prompt.ends_with("next"));
    assert!(!prompt.contains("private") && !prompt.contains("partial"));
}

#[gpui::test]
fn agent_panel_preserves_drafts(cx: &mut gpui::TestAppContext) {
    let folder = Folder::new("agent-drafts");
    let (wb, cx) = window(&folder, "islands", cx);
    run(&wb, "islecode.toolWindow.agents", cx);
    cx.simulate_input("first");
    cx.simulate_keystrokes("shift-enter");
    cx.simulate_input("second");
    wb.update(cx, |wb, _| {
        assert!(wb.panel_view_visible(PANEL));
        assert_eq!(wb.agent_chat.input().value, "first\nsecond");
        wb.select_agent_provider(Provider::Claude);
        assert!(wb.agent_chat.input().value.is_empty());
        wb.agent_chat.input_mut().insert(None, "separate");
        wb.select_agent_provider(Provider::Codex);
        assert_eq!(wb.agent_chat.input().value, "first\nsecond");
    });
}

fn exchange(question: String, answer: &str) -> Turn {
    let mut turn = Turn {
        question: question.into(),
        answer: answer.to_owned(),
        ..Default::default()
    };
    turn.finish(true);
    turn
}

#[gpui::test]
fn switch_chat_keeps_drafts_and_renders_only_visible_turns(cx: &mut gpui::TestAppContext) {
    use super::super::islands::tests::click;
    let folder = Folder::new("agent-picker");
    let (wb, cx) = window(&folder, "islands", cx);
    run(&wb, "islecode.agents.focus", cx);
    cx.simulate_input("codex draft");
    wb.update_in(cx, |wb, window, cx| {
        wb.agent_chat.add(Provider::Claude);
        wb.selected_agent_changed(window, cx);
    });
    cx.simulate_input("claude draft");
    wb.update(cx, |wb, cx| {
        assert_eq!(wb.agent_chat.active().provider, Provider::Claude);
        let session = wb.agent_chat.active_mut();
        session.turns = (0..MAX_TURNS)
            .map(|i| exchange(format!("Row {i}"), "**Answer**\n\n```rust\nfn example() {}\n```"))
            .collect();
        wb.agent_chat.reset_view();
        cx.notify();
    });
    cx.run_until_parked();
    let count = wb.read_with(cx, |wb, _| wb.agent_chat.drawn.get());
    assert!(count > 0 && count < MAX_TURNS, "drew {count} turns");
    click("agents-new", cx);
    assert!(wb.read_with(cx, |wb, _| wb.agent_chat.input().value.is_empty()));
    run(&wb, "islecode.agents.history", cx);
    cx.simulate_input("Row 0");
    cx.simulate_keystrokes("enter");
    cx.run_until_parked();
    assert_eq!(wb.read_with(cx, |wb, _| wb.agent_chat.input().value.clone()), "claude draft");
    wb.update(cx, |wb, _| wb.select_agent_provider(Provider::Codex));
    assert_eq!(wb.read_with(cx, |wb, _| wb.agent_chat.input().value.clone()), "codex draft");
}

/// A press in the menu gives this chat to another agent, whose models then show in it.
#[gpui::test]
fn the_menu_switches_the_agent_of_the_chat_and_sets_one_up(cx: &mut gpui::TestAppContext) {
    use super::super::islands::tests::{click, set, shown};
    use agent_runtime::{Found, Generation, Model};
    let folder = Folder::new("agent-providers");
    let (wb, cx) = window(&folder, "islands", cx);
    run(&wb, "islecode.agents.focus", cx);
    cx.simulate_input("question");
    let model = |id: &str| Model { id: id.into(), name: id.to_uppercase(), description: String::new(), generation: Generation::Latest, efforts: Vec::new(), variants: Vec::new() };
    wb.update(cx, |wb, cx| {
        wb.workspace_trust.enabled = false;
        wb.agent_chat.active_mut().turns.push(exchange("Name a color".into(), "Teal"));
        wb.agent_chat.found = Some(Found { installed: vec![Provider::Codex, Provider::Claude], servers: Vec::new() });
        for (provider, id) in [(Provider::Codex, "wide"), (Provider::Claude, "opus")] {
            wb.agent_chat.models[provider as usize] = Some((wb.guest_cli(provider, cx), vec![model(id)]));
        }
        cx.notify();
    });
    cx.run_until_parked();
    let rows = |cx: &mut gpui::VisualTestContext| super::review::tests::rows(&wb, cx);
    let chat = |cx: &mut gpui::VisualTestContext| wb.read_with(cx, |wb, _| (wb.agent_chat.active().provider, wb.agent_chat.chats.len(), wb.agent_chat.input().value.clone()));
    let chats = chat(cx).1;
    click("agents-model", cx);
    assert!(rows(cx).contains(&"WIDE".to_owned()) && shown(cx, "agents-effort-0").is_some());
    click("agents-claude", cx);
    assert_eq!(chat(cx), (Provider::Claude, chats, "question".into()));
    assert!(rows(cx).contains(&"OPUS".to_owned()) && !rows(cx).contains(&"WIDE".to_owned()), "{:?}", rows(cx));
    // An agent that is not there shows the way to it, and the chat stays.
    click("agents-cursor", cx);
    assert_eq!(rows(cx), ["Install Cursor...", "Sign In..."]);
    assert!(chat(cx).0 == Provider::Claude && shown(cx, "agents-effort-0").is_none());
    click("agents-local", cx);
    assert_eq!(rows(cx), ["Get Ollama", "Get LM Studio", "Add a Server..."]);
    click("agents-codex", cx);
    super::review::tests::choose(&wb, "WIDE", cx);
    wb.read_with(cx, |wb, _| {
        assert!(wb.quick_inputs.current().is_none());
        let session = wb.agent_chat.active();
        assert_eq!((session.provider, session.model.as_deref()), (Provider::Codex, Some("wide")));
    });
    run(&wb, "islecode.agents.agent", cx);
    assert_eq!(rows(cx), ["Codex", "Claude Code", "Cursor", "Local"]);
    super::review::tests::choose(&wb, "Claude Code", cx);
    assert_eq!(chat(cx).0, Provider::Claude);
    set(&wb, CURSOR, serde_json::json!(false), cx);
    run(&wb, "islecode.agents.agent", cx);
    super::review::tests::choose(&wb, "Cursor", cx);
    assert_eq!(rows(cx), ["Turn On Cursor"]);
}

fn history(wb: &Workbench) -> Vec<String> {
    assert!(wb.agent_chat.browser.open);
    wb.agent_history_matches().into_iter().map(|row| row.title).collect()
}

#[gpui::test]
fn provider_sessions_join_the_filtered_chat_history(cx: &mut gpui::TestAppContext) {
    use super::super::islands::tests::shown;
    let folder = Folder::new("agent-history");
    let (wb, cx) = window(&folder, "islands", cx);
    let (draft, id) = wb.update_in(cx, |wb, window, cx| {
        let id = prepare_provider_history(wb, &folder);
        let draft = wb.agent_chat.active().key.clone();
        wb.agent_chat.input_mut().insert(None, "unsent");
        drop(wb.execute_command("islecode.agents.history", Vec::new(), window, cx));
        assert_eq!(history(wb), ["unsent"], "the open chats show before the logs are read");
        assert!(wb.agent_chat.browser.scan.is_some());
        assert!(wb.quick_inputs.current().is_none());
        (draft, id)
    });
    cx.run_until_parked();
    wb.read_with(cx, |wb, _| {
        assert!(wb.agent_chat.browser.scan.is_none());
        let rows = history(wb);
        assert!(rows.len() == 3 && rows[0] == "unsent" && rows.iter().any(|row| row == "maple"), "{rows:?}");
    });
    cx.simulate_input("CLAUDE orch");
    assert_eq!(wb.read_with(cx, |wb, _| history(wb)), ["orchid"]);
    cx.simulate_keystrokes("enter");
    cx.run_until_parked();
    cx.simulate_input("next");
    wb.read_with(cx, |wb, _| {
        assert!(!wb.agent_chat.browser.open);
        let session = wb.agent_chat.active();
        assert_eq!(session.provider, Provider::Claude);
        assert_eq!(session.remote.as_deref(), Some(id));
        let shared = session.shared.as_ref().unwrap();
        assert_eq!(shared.root, wb.workspace_folders()[0]);
        assert!(session.history_status().is_none() && session.available());
        shared.check(session.remote.as_deref()).unwrap();
        assert_eq!(session.turns.len(), 2);
        assert_eq!(session.turns[0].question.as_str(), "orchid");
        assert_eq!(session.turns[0].finished.as_deref(), Some("purple"));
        assert_eq!(session.turns[1].question.as_str(), "sunflower");
        assert_eq!(session.turns[1].finished.as_deref(), Some("yellow"));
        assert_eq!(session.prompt(&session.question().unwrap(), false), "next");
        assert_eq!(wb.agent_chat.find(&draft).unwrap().input.value, "unsent");
        assert!(!wb.agent_chat.save);
    });
    run(&wb, "workbench.action.toggleMaximizedPanel", cx);
    for selector in ["agents-answer-0", "agents-answer-1", "agents-submit"] {
        assert!(shown(cx, selector).is_some(), "{selector} shows");
    }
}

#[gpui::test]
fn chat_history_opens_in_the_panel_and_answers_mouse_and_keys(cx: &mut gpui::TestAppContext) {
    use super::super::islands::tests::{click, shown};
    let folder = Folder::new("agent-history-keys");
    let (wb, cx) = window(&folder, "islands", cx);
    // Low enough that the chats scroll.
    wb.update_in(cx, |wb, window, cx| wb.move_view_container(PANEL, super::super::layout::Part::Panel, window, cx));
    run(&wb, "islecode.agents.focus", cx);
    wb.update(cx, |wb, cx| {
        for i in 0..20 {
            wb.agent_chat.add(Provider::Claude);
            wb.agent_chat.active_mut().turns.push(exchange(format!("Chat {i:02}"), "answer"));
        }
        cx.notify();
    });
    cx.run_until_parked();
    click("agents-history", cx);
    assert!(shown(cx, "agents-history-search").is_some() && shown(cx, "agents-input").is_none());
    assert!(shown(cx, "agents-history-row-0").is_some());
    let offset = |cx: &mut gpui::VisualTestContext| wb.read_with(cx, |wb, _| f32::from(wb.scrollable_handle("agents-history-list").offset().y));
    cx.simulate_keystrokes("up");
    cx.run_until_parked();
    assert!(offset(cx) < 0., "the last row scrolls into view");
    cx.simulate_keystrokes("down");
    cx.run_until_parked();
    assert_eq!(offset(cx), 0., "the first row brings its heading");
    cx.simulate_keystrokes("escape");
    cx.run_until_parked();
    cx.simulate_input("draft");
    wb.read_with(cx, |wb, _| {
        assert!(!wb.agent_chat.browser.open);
        assert_eq!(wb.agent_chat.input().value, "draft", "Escape returns to the message field");
        assert_eq!(wb.agent_chat.active().label(), "Chat 19");
    });
    click("agents-history", cx);
    click("agents-history-row-1", cx);
    wb.read_with(cx, |wb, _| {
        assert!(!wb.agent_chat.browser.open);
        assert_eq!(wb.agent_chat.active().label(), "Chat 18");
    });
    click("agents-history", cx);
    click("agents-history", cx);
    assert!(shown(cx, "agents-input").is_some(), "the button closes the page too");
}

#[gpui::test]
fn chat_history_respects_project_opt_out_and_trust(cx: &mut gpui::TestAppContext) {
    use super::super::islands::tests::click;
    let folder = Folder::new("agent-history-opt-out");
    let (wb, cx) = window(&folder, "islands", cx);
    wb.update_in(cx, |wb, window, cx| {
        wb.toggle_agent_sync(window, cx);
        wb.restore_agent_sessions();
        assert!(!wb.agent_sync_enabled());
        prepare_provider_history(wb, &folder);
    });
    run(&wb, "islecode.agents.focus", cx);
    click("agents-history", cx);
    assert_eq!(wb.read_with(cx, |wb, _| history(wb)), ["Enable Provider History Sync"]);
    cx.simulate_keystrokes("enter");
    cx.run_until_parked();
    assert!(wb.read_with(cx, |wb, _| history(wb)).contains(&"maple".to_owned()));
    cx.simulate_input("maple");
    cx.simulate_keystrokes("enter");
    cx.run_until_parked();
    click("agents-history", cx);
    let private = wb.update(cx, |wb, _| {
        let s = wb.agent_chat.active();
        assert_eq!(s.provider, Provider::Codex);
        assert_eq!(s.label(), "maple");
        assert!(s.turns[0].question.contains("example.txt"));
        assert_eq!(s.turns[0].finished.as_deref(), Some("red"));
        assert!(s.shared.is_some() && s.history_status().is_none());
        assert_eq!(history(wb).iter().filter(|row| *row == "maple").count(), 1, "an open session is listed once");
        wb.agent_chat.input_view.marked = Some(0..0);
        wb.workspace_trust.enabled = true;
        wb.cancel_agent_jobs();
        assert!(history(wb).is_empty());
        assert!(wb.agent_chat.active().shared.is_none());
        wb.select_agent_provider(Provider::Codex);
        assert!(wb.agent_chat.active().shared.is_none());
        wb.agent_chat.active().key.clone()
    });
    cx.simulate_keystrokes("escape");
    run(&wb, "islecode.agents.manage", cx);
    cx.simulate_input("Close Chat");
    cx.simulate_keystrokes("enter");
    cx.run_until_parked();
    cx.simulate_keystrokes("down enter");
    cx.run_until_parked();
    wb.read_with(cx, |wb, _| {
        assert!(wb.quick_inputs.current().is_none());
        assert!(wb.agent_chat.active().shared.is_none());
        assert!(wb.agent_chat.find(&private).is_none());
    });
    run(&wb, "islecode.agents.history", cx);
    let rows = wb.read_with(cx, |wb, _| history(wb));
    assert!(!rows.iter().any(|row| row == "maple" || row == "orchid"), "{rows:?}");
}

#[gpui::test]
fn revoking_trust_ends_a_running_history_read(cx: &mut gpui::TestAppContext) {
    let folder = Folder::new("agent-history-revoked");
    let (wb, cx) = window(&folder, "islands", cx);
    wb.update_in(cx, |wb, window, cx| {
        prepare_provider_history(wb, &folder);
        drop(wb.execute_command("islecode.agents.history", Vec::new(), window, cx));
        wb.workspace_trust.enabled = true;
        wb.cancel_agent_jobs();
    });
    cx.run_until_parked();
    assert!(wb.read_with(cx, |wb, _| history(wb)).is_empty());
}

fn prepare_provider_history(wb: &mut Workbench, folder: &Folder) -> &'static str {
    use serde_json::json;
    use std::fs;

    wb.workspace_trust.enabled = false;
    let root = wb.workspace_folders().remove(0);
    let home = folder.0.canonicalize().unwrap();
    let codex = home.join("sessions");
    let claude = home.join("projects");
    let id = "12345678-1234-1234-1234-123456789abc";
    let write = |path: PathBuf, rows: &[serde_json::Value]| {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, rows.iter().map(ToString::to_string).collect::<Vec<_>>().join("\n")).unwrap();
    };
    write(
        codex.join(format!("2026/12/12/rollout-{id}.jsonl")),
        &[
            json!({"type":"session_meta","payload":{"id":id,"cwd":root}}),
            json!({"type":"event_msg","payload":{"type":"user_message","message":"# Files mentioned by the user:\nexample.txt\n\n## My request:\nmaple"}}),
            json!({"type":"event_msg","payload":{"type":"agent_message","message":"red"}}),
        ],
    );
    write(
        claude.join(format!("project/{id}.jsonl")),
        &[
            json!({"sessionId":id,"cwd":root,"type":"user","message":{"content":"orchid"}}),
            json!({"sessionId":id,"cwd":root.join("api"),"type":"progress","data":"x".repeat(1024 * 1024 + 1)}),
            json!({"sessionId":id,"cwd":root.join("api"),"type":"assistant","message":{"content":"purple","stop_reason":"end_turn"}}),
            json!({"sessionId":id,"cwd":home.join("User"),"type":"user","message":{"content":"sunflower"}}),
            json!({"sessionId":id,"cwd":home.join("User"),"type":"assistant","message":{"content":"yellow","stop_reason":"end_turn"}}),
        ],
    );
    wb.agent_chat.imports.directories = Some((codex, claude));
    id
}

#[gpui::test]
fn project_history_is_opt_in_lazy_and_never_stores_drafts(cx: &mut gpui::TestAppContext) {
    let folder = Folder::new("agent-store");
    let (wb, cx) = window(&folder, "islands", cx);
    wb.update(cx, |wb, _| {
        let storage = wb.workspace_storage.clone();
        let session = wb.agent_chat.active_mut();
        let key = session.key.clone();
        session.input.insert(None, "unfinished");
        session.turns.push(exchange("previous".into(), "response"));
        session.model = Some("sonnet".into());
        session.remote = Some("12345678-1234-1234-1234-123456789abc".into());
        wb.store_agent_sessions();
        assert_eq!(storage.lock().unwrap().items_with_prefix("islecode.agents.").count(), 0);
        wb.set_agent_history(true);
        assert!(
            !storage
                .lock()
                .unwrap()
                .items_with_prefix("islecode.agents.")
                .any(|(_, v)| v.contains("unfinished"))
        );
        wb.workspace_storage = super::super::part_grid::tests::stores().workspace;
        wb.restore_agent_sessions();
        assert!(wb.agent_chat.find(&key).is_none() && !wb.agent_chat.save);
        wb.workspace_storage = storage.clone();
        wb.restore_agent_sessions();
        assert!(wb.agent_chat.active().pending_history && wb.agent_chat.active().turns.is_empty());
        wb.load_agent_history();
        assert_eq!(wb.agent_chat.active().model.as_deref(), Some("sonnet"));
        assert_eq!(wb.agent_chat.active().prompt("next", false), "next");
        assert_eq!(wb.agent_chat.active().turns[0].finished.as_deref(), Some("response"));
        assert!(wb.agent_chat.input().value.is_empty());
        wb.set_agent_history(false);
        assert!(wb.agent_chat.active().prompt("next", false).contains("response"));
        assert_eq!(storage.lock().unwrap().items_with_prefix("islecode.agents.").count(), 0);
        let session = wb.agent_chat.active_mut();
        session.root = Some(folder.0.join("OzmaBot"));
        session.title = Some("confidential".into());
        wb.store_agent_sessions();
        let stored = storage.lock().unwrap();
        let index = stored.get("islecode.agents.v1").unwrap();
        assert!(index.contains(&key) && !index.contains("confidential") && !index.contains("previous") && !index.contains("sonnet"));
    });
}

#[gpui::test]
fn approvals_stay_with_their_worker_and_only_reads_can_be_remembered(cx: &mut gpui::TestAppContext) {
    use super::super::islands::tests::click;
    let folder = Folder::new("agent-approval");
    let (wb, cx) = window(&folder, "islands", cx);
    run(&wb, "islecode.agents.focus", cx);
    let (key, worker) = wb.update(cx, |wb, _| {
        wb.workspace_trust.enabled = false;
        let s = wb.agent_chat.active_mut();
        s.root = Some(folder.0.join("OzmaBot"));
        s.turns.push(Turn::default());
        let job = Job::new(Provider::Codex, "Running");
        let worker = job.cancel.clone();
        s.job = Some(job);
        let key = s.key.clone();
        wb.agent_chat.reset_view();
        (key, worker)
    });
    let ask = |read_only, cx: &mut gpui::VisualTestContext| {
        let (reply, rx) = std::sync::mpsc::channel();
        wb.update(cx, |wb, cx| {
            wb.agent_message(
                &key,
                &worker,
                Message::Event(Event::Approval {
                    step: agent_runtime::Step::new(agent_runtime::StepKind::Read, "file.rs"),
                    title: "Access".into(),
                    detail: "File".into(),
                    read_only,
                    reply,
                }),
                cx,
            )
        });
        cx.run_until_parked();
        rx
    };
    let first = ask(true, cx);
    click("agents-allow-reads", cx);
    assert!(first.try_recv().unwrap());
    assert!(ask(true, cx).try_recv().unwrap());
    let edit = ask(false, cx);
    assert!(edit.try_recv().is_err());
    click("agents-deny", cx);
    assert!(!edit.try_recv().unwrap());
    wb.update(cx, |wb, cx| {
        wb.select_agent_provider(Provider::Claude);
        cx.notify();
    });
    let pending = ask(false, cx);
    wb.update(cx, |wb, cx| {
        assert!(wb.agent_chat.active().job.is_none());
        wb.agent_message(&key, &Arc::default(), Message::Done(Ok(None)), cx);
        assert!(wb.agent_chat.find(&key).unwrap().job.is_some());
        wb.cancel_agent_jobs();
        assert!(!pending.try_recv().unwrap());
        assert!(worker.load(Ordering::Acquire));
        wb.agent_message(&key, &worker, Message::Done(Ok(None)), cx);
        let task = wb.agent_chat.find(&key).unwrap();
        assert!(task.unread && !task.turns[0].complete);
        assert!(wb.agent_chat.active().turns.is_empty());
    });
}

#[gpui::test]
fn snapshot_includes_unsaved_edits_and_excludes_private_diagnostics(cx: &mut gpui::TestAppContext) {
    let folder = Folder::new("agent-context");
    let (wb, cx) = window(&folder, "islands", cx);
    let root = folder.0.join("OzmaBot");
    let file = root.join("api/auth.py");
    wb.update_in(cx, |wb, window, cx| {
        wb.workspace_trust.enabled = false;
        wb.open_file_in_active_group("file", file.clone(), false, window, cx);
    });
    cx.run_until_parked();
    wb.update(cx, |wb, cx| {
        use serde_json::json;
        wb.run_on_active_editor(|editor| editor.type_text("# draft\n"), cx);
        wb.attach_agent_file(file.clone(), cx);
        wb.run_on_active_editor(|editor| editor.type_text("# later\n"), cx);
        assert!(wb.agent_file_root(&root.join(".env.production")).is_none());
        assert!(wb.agent_file_root(&folder.0.join("outside.rs")).is_none());
        let marker = |path: &Path, message: &str| {
            json!([crate::editor::uri_value("file",path),
            [{"message":message,"source":"test","severity":8,"startLineNumber":1,"startColumn":1,"endLineNumber":1,"endColumn":2}]])
        };
        wb.change_many_markers("agent-test", &json!([marker(&file, "syntax"), marker(&root.join(".env"), "excluded")]), cx);
    });
    cx.run_until_parked();
    wb.update(cx, |wb, cx| {
        let session = wb.agent_chat.active_mut();
        session.input.insert(None, "Explain");
        let snapshot = session.question().unwrap();
        assert!(
            snapshot.contains("# draft") && !snapshot.contains("# later") && !snapshot.contains("syntax"),
            "{snapshot}"
        );
        session.attach("large".into(), "0".repeat(LIMIT), Vec::new());
        assert_eq!(session.attachments.len(), 1);
        session.attachments.clear();
        assert_eq!(session.question().unwrap(), "Explain");
        wb.attach_agent_problems(cx);
    });
    cx.run_until_parked();
    wb.update(cx, |wb, _| {
        let problems = wb.agent_chat.active().question().unwrap();
        assert!(
            problems.contains("api/auth.py:1:1") && problems.contains("syntax") && !problems.contains("excluded"),
            "{problems}"
        );
        wb.workspace_trust.enabled = true;
        assert!(!wb.agent_can_run(wb.agent_chat.active()));
        wb.agent_chat.active_mut().attachments.clear();
        assert!(
            wb.agent_can_run(wb.agent_chat.active()),
            "removing a draft attachment releases its trust requirement"
        );
        assert!(wb.agent_can_run(&Session::new(Provider::Claude)));
    });
}

/// Run explicitly with both local CLIs signed in. This uses model quota and
/// synthetic files only. No provider history, source tree or automatic shell.
#[cfg(unix)]
#[gpui::test]
#[ignore = "uses the installed Codex and Claude Code CLIs and model quota"]
fn live_native_worktree_round_trip(cx: &mut gpui::TestAppContext) {
    exercise_worktrees(cx, false);
}

#[cfg(target_os = "macos")]
#[gpui::test]
#[ignore = "uses both installed agent extensions and model quota"]
fn live_extension_worktree_round_trip(cx: &mut gpui::TestAppContext) {
    exercise_worktrees(cx, true);
}

#[cfg(unix)]
fn exercise_worktrees(cx: &mut gpui::TestAppContext, bundled: bool) {
    use super::super::part_grid::tests::{open, stores};
    use crate::git_log::tests::TestRepository;
    use std::time::{Duration, Instant};
    let repo = TestRepository::new("agent-native");
    repo.commit("sample.txt", "plum\n", "fixture");
    let stores = stores();
    stores
        .workspace
        .lock()
        .unwrap()
        .set("workbench.panelpart.activepanelid", super::super::output_view::OUTPUT_VIEW_ID.into());
    let mut installed = Vec::new();
    if bundled {
        let folder = crate::home_dir().unwrap().join(".islecode/extensions");
        let index: serde_json::Value = serde_json::from_slice(&std::fs::read(folder.join("extensions.json")).unwrap()).unwrap();
        for p in [Provider::Claude, Provider::Codex] {
            let entry = index
                .as_array()
                .unwrap()
                .iter()
                .find(|e| e["identifier"]["id"] == p.extension_id())
                .expect("install official extension");
            let path = folder.join(entry["relativeLocation"].as_str().unwrap());
            assert_eq!(path.parent(), Some(folder.as_path()));
            installed.push(exthost::scan::scan_extension(&path, false).unwrap());
        }
        cx.update(|cx| {
            cx.set_global(crate::AppState {
                args: Vec::new(),
                runtime: exthost::Runtime::Bun,
                user_data: repo.sibling("data"),
                app_root: PathBuf::from(env!("VSCODE_SRC")),
                builtins: Vec::new(),
                user_extensions_folder: folder,
                shared_storage: stores.profile.clone(),
            })
        });
    }
    let (wb, cx) = open(Some(repo.root.clone()), &stores, cx);
    // CLI readers wake the GPUI test scheduler from OS threads.
    cx.executor().allow_parking();
    wb.update(cx, |wb, _| {
        wb.workspace_trust.enabled = false;
        wb.host.set_running_extensions(&installed);
        wb.extensions.extend(installed);
    });
    run(&wb, "islecode.agents.focus", cx);
    let mut tasks = Vec::new();
    for (provider, new) in [(Provider::Codex, "mango"), (Provider::Claude, "kiwi")] {
        let cli = wb.update(cx, |wb, cx| {
            wb.select_agent_provider(provider);
            wb.agent_chat.active_mut().prefer_extension = bundled;
            if bundled {
                assert!(wb.extension_action_available(actions::sidebar(provider)));
                for command in match provider {
                    Provider::Codex => ["chatgpt.addToThread", "chatgpt.addFileToThread"],
                    Provider::Claude => ["claude-vscode.insertAtMention", "claude-vscode.addToChat"],
                    Provider::Cursor | Provider::Local => unreachable!("neither has an extension"),
                } {
                    assert!(wb.extension_action_available(command), "missing extension contribution {command}");
                }
            }
            wb.agent_cli(cx)
        });
        let status = agent_runtime::provider_status(provider, cli).unwrap();
        assert_eq!(status.contains("Installed extension CLI"), bundled);
        assert!(
            status.contains("Chat · Available") && status.contains("Worktree tools · Available") && status.contains("Resume · Available"),
            "{provider:?} capabilities"
        );
        wb.update_in(cx, |wb, window, cx| {
            wb.create_agent_task(repo.root.clone(), window, cx);
        });
        cx.run_until_parked();
        let tree = wb.read_with(cx, |wb, _| wb.agent_chat.active().tree.clone().expect("registered"));
        tasks.push((tree.clone(), new));
        wb.update(cx, |wb, cx| {
            assert_eq!(wb.agent_cli(cx).prefer_extension, bundled);
            let s = wb.agent_chat.active_mut();
            assert!(!s.key.is_empty() && s.provider == provider);
            let prompt = format!(
                "First read sample.txt. Then edit it by replacing the single word with {new}, keeping the newline. \
                 End with a brief answer. Use the read and edit tools."
            );
            s.input.insert(None, &prompt);
            wb.send_agent_message(cx);
        });
    }
    let deadline = Instant::now() + Duration::from_secs(150);
    let mut approved = [0u32; 2];
    loop {
        cx.run_until_parked();
        let complete = wb.update(cx, |wb, cx| {
            let mut idle = true;
            for (i, (tree, new)) in tasks.iter().enumerate() {
                let s = wb.agent_chat.find(&tree.key).unwrap();
                if let Some(job) = &s.job {
                    idle = false;
                    if let Some(p) = &job.permission {
                        assert!(p.detail.contains("sample.txt") && (p.read_only || p.detail.contains(new)));
                        let id = p.id;
                        approved[i] += 1;
                        wb.answer_agent_permission(&tree.key, id, true, Remember::No, cx);
                    }
                } else {
                    assert!(s.turns.last().is_some_and(|t| t.complete), "{:?}: {:?}", s.provider, s.notice);
                    assert!(s.remote.is_none());
                }
            }
            idle
        });
        if complete {
            break;
        }
        assert!(Instant::now() < deadline, "native worktree round trip timed out");
        std::thread::sleep(Duration::from_millis(25));
    }
    for (i, (tree, new)) in tasks.iter().enumerate() {
        assert!(approved[i] >= 2);
        assert_eq!(std::fs::read_to_string(tree.path.join("sample.txt")).unwrap(), format!("{new}\n"));
    }
    assert_eq!(repo.read("sample.txt"), "plum\n");
    wb.update_in(cx, |wb, window, cx| wb.review_agent_task(window, cx));
    cx.run_until_parked();
    run(&wb, "refactorPreview.apply", cx);
    wb.read_with(cx, |wb, _| {
        assert_eq!(wb.editors.model("file", &repo.root.join("sample.txt")).unwrap().document().lines[0], "kiwi");
    });
    assert_eq!(repo.read("sample.txt"), "plum\n");
}

#[gpui::test]
fn copy_to_other_provider_only_attaches_the_chosen_answer(cx: &mut gpui::TestAppContext) {
    use super::super::islands::tests::click;
    let folder = Folder::new("agent-transfer");
    let (wb, cx) = window(&folder, "islands", cx);
    run(&wb, "islecode.agents.focus", cx);
    wb.update(cx, |wb, cx| {
        let s = wb.agent_chat.active_mut();
        s.turns.push(exchange("not copied".into(), "private question"));
        s.turns.push(exchange("context".into(), "**answer**"));
        s.input.insert(None, "unsent");
        wb.agent_chat.reset_view();
        cx.notify();
    });
    cx.run_until_parked();
    click("agents-answer-1", cx);
    assert_eq!(
        wb.read_with(cx, |wb, _| wb.agent_chat.active().detail.as_ref().unwrap().text.to_string()),
        "**answer**"
    );
    click("agents-back", cx);
    run(&wb, "islecode.agents.transfer", cx);
    wb.update(cx, |wb, _| {
        let s = wb.agent_chat.active();
        assert_eq!(s.provider, Provider::Claude);
        assert!(s.remote.is_none() && s.turns.is_empty() && s.job.is_none() && s.root.is_none());
        assert_eq!(s.attachments.len(), 1);
        assert_eq!(s.attachments[0].text.as_ref(), "**answer**");
        assert!(s.question().is_err());
        assert_eq!(wb.agent_chat.chats[1].input.value, "unsent");
    });
}

#[gpui::test]
fn terminal_command_snapshots_the_selection_and_never_the_command_line(cx: &mut gpui::TestAppContext) {
    use crate::terminal::{FinishedCommand, ShellLaunchConfig, TerminalInstance, colors::TerminalColors};
    let folder = Folder::new("agent-terminal");
    let (wb, cx) = window(&folder, "islands", cx);
    wb.update(cx, |wb, _| {
        wb.workspace_trust.enabled = false;
        let launch = ShellLaunchConfig {
            extension_pty: true,
            ..Default::default()
        };
        let id = wb.terminal_view.reserve_id();
        let (mut terminal, _) = TerminalInstance::new(id, launch, 80, 24, wb.terminal_config());
        terminal.process(b"selected text", &TerminalColors::new(&wb.theme));
        terminal.select_all();
        terminal.commands.push(FinishedCommand {
            command: "npm run build".into(),
            output: "\u{1b}[31moutput\u{1b}[0m\r\n".into(),
            exit_code: Some(7),
            ..Default::default()
        });
        // Use an in-memory PTY fixture without spawning a shell.
        terminal.launch.extension_pty = false;
        wb.terminal_view.instances.push(terminal);
        wb.terminal_view.add_group(id);
    });
    run(&wb, "islecode.agents.terminal", cx);
    wb.update(cx, |wb, cx| {
        wb.attach_terminal(false, cx);
        let session = wb.agent_chat.active_mut();
        session.input.insert(None, "Explain");
        let question = session.question().unwrap();
        assert!(
            question.contains("Terminal Selection\nselected text") && question.contains("Terminal Output: npm run build (exit 7)\noutput") && !question.contains('\u{1b}'),
            "{question}"
        );
        assert!(session.job.is_none());
    });
}

#[gpui::test]
fn stop_one_request_does_not_drop_another_sessions_response(cx: &mut gpui::TestAppContext) {
    let folder = Folder::new("agent-two");
    let (wb, cx) = window(&folder, "islands", cx);
    wb.update(cx, |wb, cx| {
        let start = |s: &mut Session| {
            let job = Job::new(Provider::Codex, "running");
            let token = job.cancel.clone();
            s.turns.push(Turn::default());
            s.job = Some(job);
            (s.key.clone(), token)
        };
        let (first, a) = start(wb.agent_chat.active_mut());
        wb.agent_chat.add(Provider::Claude);
        wb.agent_chat.active_mut().share(folder.0.clone());
        let (second, b) = start(wb.agent_chat.active_mut());
        wb.agent_chat.reset_view();
        wb.agent_message(&first, &a, Message::Event(Event::Text("result for A".into())), cx);
        wb.stop_active_agent(cx);
        assert!(!a.load(Ordering::Acquire) && b.load(Ordering::Acquire));
        let shared_id = "12345678-1234-1234-1234-123456789def";
        wb.agent_message(&second, &b, Message::Event(Event::SharedId(shared_id.into())), cx);
        wb.agent_message(&second, &b, Message::Event(Event::Text("late for B".into())), cx);
        wb.agent_message(&first, &a, Message::Done(Ok(Some("12345678-1234-1234-1234-123456789abc".to_owned()))), cx);
        wb.agent_message(&second, &b, Message::Done(Ok(None)), cx);
        let stopped = wb.agent_chat.active();
        assert_eq!(stopped.remote.as_deref(), Some(shared_id));
        assert!(!stopped.turns[0].complete && stopped.turns[0].finished.as_deref() == Some(""));
        let completed = wb.agent_chat.find(&first).unwrap();
        assert!(completed.unread && completed.turns[0].complete);
        assert_eq!(completed.turns[0].finished.as_deref(), Some("result for A"));
        assert_eq!(completed.prompt("continue", false), "continue");
    });
}

#[cfg(unix)]
#[gpui::test]
fn review_refuses_a_changed_worktree_and_releases_its_guard(cx: &mut gpui::TestAppContext) {
    use super::super::part_grid::tests::{open, stores};
    use crate::git_log::tests::TestRepository;
    let repo = TestRepository::new("agent-guard");
    repo.commit("sample.txt", "original\n", "base");
    let tree = Tree::create(&repo.root, &new_key()).unwrap();
    std::fs::write(tree.path.join("sample.txt"), "proposed\n").unwrap();
    let stores = stores();
    stores
        .workspace
        .lock()
        .unwrap()
        .set("workbench.panelpart.activepanelid", super::super::output_view::OUTPUT_VIEW_ID.into());
    let (wb, cx) = open(Some(repo.root.clone()), &stores, cx);
    wb.update_in(cx, |wb, window, cx| {
        wb.workspace_trust.enabled = false;
        let s = wb.agent_chat.active_mut();
        s.root = Some(repo.root.clone());
        s.key = tree.key.clone();
        s.tree = Some(tree.clone());
        wb.review_agent_task(window, cx);
    });
    cx.run_until_parked();
    assert!(wb.read_with(cx, |wb, _| wb.agent_chat.active().reviewing()));
    std::fs::write(tree.path.join("sample.txt"), "changed\n").unwrap();
    run(&wb, "refactorPreview.apply", cx);
    wb.read_with(cx, |wb, _| {
        assert!(wb.agent_chat.active().available());
        assert!(wb.editors.model("file", &repo.root.join("sample.txt")).is_none_or(|model| !model.is_dirty()));
    });
    assert_eq!(repo.read("sample.txt"), "original\n");
}

#[gpui::test]
fn removal_observes_a_worktree_open_in_another_window(cx: &mut gpui::TestAppContext) {
    let other = Folder::new("agent-other");
    let (other_wb, _) = window(&other, "islands", cx);
    let owner = Folder::new("agent-owner");
    let (owner_wb, cx) = window(&owner, "islands", cx);
    let mut tree = Tree {
        root: owner.0.join("OzmaBot"),
        path: other.0.join("OzmaBot"),
        key: new_key(),
        base: "0".repeat(40),
    };
    owner_wb.update_in(cx, |wb, window, cx| {
        assert!(wb.agent_tree_open_elsewhere(&tree, window, cx));
        tree.path = other.0.join("not-open");
        assert!(!wb.agent_tree_open_elsewhere(&tree, window, cx));
    });
    drop(other_wb);
}

#[gpui::test]
fn multi_root_sessions_keep_task_links_and_load_only_submitted_context(cx: &mut gpui::TestAppContext) {
    let folder = Folder::new("multi-root-agents");
    let (wb, cx) = window(&folder, "islands", cx);
    wb.update(cx, |wb, _| {
        let roots = (0..100).map(|i| folder.0.join(format!("{i}-{}", "r".repeat(90)))).collect::<Vec<_>>();
        for i in 0..MAX_CHATS {
            if i > 0 {
                assert!(wb.agent_chat.add(Provider::Codex));
            }
            let session = wb.agent_chat.active_mut();
            session.turns.push(exchange("review".into(), "done"));
            session.attach("Output".into(), "excerpt".into(), roots.clone());
            session.submit_context();
            session.attach("Draft".into(), "private".into(), vec![folder.0.join("unsent")]);
            session.root = Some(folder.0.clone());
        }
        let task = wb.agent_chat.active().key.clone();
        wb.set_agent_history(true);
        wb.restore_agent_sessions();
        assert_eq!(wb.agent_chat.chats.len(), MAX_CHATS);
        assert_eq!(wb.agent_chat.active().key, task);
        assert_eq!(wb.agent_chat.active().root, Some(folder.0.clone()));
        assert!(wb.agent_chat.active().context_roots.is_empty());
        wb.load_agent_history();
        let session = wb.agent_chat.active();
        assert_eq!(session.context_roots.len(), roots.len());
        assert!(roots.iter().all(|r| session.context_roots.contains(r)));
        assert_eq!(session.turns.len(), 1);
    });
}

#[gpui::test]
fn disabling_an_agent_extension_revokes_its_actions_and_worker(cx: &mut gpui::TestAppContext) {
    let folder = Folder::new("agent-registry");
    let (wb, cx) = window(&folder, "islands", cx);
    wb.update(cx, |wb, cx| {
        let id = "chatgpt.addToThread";
        let path = folder.0.join("openai.chatgpt-test");
        let session = wb.agent_chat.active_mut();
        let mut job = Job::new(Provider::Codex, "Test request");
        let extension = ExtensionLaunch::new(path.clone());
        assert!(extension.claim());
        job.extension = Some(extension);
        let token = job.cancel.clone();
        session.job = Some(job);
        session.approved_extension = Some(path.clone());
        let mut ext = exthost::scan::ScannedExtension {
            id: "other.provider".into(),
            location: path,
            description: Arc::new(serde_json::json!({"main":"main.js","contributes":{"commands":[{"command":id,"title":"Add to Thread"}]}})),
        };
        wb.host.activation_events.insert(format!("onCommand:{id}"));
        wb.extensions.push(ext.clone());
        assert!(!wb.extension_action_available(id));
        ext.id = Provider::Codex.extension_id().into();
        wb.set_running_extensions(vec![ext], cx);
        assert!(wb.extension_action_available(id));
        assert!(!token.load(Ordering::Acquire));
        assert!(wb.agent_chat.add(Provider::Claude));
        let mut pending = Job::new(Provider::Codex, "Resolving default CLI");
        let candidate = ExtensionLaunch::new(folder.0.join("anthropic.claude-code-test"));
        pending.extension = Some(candidate.clone());
        wb.agent_chat.active_mut().job = Some(pending);
        wb.set_running_extensions(Vec::new(), cx);
        assert!(!candidate.claim(), "a revoked package cannot start after repository preparation");
        assert!(token.load(Ordering::Acquire));
        assert!(!wb.agent_chat.active().stopped());
        wb.select_agent_provider(Provider::Codex);
        assert!(wb.agent_chat.active().approved_extension.is_none());
        assert!(!wb.extension_action_available(id));
    });
}

#[gpui::test]
fn inline_context_follows_clear_undo_redo_and_new_edits(cx: &mut gpui::TestAppContext) {
    let folder = Folder::new("draft-undo");
    let (wb, cx) = window(&folder, "islands", cx);
    wb.update_in(cx, |wb, window, cx| {
        let root = folder.0.join("removed");
        wb.agent_chat.active_mut().insert_selection("from editor", vec![root.clone()]);
        let mut step = |edit: fn(&mut InputBox), guarded: bool| {
            wb.edit_input_box(InputId::AgentChat, window, cx, edit);
            assert_eq!(!wb.agent_can_run(wb.agent_chat.active()), guarded);
        };
        step(
            |input| {
                input.select_all();
                input.insert(None, "");
            },
            false,
        );
        step(|input| input.undo(false), true);
        step(|input| input.undo(true), false);
        step(|input| input.insert(None, "new prompt"), false);
        step(|input| input.undo(false), false);
        step(|input| input.undo(false), true);
        step(|input| input.undo(false), false);
        step(|input| input.insert(None, "new branch"), false);
        let session = wb.agent_chat.active_mut();
        session.submit_context();
        assert!(session.context_roots.is_empty());
    });
}

#[cfg(unix)]
#[gpui::test]
#[ignore = "requires signed-in CLIs, synthetic image and model quota"]
fn live_team_and_image_transport(cx: &mut gpui::TestAppContext) {
    use std::time::{Duration, Instant};
    let folder = Folder::new("agents-image");
    let (wb, cx) = window(&folder, "islands", cx);
    cx.executor().allow_parking();
    run(&wb, "islecode.agents.focus", cx);
    let mut png = std::io::Cursor::new(Vec::new());
    image::DynamicImage::ImageRgb8(image::RgbImage::from_pixel(120, 120, image::Rgb([0, 0, 255])))
        .write_to(&mut png, image::ImageFormat::Png)
        .unwrap();
    let image = media::read(png.into_inner()).unwrap();
    for provider in [Provider::Codex, Provider::Claude] {
        let team = provider == Provider::Codex;
        wb.update(cx, |wb, cx| {
            wb.workspace_trust.enabled = false;
            wb.select_agent_provider(provider);
            let s = wb.agent_chat.active_mut();
            s.attachments.push(ContextItem {
                path: None,
                label: "Sample".into(),
                text: "[Image]".into(),
                image: Some(image.clone()),
                roots: vec![],
            });
            s.input.insert(
                None,
                "In your final response name the dominant color of the attached image in English, one word only.",
            );
            wb.submit_agent_request(team, false, cx);
        });
        let start = Instant::now();
        loop {
            cx.run_until_parked();
            if wb.read_with(cx, |wb, _| wb.agent_chat.active().job.is_none()) {
                break;
            }
            assert!(start.elapsed() < Duration::from_secs(150));
            std::thread::sleep(Duration::from_millis(20));
        }
        wb.read_with(cx, |wb, _| {
            let s = wb.agent_chat.active();
            let turn = s.turns.last().unwrap();
            assert!(turn.complete, "{provider:?}: {:?}", s.notice);
            assert!(turn.finished.as_ref().unwrap().to_lowercase().contains("blue"), "{provider:?} missing image");
            assert_eq!(turn.trail.entries.iter().filter(|entry| entry.step.kind == agent_runtime::StepKind::Peer).count(), if team { 2 } else { 0 });
            assert!(s.remote.is_none() && s.attachments.is_empty());
        });
    }
}

#[gpui::test]
fn peer_shutdown_after_review_keeps_the_lead_running(cx: &mut gpui::TestAppContext) {
    let folder = Folder::new("agent-peer");
    let (wb, cx) = window(&folder, "islands", cx);
    wb.update(cx, |wb, cx| {
        let peer = ExtensionLaunch::new(folder.0.join("reviewer"));
        assert!(peer.claim());
        let mut job = Job::new(Provider::Codex, "Review");
        job.peer = Some(peer);
        let token = job.cancel.clone();
        let s = wb.agent_chat.active_mut();
        let key = s.key.clone();
        s.job = Some(job);
        s.turns.push(Turn::default());
        wb.agent_message(&key, &token, Message::Event(Event::CliOrigin(agent_runtime::Origin::Standalone(0))), cx);
        wb.agent_chat.extensions_changed(&[]);
        assert!(!token.load(Ordering::Acquire));
    });
}

// A shared chat resumes in the folder its CLI started in, which may be inside a workspace folder.
#[gpui::test]
fn a_folder_inside_a_trusted_workspace_folder_is_an_agent_root(cx: &mut gpui::TestAppContext) {
    let folder = Folder::new("agent-subfolder-root");
    let (wb, cx) = window(&folder, "islands", cx);
    wb.update(cx, |wb, _| {
        wb.workspace_trust.enabled = false;
        let root = wb.workspace_folders()[0].clone();
        let mut sibling = root.clone().into_os_string();
        sibling.push("-other");
        assert!(wb.agent_root_trusted(&root));
        assert!(wb.agent_root_trusted(&root.join("OzmaBot")));
        assert!(!wb.agent_root_trusted(&root.join("OzmaBot/../..")));
        assert!(!wb.agent_root_trusted(root.parent().unwrap()));
        assert!(!wb.agent_root_trusted(Path::new(&sibling)));
        wb.workspace_trust.enabled = true;
        assert!(!wb.agent_root_trusted(&root.join("OzmaBot")), "an untrusted workspace trusts none of its folders");
    });
}

fn drop_files(paths: &[PathBuf], position: gpui::Point<gpui::Pixels>, cx: &mut gpui::VisualTestContext) {
    let paths = gpui::ExternalPaths(paths.iter().cloned().collect());
    cx.simulate_event(gpui::FileDropEvent::Entered { position, paths });
    cx.simulate_event(gpui::FileDropEvent::Pending { position });
    cx.simulate_event(gpui::FileDropEvent::Submit { position });
    cx.run_until_parked();
}

/// Dropped on the messages an image is attached and another file is a chip whose path alone is sent.
#[gpui::test]
fn files_dropped_on_the_chat_are_images_or_paths(cx: &mut gpui::TestAppContext) {
    use super::super::islands::tests::shown;
    let folder = Folder::new("agent-drop");
    let (wb, cx) = window(&folder, "islands", cx);
    wb.update(cx, |wb, _| wb.workspace_trust.enabled = false);
    run(&wb, "islecode.toolWindow.agents", cx);
    let (picture, broken, notes) = (folder.0.join("Shot.PNG"), folder.0.join("broken.png"), folder.0.join("my notes.txt"));
    image::DynamicImage::new_rgb8(8, 8).save_with_format(&picture, image::ImageFormat::Png).unwrap();
    std::fs::write(&broken, "text").unwrap();
    std::fs::write(&notes, "the contents stay on disk").unwrap();
    let panel = shown(cx, "agents-panel").unwrap();
    drop_files(&[notes.clone(), broken, picture, folder.0.join("OzmaBot")], panel.center(), cx);
    wb.update_in(cx, |wb, window, _| {
        assert!(wb.agent_chat.input_focus.is_focused(window));
        let session = wb.agent_chat.active_mut();
        let items: Vec<_> = session.attachments.iter().map(|item| (item.label.as_str(), item.path, item.image.is_some())).collect();
        assert_eq!(items, [("my notes.txt", Some(PathKind::File), false), ("OzmaBot", Some(PathKind::Folder), false), ("Image · Shot.PNG", None, true)]);
        assert!(session.notice.is_some(), "the broken image says why it is missing");
        assert_eq!(session.input.value, "");
        session.input.set_value("Look".into());
        let question = session.question().unwrap();
        assert!(question.contains(&format!("Attached file: {}", notes.display())) && question.contains("Attached folder: "));
        assert!(!question.contains("the contents"));
        // A worktree task reads its own copy.
        session.root = Some(folder.0.clone());
        session.attachments.clear();
        session.attach_path(&notes, PathKind::File);
        assert_eq!(&*session.attachments[0].text, "my notes.txt");
        session.root = None;
    });
}

/// Dropped on the message field every file, an image too, is its path at the caret; the selection stays.
#[gpui::test]
fn files_dropped_on_the_message_field_type_their_paths_at_the_caret(cx: &mut gpui::TestAppContext) {
    use super::super::islands::tests::shown;
    let folder = Folder::new("agent-field-drop");
    let (wb, cx) = window(&folder, "islands", cx);
    wb.update(cx, |wb, _| wb.workspace_trust.enabled = false);
    run(&wb, "islecode.toolWindow.agents", cx);
    wb.update(cx, |wb, cx| {
        let input = wb.agent_chat.input_mut();
        input.set_value("see then go".into());
        input.select(0, 3);
        cx.notify();
    });
    cx.run_until_parked();
    let field = shown(cx, "agents-input").unwrap();
    drop_files(&["/tmp/a.png".into(), "/tmp/my file.rs".into()], field.center(), cx);
    let value = |cx: &mut gpui::VisualTestContext| wb.read_with(cx, |wb, _| wb.agent_chat.input().value.clone());
    assert_eq!(value(cx), "see /tmp/a.png \"/tmp/my file.rs\" then go");
    assert!(wb.read_with(cx, |wb, _| wb.agent_chat.active().attachments.is_empty()));
    wb.update(cx, |wb, _| wb.agent_chat.edit_input(|input| input.undo(false)));
    assert_eq!(value(cx), "see then go");
}

/// A dropped image inside the project keeps the picker's rules: no private path and no link. A link is refused anywhere.
#[cfg(unix)]
#[gpui::test]
fn dropped_images_keep_the_rules_of_the_project(cx: &mut gpui::TestAppContext) {
    use super::super::islands::tests::shown;
    let folder = Folder::new("agent-drop-rules");
    let (wb, cx) = window(&folder, "islands", cx);
    wb.update(cx, |wb, _| wb.workspace_trust.enabled = false);
    run(&wb, "islecode.toolWindow.agents", cx);
    let project = folder.0.join("OzmaBot");
    let picture = |path: &Path| image::DynamicImage::new_rgb8(8, 8).save(path).unwrap();
    let outside = folder.0.join("private.png");
    picture(&outside);
    std::fs::create_dir(project.join(".secret")).unwrap();
    picture(&project.join(".secret/shot.png"));
    let links = [project.join("logo.png"), folder.0.join("link.png")];
    links.iter().for_each(|link| std::os::unix::fs::symlink(&outside, link).unwrap());
    let panel = shown(cx, "agents-panel").unwrap();
    for refused in [project.join(".secret/shot.png"), links[0].clone(), links[1].clone()] {
        drop_files(&[refused.clone()], panel.center(), cx);
        wb.update(cx, |wb, _| {
            let session = wb.agent_chat.active_mut();
            assert!(session.attachments.is_empty(), "{}", refused.display());
            assert!(session.notice.take().is_some());
        });
    }
}

#[gpui::test]
fn the_transcript_puts_the_user_at_the_right_with_what_was_sent(cx: &mut gpui::TestAppContext) {
    use super::super::islands::tests::{click, shown};
    let folder = Folder::new("agent-bubbles");
    let (wb, cx) = window(&folder, "islands", cx);
    run(&wb, "islecode.agents.focus", cx);
    let mut png = std::io::Cursor::new(Vec::new());
    image::DynamicImage::new_rgb8(720, 360).write_to(&mut png, image::ImageFormat::Png).unwrap();
    let picture = media::read(png.into_inner()).unwrap();
    wb.update(cx, |wb, cx| {
        let session = wb.agent_chat.active_mut();
        session.input.set_value("Look".into());
        session.attach("Terminal · zsh".into(), "error: 1".into(), vec![]);
        session.attach("Clipboard Image".into(), "[image]".into(), vec![]);
        session.attachments[1].image = Some(picture);
        let (question, sending) = session.compose().unwrap();
        session.submit_context();
        session.input = InputBox::default();
        session.turns = vec![Turn { sending, ..exchange(question, "A long answer") }];
        let notification = "<task-notification>done</task-notification>";
        session.turns.push(Turn { sending: message::Sending::of_log(Provider::Claude, notification, &[]), ..exchange(notification.into(), "Noted") });
        wb.agent_chat.reset_view();
        cx.notify();
    });
    cx.run_until_parked();
    let show_turn = |item_ix, cx: &mut gpui::VisualTestContext| {
        wb.update(cx, |wb, cx| {
            wb.agent_chat.list.scroll_to(gpui::ListOffset { item_ix, offset_in_item: px(0.) });
            cx.notify();
        });
        cx.run_until_parked();
    };
    show_turn(0, cx);
    let list = wb.read_with(cx, |wb, _| wb.agent_chat.list.viewport_bounds());
    let bubble = shown(cx, "agents-question-0").expect("the words have a bubble");
    assert!(list.right() - bubble.right() <= px(16.) && bubble.left() > list.center().x, "a short message hugs the right edge");
    let [text, image] = ["agents-sent-0-0", "agents-sent-0-1"].map(|id| shown(cx, id).unwrap_or_else(|| panic!("{id}")));
    assert!(text.bottom() <= bubble.top() && image.right() <= list.right());
    assert_eq!((image.size.width - px(2.), image.size.height - px(2.)), (px(180.), px(90.)), "the thumbnail keeps the picture's shape");
    show_turn(1, cx);
    assert!(shown(cx, "agents-question-1").is_none() && shown(cx, "agents-automatic-1").is_some(), "the CLI's own message is no bubble");

    show_turn(0, cx);
    click("agents-sent-0-0", cx);
    let detail = |cx: &mut gpui::VisualTestContext| {
        wb.update(cx, |wb, cx| {
            cx.notify();
            wb.agent_chat.active_mut().detail.take().map(|detail| (detail.label, detail.text.to_string(), detail.image.is_some()))
        })
    };
    assert_eq!(detail(cx), Some(("Terminal · zsh".into(), "error: 1".into(), false)));
    show_turn(0, cx);
    click("agents-sent-0-1", cx);
    assert_eq!(detail(cx), Some(("Clipboard Image".into(), "[image]".into(), true)));
}
