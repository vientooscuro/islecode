use std::sync::{Arc, Mutex};

use gpui::{Entity, TestAppContext, VisualTestContext};
use serde_json::{Value, json};
use storage::Storage;

use super::super::super::Workbench;
use super::super::super::islands::tests::{Folder, click, run, shown, window};
use super::*;
use crate::markers::{ERROR, WARNING};
use crate::menus::MenuAction;
use crate::testing::{ResultState, TestResult};

/// What the active chat got: its attachments and its draft.
fn handed(workbench: &Entity<Workbench>, cx: &mut VisualTestContext) -> (Vec<(String, String)>, String) {
    cx.run_until_parked();
    workbench.read_with(cx, |workbench, _| workbench.handed_over())
}

fn one(workbench: &Entity<Workbench>, cx: &mut VisualTestContext) -> (String, String, String) {
    let (mut items, draft) = handed(workbench, cx);
    assert_eq!(items.len(), 1, "{items:?}");
    let (label, text) = items.remove(0);
    (label, text, draft)
}

fn notices(workbench: &Entity<Workbench>, cx: &mut VisualTestContext) -> Vec<String> {
    cx.run_until_parked();
    workbench.read_with(cx, |workbench, _| workbench.notifications.model.items.iter().map(|item| item.message.raw.clone()).collect())
}

fn send(workbench: &Entity<Workbench>, command: &str, args: Vec<Value>, cx: &mut VisualTestContext) {
    workbench.update_in(cx, |workbench, window, cx| drop(workbench.execute_command(command, args, window, cx)));
    cx.run_until_parked();
}

fn titles(actions: &[MenuAction]) -> Vec<&str> {
    actions.iter().filter_map(|action| if let MenuAction::Command { title, .. } = action { Some(title.as_str()) } else { None }).collect()
}

fn menu(workbench: &Entity<Workbench>, cx: &mut VisualTestContext) -> Vec<String> {
    workbench.read_with(cx, |workbench, _| titles(&workbench.context_menu.as_ref().expect("a menu is open").levels[0].actions).into_iter().map(str::to_owned).collect())
}

fn untrust(workbench: &Entity<Workbench>, cx: &mut VisualTestContext) {
    workbench.update(cx, |workbench, _| {
        let startup = crate::workspace_trust::Startup { enabled: true, workspace: workbench.workspace(), empty_window_trusted: false, workspace_storage: &mut Storage::in_memory(), user_data: Path::new("/nowhere") };
        workbench.workspace_trust = crate::workspace_trust::WorkspaceTrust::new(Arc::new(Mutex::new(Storage::in_memory())), startup);
        assert!(!workbench.workspace_trust.is_trusted());
    });
}

fn result(id: &str, failed: &[&str]) -> TestResult {
    let mut result = TestResult::new(id.into(), json!({}));
    result.add_task(&json!({ "id": "t", "name": "pytest", "ctrlId": "py", "running": false }));
    for name in ["one", "two", "three"] {
        let test = format!("py\0{name}");
        result.add_chain(&[json!({ "extId": "py", "label": "Python" }), json!({ "extId": test, "label": name })]);
        let state = if failed.contains(&name) { ResultState::Failed } else { ResultState::Passed };
        result.append_message(&test, "t", json!({ "type": 0, "message": format!("{name} broke") }));
        result.update_state(&test, "t", state, None);
    }
    result
}

#[gpui::test]
fn the_failures_of_the_last_run_go_together_and_a_row_goes_alone(cx: &mut TestAppContext) {
    let folder = Folder::new("send-tests");
    let (workbench, cx) = window(&folder, "islands", cx);
    run(&workbench, TESTS_COMMAND, cx);
    assert_eq!(notices(&workbench, cx), ["No test has run yet."]);
    workbench.update(cx, |workbench, _| workbench.testing.results = vec![result("new", &["one", "two"]), result("old", &["three"])]);
    run(&workbench, TESTS_COMMAND, cx);
    let (label, text, draft) = one(&workbench, cx);
    assert_eq!((label.as_str(), draft.as_str()), ("Failed Tests (2)", "Why do these tests fail? Look for a common cause first and suggest a fix."));
    assert!(text.contains("one broke") && text.contains("two broke") && !text.contains("three broke"));

    send(&workbench, TESTS_COMMAND, tests_argument("old", Some(0), Some("py\0three"), Some(0)), cx);
    let (items, kept) = handed(&workbench, cx);
    assert_eq!((items[1].0.as_str(), kept), ("Failed Test: three", draft), "the next one goes to the same chat and leaves the draft");
    // A test of the Test Explorer, by its newest run.
    send(&workbench, TESTS_COMMAND, vec![json!({ "tests": [{ "item": { "extId": "py\0two" } }] })], cx);
    assert_eq!(handed(&workbench, cx).0[2].0, "Failed Test: two");
    send(&workbench, TESTS_COMMAND, vec![json!({ "tests": [{ "item": { "extId": "py\0three" } }] })], cx);
    assert_eq!(notices(&workbench, cx).len(), 2, "three passed in its newest run");
}

fn problem(workbench: &Entity<Workbench>, file: &str, markers: &[(u8, usize, &str)], folder: &Folder, cx: &mut VisualTestContext) {
    let path = folder.0.join("OzmaBot").join(file);
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    if !path.exists() {
        std::fs::write(&path, "first\nsecond\nTOKEN=0123456789abcdef\nfourth\n").unwrap();
    }
    let markers: Vec<Value> = markers.iter().map(|(severity, line, message)| json!({ "severity": severity, "message": message, "source": "py", "startLineNumber": line, "startColumn": 1, "endLineNumber": line, "endColumn": 3 })).collect();
    workbench.update(cx, |workbench, cx| {
        workbench.diagnostics.service.change_one("test", &crate::editor::uri_string("file", &path), &markers, false);
        cx.notify();
    });
}

#[gpui::test]
fn the_shown_problems_go_with_their_code_and_private_files_stay(cx: &mut TestAppContext) {
    let folder = Folder::new("send-problems");
    let (workbench, cx) = window(&folder, "islands", cx);
    problem(&workbench, "secrets.env", &[(ERROR, 1, "bad key")], &folder, cx);
    run(&workbench, PROBLEMS_COMMAND, cx);
    assert_eq!(notices(&workbench, cx), ["The problems are in private files, which are not sent to agents."]);
    assert!(handed(&workbench, cx).0.is_empty());

    problem(&workbench, "api/auth.py", &[(WARNING, 1, "unused import"), (ERROR, 3, "no such name")], &folder, cx);
    problem(&workbench, "new.py", &[(ERROR, 2, "odd second")], &folder, cx);
    run(&workbench, "workbench.actions.view.problems", cx);
    click(PROBLEMS_COMMAND, cx);
    let (label, text, _) = one(&workbench, cx);
    assert_eq!(label, "Problems (3)");
    for part in ["api/auth.py:3:1 error: no such name", "> 3 | name = os.name", "> 1 | import os", "new.py:2:1 error: odd second", "> 2 | second", "1 problem of private files is left out"] {
        assert!(text.contains(part), "{part:?} in {text}");
    }
    assert!(!text.contains("bad key") && !text.contains("0123456789abcdef"));
}

#[gpui::test]
fn the_filter_of_the_view_decides_what_goes(cx: &mut TestAppContext) {
    let folder = Folder::new("send-filtered");
    let (workbench, cx) = window(&folder, "islands", cx);
    problem(&workbench, "api/auth.py", &[(WARNING, 1, "unused import"), (ERROR, 3, "no such name")], &folder, cx);
    run(&workbench, "workbench.actions.workbench.panel.markers.view.toggleWarnings", cx);
    run(&workbench, PROBLEMS_COMMAND, cx);
    let (label, text, draft) = one(&workbench, cx);
    assert_eq!((label.as_str(), draft.as_str()), ("Problem: auth.py:3", "Explain this problem and suggest a fix."));
    assert!(!text.contains("unused import"));
}

#[gpui::test]
fn a_row_and_the_cursor_send_one_problem(cx: &mut TestAppContext) {
    let folder = Folder::new("send-row");
    let (workbench, cx) = window(&folder, "islands", cx);
    problem(&workbench, "api/auth.py", &[(WARNING, 1, "unused import"), (ERROR, 3, "no such name")], &folder, cx);
    run(&workbench, "workbench.actions.view.problems", cx);
    let row = shown(cx, "problems-marker-0").expect("the error is the first row");
    cx.simulate_mouse_move(row.center(), None, gpui::Modifiers::none());
    cx.run_until_parked();
    let button = cx.all_debug_bounds().into_iter().find(|(name, _)| name.starts_with("agent-problems-marker-") && name.ends_with("-0")).expect("the row has a button").1;
    cx.simulate_click(button.center(), gpui::Modifiers::none());
    assert_eq!(one(&workbench, cx).0, "Problem: auth.py:3");

    let path = folder.0.join("OzmaBot/api/auth.py");
    workbench.update_in(cx, |workbench, window, cx| workbench.open_file(path, true, window, cx));
    cx.run_until_parked();
    let has = |cx: &mut VisualTestContext| {
        run(&workbench, "editor.action.showContextMenu", cx);
        let menu = menu(&workbench, cx);
        workbench.update_in(cx, |workbench, window, cx| workbench.hide_context_menu(window, cx));
        menu.iter().any(|title| title == LABEL)
    };
    assert!(has(cx), "the first line has a warning");
    run(&workbench, EDITOR_PROBLEM, cx);
    assert_eq!(handed(&workbench, cx).0[1].0, "Problem: auth.py:1");
    workbench.update(cx, |workbench, _| workbench.editors.active_mut().unwrap().move_to(crate::editor::Position::new(1, 0), false));
    assert!(!has(cx), "the second line has none");
    run(&workbench, EDITOR_PROBLEM, cx);
    assert_eq!(notices(&workbench, cx), ["There is no problem at the cursor."]);
}

#[gpui::test]
fn an_untrusted_workspace_says_why_and_reads_nothing(cx: &mut TestAppContext) {
    let folder = Folder::new("send-untrusted");
    let (workbench, cx) = window(&folder, "islands", cx);
    problem(&workbench, "api/auth.py", &[(ERROR, 3, "no such name")], &folder, cx);
    workbench.update(cx, |workbench, _| workbench.testing.results = vec![result("new", &["one"])]);
    untrust(&workbench, cx);
    for command in [PROBLEMS_COMMAND, TESTS_COMMAND] {
        run(&workbench, command, cx);
        assert_eq!(notices(&workbench, cx), ["Trust the workspace to send this to an agent."], "{command}");
        workbench.update(cx, |workbench, _| workbench.notifications.model.items.clear());
    }
    workbench.update(cx, |workbench, _| {
        let marker = workbench.shown_problem_markers().remove(0);
        let trusted = workbench.workspace_trust.is_trusted();
        assert!(workbench.problem_for_agent(&marker, trusted).unwrap().1.is_none(), "no file is read");
    });
    assert!(handed(&workbench, cx).0.is_empty());
}

#[gpui::test]
fn an_answer_for_another_project_is_dropped(cx: &mut TestAppContext) {
    let folder = Folder::new("send-switched");
    let (workbench, cx) = window(&folder, "islands", cx);
    problem(&workbench, "api/auth.py", &[(ERROR, 3, "no such name")], &folder, cx);
    let other = folder.0.join("User");
    workbench.update_in(cx, |workbench, window, cx| {
        drop(workbench.execute_command(PROBLEMS_COMMAND, Vec::new(), window, cx));
        workbench.folder.as_mut().unwrap().workspace = config::workspace::Workspace::folder(other);
    });
    assert!(handed(&workbench, cx).0.is_empty());
    assert!(notices(&workbench, cx).is_empty());
}

#[gpui::test]
fn an_exception_goes_from_its_widget(cx: &mut TestAppContext) {
    let folder = Folder::new("send-exception");
    let (workbench, cx) = window(&folder, "islands", cx);
    run(&workbench, EXCEPTION_COMMAND, cx);
    assert_eq!(notices(&workbench, cx), ["The debugger has not stopped on an exception."]);
    let path = folder.0.join("OzmaBot/api/auth.py");
    workbench.update_in(cx, |workbench, window, cx| {
        workbench.open_file(path.clone(), true, window, cx);
        workbench.show_exception_widget(&path.to_string_lossy(), 3, json!({ "id": "NameError", "description": "no os", "details": { "stackTrace": "line 3" } }), cx);
    });
    cx.run_until_parked();
    click(EXCEPTION_COMMAND, cx);
    let (label, text, draft) = one(&workbench, cx);
    assert_eq!((label.as_str(), draft.as_str()), ("Exception: NameError", "Why was this exception thrown? Suggest a fix."));
    assert!(text.contains("auth.py:3") && text.contains("no os") && text.contains("line 3"));
}

/// A terminal without a shell that got `data`.
fn terminal(workbench: &Entity<Workbench>, data: &str, cx: &mut VisualTestContext) -> u32 {
    let id = workbench.update_in(cx, |workbench, window, cx| {
        let launch = crate::terminal::ShellLaunchConfig { extension_pty: true, name: Some("zsh".into()), cwd: std::env::temp_dir(), ..Default::default() };
        let id = workbench.add_terminal(launch, None, window, cx);
        workbench.terminal_data(id, data.as_bytes(), window, cx);
        id
    });
    cx.run_until_parked();
    id
}

const FAILED: &str = "\x1b]633;A\x07$ \x1b]633;B\x07npm test\r\n\x1b]633;E;npm test\x07\x1b]633;C\x07\x1b[31m1 failing\x1b[0m\r\n\x1b]633;D;1\x07\x1b]633;A\x07$ \x1b]633;B\x07";

#[gpui::test]
fn a_command_of_a_terminal_goes_with_its_exit_code(cx: &mut TestAppContext) {
    let folder = Folder::new("send-terminal");
    let (workbench, cx) = window(&folder, "islands", cx);
    let id = terminal(&workbench, FAILED, cx);
    send(&workbench, TERMINAL_COMMAND, vec![json!(id), json!(0)], cx);
    let (label, text, draft) = one(&workbench, cx);
    assert_eq!((label.as_str(), draft.as_str()), ("Terminal: npm test (exit 1)", "Why did this command fail? Suggest a fix."));
    assert!(text.ends_with("Output:\n1 failing") && !text.contains('['), "{text:?}");
    run(&workbench, TERMINAL_COMMAND, cx);
    assert_eq!(handed(&workbench, cx).0[1].0, "Terminal: npm test (exit 1)", "the last command of the active terminal");

    workbench.update_in(cx, |workbench, window, cx| workbench.terminal_data(id, b"npm start\r\n\x1b]633;E;npm start\x07\x1b]633;C\x07listening", window, cx));
    run(&workbench, TERMINAL_COMMAND, cx);
    let items = handed(&workbench, cx).0;
    assert!(items[2].0 == "Terminal: npm start" && items[2].1.contains("Still running") && items[2].1.ends_with("listening"), "{:?}", items[2]);
}

#[gpui::test]
fn a_terminal_without_shell_integration_is_read_off_its_screen(cx: &mut TestAppContext) {
    let folder = Folder::new("send-screen");
    let (workbench, cx) = window(&folder, "islands", cx);
    let output: String = (0..3000).map(|line| format!("\x1b[32mline {line}\x1b[0m\r\n")).collect();
    terminal(&workbench, &output, cx);
    run(&workbench, TERMINAL_COMMAND, cx);
    let (label, text, _) = one(&workbench, cx);
    assert_eq!(label, "Terminal: zsh");
    assert!(text.ends_with("line 2999") && !text.contains("line 999\n") && !text.contains('\x1b'));
}

#[gpui::test]
fn a_selection_is_named_by_its_command(cx: &mut TestAppContext) {
    let folder = Folder::new("send-selection");
    let (workbench, cx) = window(&folder, "islands", cx);
    let id = terminal(&workbench, FAILED, cx);
    let name = workbench.update(cx, |workbench, _| {
        workbench.terminal_view.instance_mut(id).unwrap().select_all();
        workbench.selected_command_name()
    });
    assert_eq!(name.as_deref(), Some("npm test (exit 1)"));
}

#[gpui::test]
fn the_end_of_an_output_goes_or_what_is_selected_in_it(cx: &mut TestAppContext) {
    let folder = Folder::new("send-output");
    let (workbench, cx) = window(&folder, "islands", cx);
    let output: String = (0..20_000).map(|line| format!("line {line}\n")).collect();
    workbench.update_in(cx, |workbench, window, cx| {
        let file = folder.0.join("build.log");
        std::fs::write(&file, output).unwrap();
        let id = workbench.output.register_extension_channel("Build Log", file, None, "pub.ext");
        workbench.show_output_channel(&id, true, window, cx);
    });
    click(OUTPUT_COMMAND, cx);
    let (label, text, _) = one(&workbench, cx);
    assert_eq!(label, "Output: Build Log");
    assert!(text.ends_with("line 19999") && text.contains("[Earlier output omitted]") && text.len() <= TEXT);
    workbench.update(cx, |workbench, _| {
        let selection = crate::editor::Selection { anchor: crate::editor::Position::new(4, 0), head: crate::editor::Position::new(5, 6) };
        workbench.with_group(crate::editor::PANEL_GROUP, |workbench| workbench.editors.active_mut().unwrap().set_selections(vec![selection]));
    });
    run(&workbench, OUTPUT_COMMAND, cx);
    let items = handed(&workbench, cx).0;
    assert_eq!(items[1].0, "Output Selection: Build Log");
    assert!(items[1].1.ends_with("line 4\nline 5"));
}

#[gpui::test]
fn the_hover_of_a_problem_sends_it(cx: &mut TestAppContext) {
    let folder = Folder::new("send-hover");
    let (workbench, cx) = window(&folder, "islands", cx);
    problem(&workbench, "api/auth.py", &[(ERROR, 1, "no such module")], &folder, cx);
    let path = folder.0.join("OzmaBot/api/auth.py");
    workbench.update_in(cx, |workbench, window, cx| workbench.open_file(path, true, window, cx));
    cx.run_until_parked();
    workbench.update(cx, |workbench, cx| workbench.show_content_hover_at_cursor(true, cx));
    cx.executor().advance_clock(std::time::Duration::from_secs(1));
    cx.run_until_parked();
    click("content-hover-send-problem", cx);
    assert_eq!(one(&workbench, cx).0, "Problem: auth.py:1");
    workbench.read_with(cx, |workbench, _| assert!(workbench.content_hover.shown.is_none(), "the hover makes room for the chat"));
}

/// One label, so the category is what tells them apart in the Command Palette.
#[gpui::test]
fn every_command_has_a_row_of_its_own_in_the_palette(cx: &mut TestAppContext) {
    let folder = Folder::new("send-palette");
    let (workbench, cx) = window(&folder, "islands", cx);
    let labels: Vec<String> = crate::command_palette::menu(&[]).iter().filter(|item| item.title == LABEL).map(crate::command_palette::MenuItem::label).collect();
    assert_eq!(labels.len(), COMMANDS.len());
    assert_eq!(labels.iter().collect::<std::collections::HashSet<_>>().len(), labels.len(), "{labels:?}");
    workbench.read_with(cx, |workbench, _| assert!(COMMANDS.iter().all(|(id, _)| workbench.commands.get(id).is_some())));
}
