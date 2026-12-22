use std::path::Path;

use gpui::{Entity, TestAppContext, VisualTestContext};
use serde_json::{Value, json};

use super::*;
use crate::workbench::input_box_view::InputId;

fn workbench(cx: &mut TestAppContext, capabilities: Value) -> (Entity<Workbench>, std::sync::mpsc::Receiver<crate::host_sync::HostMessage>, &mut VisualTestContext) {
    let app_root = Path::new(env!("VSCODE_SRC")).to_path_buf();
    let themes = exthost::scan::scan_extension(&app_root.join("extensions/theme-defaults"), true).unwrap();
    let theme = crate::theme::load_theme(&[themes], "Dark Modern").unwrap();
    let (sender, receiver) = std::sync::mpsc::channel();
    let (workbench, cx) = cx.add_window_view(|_, cx| Workbench::new(theme, app_root.clone(), None, crate::languages::Languages::new(&[]), crate::default_settings(), crate::host_sync::HostSync::new(sender), cx));
    workbench.update_in(cx, |workbench, window, cx| {
        let mut session = crate::debug::session::Session::new("a".into(), 7, json!({ "type": "node", "name": "A", "request": "launch" }), json!({}), None, json!({}));
        session.capabilities = capabilities;
        session.initialized = true;
        workbench.debug.sessions = vec![session];
        workbench.debug.focus.session = Some("a".into());
        workbench.debug_console.history.add("print(0)");
        workbench.open_debug_console(true, window, cx);
        window.focus(&workbench.debug_console.input_focus, cx);
    });
    cx.run_until_parked();
    (workbench, receiver, cx)
}

fn type_text(workbench: &Entity<Workbench>, cx: &mut VisualTestContext, text: &str) {
    for char in text.chars() {
        workbench.update_in(cx, |workbench, window, cx| _ = workbench.edit_input_box(InputId::DebugConsole, window, cx, |input| input.insert(None, &char.to_string())));
    }
    cx.run_until_parked();
}

/// Answers the last `completions` request with `targets`; the arguments it was sent with.
fn answer(workbench: &Entity<Workbench>, receiver: &std::sync::mpsc::Receiver<crate::host_sync::HostMessage>, cx: &mut VisualTestContext, targets: Value) -> Option<Value> {
    let request = receiver.try_iter().filter(|message| message.method == "$sendDAMessage").map(|message| message.args[1].clone()).filter(|request| request["command"] == "completions").last()?;
    workbench.update(cx, |workbench, _| workbench.debug.session_mut("a").unwrap().accept_response(&json!({ "type": "response", "request_seq": request["seq"], "success": true, "command": "completions", "body": { "targets": targets } })));
    cx.run_until_parked();
    Some(request["arguments"].clone())
}

fn labels(workbench: &Entity<Workbench>, cx: &mut VisualTestContext) -> Vec<String> {
    workbench.read_with(cx, |workbench, _| workbench.debug_console.suggest.as_ref().map(|suggest| suggest.items.iter().map(|item| item.label.clone()).collect()).unwrap_or_default())
}

/// repl.ts `provideCompletionItems`: typing asks the adapter at the caret; its targets come filtered by the typed
/// word, then the matching history; Tab inserts the focused one over its range.
#[gpui::test]
fn typing_asks_the_adapter_and_tab_inserts_the_focused_completion(cx: &mut TestAppContext) {
    let (workbench, receiver, cx) = workbench(cx, json!({ "supportsCompletionsRequest": true }));
    type_text(&workbench, cx, "pr");
    let arguments = answer(&workbench, &receiver, cx, json!([{ "label": "process", "type": "variable", "length": 2 }, { "label": "print", "type": "function", "detail": "f()", "length": 2 }, { "label": "zzz", "length": 2 }])).expect("a completions request");
    assert_eq!(arguments, json!({ "text": "pr", "column": 3, "line": 1 }));
    // Equal scores, then the labels: the history entry has a `sortText`, the targets none.
    assert_eq!(labels(&workbench, cx), ["print", "print(0)", "process"]);
    let keys = workbench.update_in(cx, |workbench, window, _| workbench.key_context(window));
    assert_eq!(keys["suggestWidgetVisible"], true);
    assert_eq!(keys["historyNavigationBackwardsEnabled"], false);
    assert_eq!(keys["acceptSuggestionOnEnter"], false, "debug.console.acceptSuggestionOnEnter is off");
    for _ in 0..2 {
        workbench.update_in(cx, |workbench, window, cx| _ = workbench.execute_command("selectNextSuggestion", vec![], window, cx));
    }
    workbench.update_in(cx, |workbench, window, cx| _ = workbench.execute_command("acceptSelectedSuggestion", vec![], window, cx));
    workbench.read_with(cx, |workbench, _| {
        assert_eq!(workbench.debug_console.input.value, "process");
        assert!(workbench.debug_console.suggest.is_none());
    });
}

/// 1.148.0: an item's `start` and `length` give its range, reaching the cursor, and a `selectionStart` places the
/// caret inside the inserted text.
#[gpui::test]
fn an_items_start_and_length_give_the_range_it_replaces(cx: &mut TestAppContext) {
    let (workbench, receiver, cx) = workbench(cx, json!({ "supportsCompletionsRequest": true }));
    type_text(&workbench, cx, "obj.ba");
    answer(&workbench, &receiver, cx, json!([{ "label": "[\"bar!\"]", "start": 3, "length": 1 }, { "label": "baz", "text": "baz()", "selectionStart": 4 }]));
    assert_eq!(labels(&workbench, cx), ["[\"bar!\"]", "baz"]);
    workbench.update_in(cx, |workbench, window, cx| _ = workbench.execute_command("acceptSelectedSuggestion", vec![], window, cx));
    workbench.read_with(cx, |workbench, _| assert_eq!(workbench.debug_console.input.value, "obj[\"bar!\"]"));
    type_text(&workbench, cx, ".b");
    answer(&workbench, &receiver, cx, json!([{ "label": "baz", "text": "baz()", "length": 1, "selectionStart": 4 }]));
    workbench.update_in(cx, |workbench, window, cx| _ = workbench.execute_command("acceptSelectedSuggestion", vec![], window, cx));
    workbench.read_with(cx, |workbench, _| {
        let input = &workbench.debug_console.input;
        assert_eq!(input.value, "obj[\"bar!\"].baz()");
        assert_eq!(input.selection, (16, 16), "the caret between the parentheses");
    });
}

/// Without `supportsCompletionsRequest` the input has no provider: no request, no widget.
#[gpui::test]
fn a_session_without_completions_asks_nothing(cx: &mut TestAppContext) {
    let (workbench, receiver, cx) = workbench(cx, json!({}));
    type_text(&workbench, cx, "pr");
    assert!(answer(&workbench, &receiver, cx, json!([])).is_none());
    assert!(labels(&workbench, cx).is_empty());
}

/// repl.ts: the console input is a code editor with `SnippetController2` (`getSimpleCodeEditorWidgetOptions`), so
/// `editor.action.insertSnippet` writes into it at its caret, with its line variables and first placeholder selected.
#[gpui::test]
fn insert_snippet_writes_into_the_focused_console_input(cx: &mut TestAppContext) {
    let (workbench, _receiver, cx) = workbench(cx, json!({}));
    type_text(&workbench, cx, "x = ");
    workbench.update_in(cx, |workbench, window, cx| drop(workbench.execute_command("editor.action.insertSnippet", vec![json!({ "snippet": "print(${1:value}, $TM_LINE_NUMBER)" })], window, cx)));
    cx.run_until_parked();
    let (value, selected) = workbench.read_with(cx, |workbench, _| (workbench.debug_console.input.value.clone(), workbench.debug_console.input.selected_text()));
    assert_eq!((value.as_str(), selected.as_str()), ("x = print(value, 1)", "value"));
}

fn lldb_console(cx: &mut TestAppContext, capabilities: Value) -> (Entity<Workbench>, std::sync::mpsc::Receiver<crate::host_sync::HostMessage>, &mut VisualTestContext) {
    let (workbench, receiver, cx) = workbench(cx, capabilities);
    workbench.update_in(cx, |wb, window, cx| {
        {
            let mut settings = wb.settings.lock().unwrap();
            settings.configuration.has_workspace = true;
            settings.configuration.workspace.set_value("rscode.design", json!("islands"));
            settings.configuration.layers_changed();
        }
        wb.load_keybindings(crate::keybindings::default_keybindings(&[]), "/nonexistent/User/keybindings.json".into());
        wb.debug.sessions[0].configuration["type"] = json!("lldb-dap");
        window.focus(&wb.debug_console.input_focus, cx);
        cx.notify();
    });
    cx.run_until_parked();
    assert!(cx.debug_bounds("lldb-commands").is_some());
    (workbench, receiver, cx)
}

#[gpui::test]
fn lldb_ctrl_space_lists_commands_without_an_adapter_provider(cx: &mut TestAppContext) {
    let (wb, receiver, cx) = lldb_console(cx, json!({}));
    cx.simulate_keystrokes("ctrl-space");
    cx.run_until_parked();
    let commands = labels(&wb, cx);
    assert!(commands.iter().any(|label| label == "frame variable"), "{commands:?}");
    assert!(cx.debug_bounds("repl-suggest-widget").is_some());
    cx.simulate_keystrokes("escape");
    assert!(labels(&wb, cx).is_empty());
    cx.simulate_keystrokes("ctrl-space down tab");
    wb.read_with(cx, |wb, _| {
        assert_eq!(wb.debug_console.input.value.trim_end(), commands[1]);
        assert!(wb.debug_console.suggest.is_none());
    });
    assert!(!receiver.try_iter().any(|message| message.method == "$sendDAMessage"));
}

fn pause(wb: &mut Workbench, locals: Value) {
    use crate::debug::session::{StackFrame, Thread, Variable};
    wb.debug.focus.thread = Some(2);
    wb.debug.focus.frame = Some(9);
    wb.debug.sessions[0].threads = vec![Thread {
        id: 2, stopped: true, frames: vec![StackFrame { id: 9, ..Default::default() }], ..Default::default()
    }];
    wb.debug.scopes = vec![Variable { name: "Locals".into(), variables_reference: 11, ..Default::default() }];
    wb.debug.children.insert(("a".into(), 11), locals.as_array().unwrap().iter().map(Variable::from_dap).collect());
}

fn requests(host: &std::sync::mpsc::Receiver<crate::host_sync::HostMessage>) -> Vec<Value> {
    host.try_iter().filter(|message| message.method == "$sendDAMessage").map(|message| message.args[1].clone()).collect()
}

fn respond(wb: &Entity<Workbench>, cx: &mut VisualTestContext, request: &Value, success: bool, body: Value) {
    wb.update(cx, |wb, _| wb.debug.sessions[0].accept_response(&json!({
        "type": "response", "request_seq": request["seq"], "success": success, "command": request["command"], "body": body
    })));
    cx.run_until_parked();
}

#[gpui::test]
fn lldb_enter_completes_the_word_at_the_selection_then_runs_only_on_the_next_enter(cx: &mut TestAppContext) {
    let (wb, host, cx) = lldb_console(cx, json!({ "supportsCompletionsRequest": true }));
    wb.update(cx, |wb, _| {
        wb.debug_console.input.set_value("frame vXXX -- foo".into());
        wb.debug_console.input.select(7, 10);
    });
    cx.simulate_keystrokes("ctrl-space");
    cx.run_until_parked();
    let args = answer(&wb, &host, cx, json!([
        { "label": "variable -- Show variables", "text": "variable" },
        { "label": "variable -- Show variables", "text": "variable" }
    ])).unwrap();
    assert_eq!(args["column"], 8);
    assert_eq!(labels(&wb, cx), ["variable", "variable -R"]);
    cx.simulate_keystrokes("enter");
    wb.read_with(cx, |wb, _| {
        assert_eq!(wb.debug_console.input.value, "frame variable -- foo");
        assert_eq!(wb.debug_console.input.selection, (14, 14));
        assert!(wb.debug.repl.is_empty());
    });
    assert!(requests(&host).is_empty());
    cx.simulate_keystrokes("enter");
    let calls = requests(&host);
    assert_eq!(calls.len(), 1);
    assert_eq!(calls[0]["command"], "evaluate");
    assert_eq!(calls[0]["arguments"]["expression"], "frame variable -- foo");
}

#[gpui::test]
fn lldb_dap_edits_preserve_unicode_arguments_and_the_suffix(cx: &mut TestAppContext) {
    let (wb, host, cx) = lldb_console(cx, json!({ "supportsCompletionsRequest": true }));
    wb.update(cx, |wb, _| {
        pause(wb, json!([{ "name": "count", "type": "Int" }]));
        wb.debug_console.input.set_value("po 🌊 + is + 1".into());
        wb.debug_console.input.select(9, 9);
    });
    cx.simulate_keystrokes("ctrl-space");
    cx.run_until_parked();
    let args = answer(&wb, &host, cx, json!([
        { "label": "island -- Swift.Symbol", "text": "island(🚢, name)", "selectionStart": 11, "selectionLength": 4 }
    ])).unwrap();
    assert_eq!((args["column"].as_u64(), args["frameId"].as_u64()), (Some(11), Some(9)));
    assert_eq!(labels(&wb, cx), ["island"]);
    cx.simulate_keystrokes("tab");
    wb.read_with(cx, |wb, _| {
        assert_eq!(wb.debug_console.input.value, "po 🌊 + island(🚢, name) + 1");
        assert_eq!(wb.debug_console.input.selected_text(), "name");
    });
    assert!(requests(&host).is_empty());
}

#[gpui::test]
fn lldb_members_follow_indexed_variables_without_evaluating_or_expanding_the_tree(cx: &mut TestAppContext) {
    let (wb, host, cx) = lldb_console(cx, json!({ "completionTriggerCharacters": [] }));
    wb.update(cx, |wb, _| {
        pause(wb, json!([{ "name": "ports", "type": "[Port]", "variablesReference": 23 }]));
        wb.debug_console.input.set_value("po ports[0]?".into());
    });
    type_text(&wb, cx, ".");
    let first = requests(&host);
    assert_eq!(first.len(), 1);
    assert_eq!(first[0]["command"], "variables");
    assert_eq!(first[0]["arguments"]["variablesReference"], 23);
    assert!(first[0]["arguments"]["count"].as_u64().unwrap() <= 256);
    respond(&wb, cx, &first[0], true, json!({ "variables": [{ "name": "[0]", "variablesReference": 24 }] }));
    let second = requests(&host);
    assert_eq!(second.len(), 1);
    assert_eq!(second[0]["command"], "variables");
    assert_eq!(second[0]["arguments"]["variablesReference"], 24);
    respond(&wb, cx, &second[0], true, json!({ "variables": [
        { "name": "id", "type": "Int" }, { "name": "name", "type": "String" }
    ] }));
    assert_eq!(labels(&wb, cx), ["id", "name"]);
    type_text(&wb, cx, "na");
    assert_eq!(labels(&wb, cx), ["name"]);
    cx.simulate_keystrokes("enter");
    wb.read_with(cx, |wb, _| {
        assert_eq!(wb.debug_console.input.value, "po ports[0]?.name");
        assert_eq!(wb.debug.children.len(), 1, "a completion page must not shadow a later expansion");
    });
    assert!(requests(&host).is_empty());
}

#[gpui::test]
fn lldb_locals_survive_adapter_errors_but_not_a_frame_or_adapter_change(cx: &mut TestAppContext) {
    let (wb, host, cx) = lldb_console(cx, json!({ "supportsCompletionsRequest": true }));
    wb.update(cx, |wb, _| {
        pause(wb, json!([{ "name": "island", "type": "Island", "variablesReference": 40 }]));
        wb.debug_console.input.set_value("po is".into());
    });
    cx.simulate_keystrokes("ctrl-space");
    cx.run_until_parked();
    let calls = requests(&host);
    assert_eq!(calls.len(), 1);
    assert_eq!(calls[0]["command"], "completions");
    assert_eq!(labels(&wb, cx), ["island"]);
    respond(&wb, cx, &calls[0], false, Value::Null);
    assert_eq!(labels(&wb, cx), ["island"]);
    wb.update(cx, |wb, _| wb.debug.sessions[0].handle += 1);
    cx.simulate_keystrokes("tab");
    assert!(labels(&wb, cx).is_empty());
    wb.read_with(cx, |wb, _| assert_eq!(wb.debug_console.input.value, "po is"));

    wb.update(cx, |wb, _| wb.debug_console.input.set_value("po island.".into()));
    cx.simulate_keystrokes("ctrl-space");
    cx.run_until_parked();
    let calls = requests(&host);
    assert_eq!(calls.len(), 2);
    wb.update(cx, |wb, _| wb.debug_view.variables.advance_revision());
    for request in calls {
        assert!(matches!(request["command"].as_str(), Some("variables" | "completions")));
        respond(&wb, cx, &request, true, json!({
            "targets": [{ "label": "stale" }], "variables": [{ "name": "expired" }]
        }));
    }
    assert!(labels(&wb, cx).is_empty());
    assert!(requests(&host).is_empty());
}

#[gpui::test]
fn lldb_escape_blur_and_untrusted_workspaces_cancel_pending_members(cx: &mut TestAppContext) {
    let (wb, host, cx) = lldb_console(cx, json!({}));
    // GPUI only emits blur events for the active window.
    cx.update(|window, _| window.activate_window());
    cx.run_until_parked();
    wb.update(cx, |wb, _| {
        pause(wb, json!([{ "name": "island", "variablesReference": 40 }]));
        wb.debug_console.input.set_value("po island.".into());
    });
    for blur in [false, true] {
        cx.simulate_keystrokes("ctrl-space");
        cx.run_until_parked();
        let calls = requests(&host);
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0]["command"], "variables");
        if blur {
            wb.update_in(cx, |wb, window, cx| window.focus(&wb.debug_console.focus, cx));
        } else {
            cx.simulate_keystrokes("escape");
        }
        cx.run_until_parked();
        wb.read_with(cx, |wb, _| assert!(wb.debug_console.suggest_request.is_none(), "cancellation on blur={blur}"));
        wb.update_in(cx, |wb, window, cx| window.focus(&wb.debug_console.input_focus, cx));
        respond(&wb, cx, &calls[0], true, json!({ "variables": [{ "name": "expired" }] }));
        assert!(labels(&wb, cx).is_empty());
    }
    wb.update(cx, |wb, _| {
        wb.workspace_trust.enabled = true;
        wb.workspace_trust.set_workspace_trust(false, &mut wb.workspace_storage.lock().unwrap(), false).unwrap();
        wb.debug.sessions[0].capabilities["supportsCompletionsRequest"] = json!(true);
    });
    cx.simulate_keystrokes("ctrl-space");
    cx.run_until_parked();
    assert!(requests(&host).is_empty());
    assert!(labels(&wb, cx).is_empty());
}

#[gpui::test]
fn lldb_a_fully_typed_command_runs_and_a_bare_print_opens_a_block(cx: &mut TestAppContext) {
    let (wb, host, cx) = lldb_console(cx, json!({}));
    for command in ["bt", "p", "po"] {
        wb.update(cx, |wb, _| wb.debug_console.input = crate::input_box::InputBox::default());
        type_text(&wb, cx, command);
        assert!(labels(&wb, cx).iter().any(|label| label == command));
        cx.simulate_keystrokes("enter");
        let calls = requests(&host);
        if command != "bt" {
            assert!(calls.is_empty());
            wb.read_with(cx, |wb, _| assert_eq!(wb.debug_console.input.value, format!("{command}\n")));
            continue;
        }
        assert_eq!(calls.len(), 1, "{command}");
        assert_eq!(calls[0]["command"], "evaluate");
        assert_eq!(calls[0]["arguments"]["expression"], command);
    }
}

#[gpui::test]
fn lldb_typing_and_clicking_use_cached_members_and_fit_the_console(cx: &mut TestAppContext) {
    use crate::debug::session::Variable;
    let (wb, host, cx) = lldb_console(cx, json!({}));
    wb.update(cx, |wb, _| {
        pause(wb, json!([{ "name": "island", "variablesReference": 15 }]));
        let fields = ["count", "name"].map(|name| Variable { name: name.to_owned(), ..Default::default() });
        wb.debug.children.insert(("a".into(), 15), fields.into());
    });
    cx.simulate_keystrokes("p o space i s l a n d .");
    assert_eq!(labels(&wb, cx), ["count", "name"]);
    let tree = cx.debug_bounds("repl-tree").unwrap();
    let popup = cx.debug_bounds("repl-suggest-widget").unwrap();
    assert!(tree.left() <= popup.left() && popup.right() <= tree.right());
    assert!(popup.size.height <= tree.size.height);
    cx.simulate_keystrokes("n");
    assert_eq!(labels(&wb, cx), ["name"]);
    let row = cx.debug_bounds("repl-suggest-row-0").unwrap();
    cx.simulate_click(row.center(), gpui::Modifiers::none());
    wb.read_with(cx, |wb, _| {
        assert_eq!(wb.debug_console.input.value, "po island.name");
        assert!(wb.debug_console.suggest.is_none());
    });
    assert!(requests(&host).is_empty());
}

#[gpui::test]
fn lldb_changing_stack_frames_cannot_follow_the_previous_frames_child_handle(cx: &mut TestAppContext) {
    use crate::debug::session::StackFrame;
    use crate::workbench::debug_service::Reveal;
    let (wb, host, cx) = lldb_console(cx, json!({}));
    wb.update(cx, |wb, _| {
        pause(wb, json!([{ "name": "self", "variablesReference": 40 }]));
        wb.debug.sessions[0].threads[0].frames.push(StackFrame { id: 10, ..Default::default() });
        wb.debug_console.input.set_value("expr -l swift -- self.island?.na".into());
    });
    cx.simulate_keystrokes("ctrl-space");
    let previous = requests(&host);
    assert_eq!(previous.len(), 1);
    assert_eq!(previous[0]["arguments"]["variablesReference"], 40);

    wb.update_in(cx, |wb, window, cx| {
        wb.set_debug_focus(DebugFocus { frame: Some(10), ..wb.debug.focus.clone() }, Reveal::No, window, cx);
    });
    cx.run_until_parked();
    let refresh = requests(&host);
    let scopes = refresh.iter().find(|call| call["command"] == "scopes").unwrap();
    assert_eq!(scopes["arguments"]["frameId"], 10);
    respond(&wb, cx, &previous[0], true, json!({ "variables": [{ "name": "island", "variablesReference": 41 }] }));
    assert!(requests(&host).is_empty(), "do not ask for children of the old frame's handle 41");
    assert!(labels(&wb, cx).is_empty());
    respond(&wb, cx, scopes, true, json!({ "scopes": [{ "name": "Locals", "variablesReference": 51 }] }));
    cx.simulate_keystrokes("ctrl-space");
    for (reference, children) in [
        (51, json!([{ "name": "self", "variablesReference": 52 }])),
        (52, json!([{ "name": "island", "variablesReference": 53 }])),
        (53, json!([{ "name": "name", "type": "String" }])),
    ] {
        // The Variables view reads the new frame's first scope too, whole. The suggestions ask for one page.
        let calls: Vec<_> = requests(&host).into_iter().filter(|call| !call["arguments"]["count"].is_null()).collect();
        assert_eq!(calls.len(), 1, "{calls:?}");
        assert_eq!(calls[0]["command"], "variables");
        assert_eq!(calls[0]["arguments"]["variablesReference"], reference);
        respond(&wb, cx, &calls[0], true, json!({ "variables": children }));
    }
    cx.simulate_keystrokes("tab");
    wb.read_with(cx, |wb, _| assert_eq!(wb.debug_console.input.value, "expr -l swift -- self.island?.name"));
    assert!(requests(&host).is_empty());
}

#[gpui::test]
fn lldb_classic_stops_completing_when_workspace_trust_is_revoked(cx: &mut TestAppContext) {
    let (wb, host, cx) = lldb_console(cx, json!({ "supportsCompletionsRequest": true }));
    wb.update_in(cx, |wb, window, cx| {
        {
            let mut settings = wb.settings.lock().unwrap();
            settings.configuration.workspace.set_value("rscode.design", json!("classic"));
            settings.configuration.layers_changed();
        }
        assert!(!wb.islands_design());
        wb.debug_console.input.set_value("po private".into());
        drop(wb.execute_command("editor.action.triggerSuggest", vec![], window, cx));
    });
    cx.run_until_parked();
    let pending = requests(&host);
    assert_eq!(pending.len(), 1);
    assert_eq!(pending[0]["command"], "completions");
    wb.update(cx, |wb, _| {
        wb.workspace_trust.enabled = true;
        wb.workspace_trust.set_workspace_trust(false, &mut wb.workspace_storage.lock().unwrap(), false).unwrap();
    });
    respond(&wb, cx, &pending[0], true, json!({ "targets": [{ "label": "privateValue", "length": 7 }] }));
    assert!(labels(&wb, cx).is_empty());
    cx.simulate_keystrokes("ctrl-space");
    wb.update_in(cx, |wb, window, cx| {
        assert_eq!(wb.key_context(window)["editorHasCompletionItemProvider"], false);
        drop(wb.execute_command("editor.action.triggerSuggest", vec![], window, cx));
    });
    cx.run_until_parked();
    assert!(requests(&host).is_empty());
    wb.read_with(cx, |wb, _| assert_eq!(wb.debug_console.input.value, "po private"));
}

#[gpui::test]
fn lldb_frame_variable_offers_local_options_alongside_arguments(cx: &mut TestAppContext) {
    let (wb, host, cx) = lldb_console(cx, json!({}));
    wb.update(cx, |wb, _| pause(wb, json!([{ "name": "island" }])));
    type_text(&wb, cx, "frame variable ");
    assert_eq!(labels(&wb, cx), ["-R", "island"]);
    type_text(&wb, cx, "-");
    assert_eq!(labels(&wb, cx), ["-R"]);
    cx.simulate_keystrokes("tab");
    wb.read_with(cx, |wb, _| assert_eq!(wb.debug_console.input.value, "frame variable -R"));
    assert!(requests(&host).is_empty());
}

#[gpui::test]
fn lldb_multiline_enter_submits_the_block_unless_a_suggestion_was_selected(cx: &mut TestAppContext) {
    let (wb, host, cx) = lldb_console(cx, json!({ "supportsCompletionsRequest": true }));
    let block = "let a = 1\npo 🌊 + is + 1";
    for navigate in [false, true] {
        wb.update(cx, |wb, _| {
            wb.debug_console.input.set_value(block.into());
            wb.debug_console.input.select(19, 19);
        });
        cx.simulate_keystrokes("ctrl-space");
        let args = answer(&wb, &host, cx, json!([
            { "label": "island", "start": 18, "length": 2 },
            { "label": "islet", "start": 18, "length": 2 }
        ])).unwrap();
        assert_eq!(args, json!({ "text": block, "line": 2, "column": 11 }));
        assert!(cx.debug_bounds("lldb-enter-Run Block").is_some());
        assert!(cx.debug_bounds("lldb-insert-Tab").is_some());
        if navigate {
            assert_eq!(labels(&wb, cx), ["island", "islet"]);
            cx.simulate_keystrokes("down");
            assert!(cx.debug_bounds("lldb-enter-Run Block").is_none());
            assert!(cx.debug_bounds("lldb-insert-Tab / Enter").is_some());
            cx.simulate_keystrokes("enter");
            wb.read_with(cx, |wb, _| assert_eq!(wb.debug_console.input.value, "let a = 1\npo 🌊 + islet + 1"));
            assert!(requests(&host).is_empty());
        } else {
            assert_eq!(labels(&wb, cx), ["island", "islet"]);
            cx.simulate_keystrokes("enter");
            let calls = requests(&host);
            assert_eq!(calls.len(), 1);
            assert_eq!(calls[0]["command"], "evaluate");
            assert_eq!(calls[0]["arguments"]["expression"], block);
        }
    }
}

#[gpui::test]
fn lldb_a_local_receiver_shadows_loaded_globals_while_its_children_load(cx: &mut TestAppContext) {
    use crate::debug::session::Variable;
    let (wb, host, cx) = lldb_console(cx, json!({}));
    wb.update(cx, |wb, _| {
        pause(wb, json!([{ "name": "obj", "variablesReference": 12 }]));
        wb.debug.scopes.push(Variable { name: "Globals".into(), variables_reference: 20, ..Default::default() });
        for (reference, name, child) in [(20, "obj", 21), (21, "global", 22), (22, "other", 0)] {
            wb.debug.children.insert(("a".into(), reference), vec![Variable {
                name: name.into(), variables_reference: child, ..Default::default()
            }]);
        }
        wb.debug_console.input.set_value("po obj.".into());
    });
    cx.simulate_keystrokes("ctrl-space");
    assert!(labels(&wb, cx).is_empty());
    let fetch = requests(&host);
    assert_eq!(fetch.len(), 1);
    assert_eq!(fetch[0]["arguments"]["variablesReference"], 12);
    respond(&wb, cx, &fetch[0], true, json!({ "variables": [{ "name": "local" }] }));
    assert_eq!(labels(&wb, cx), ["local"]);
    wb.update(cx, |wb, _| {
        wb.debug.children.insert(("a".into(), 12), vec![Variable { name: "local".into(), ..Default::default() }]);
        wb.debug_console.input.set_value("po obj.global.".into());
    });
    cx.simulate_keystrokes("ctrl-space");
    assert!(labels(&wb, cx).is_empty(), "a missing nested member must not restart lookup in Globals");
    assert!(requests(&host).is_empty());
}

#[gpui::test]
fn lldb_a_late_target_cannot_steal_a_click_from_another_member(cx: &mut TestAppContext) {
    use crate::debug::session::Variable;
    let (wb, host, cx) = lldb_console(cx, json!({ "supportsCompletionsRequest": true }));
    wb.update(cx, |wb, _| {
        pause(wb, json!([{ "name": "obj", "variablesReference": 12 }]));
        wb.debug.children.insert(("a".into(), 12), (1..=12).map(|i| Variable {
            name: format!("b{i:02}"), ..Default::default()
        }).collect());
        wb.debug_console.input.set_value("po obj.".into());
    });
    cx.simulate_keystrokes("ctrl-space");
    assert_eq!(labels(&wb, cx)[0], "b01");
    let first = cx.debug_bounds("repl-suggest-row-0").unwrap().center();
    cx.simulate_mouse_down(first, MouseButton::Left, gpui::Modifiers::none());
    answer(&wb, &host, cx, json!([{ "label": "a" }])).unwrap();
    assert_eq!(labels(&wb, cx)[0], "a");
    cx.simulate_mouse_up(first, MouseButton::Left, gpui::Modifiers::none());
    wb.read_with(cx, |wb, _| assert_eq!(wb.debug_console.input.value, "po obj."));
    let second = cx.debug_bounds("repl-suggest-row-1").unwrap().center();
    cx.simulate_click(second, gpui::Modifiers::none());
    wb.read_with(cx, |wb, _| assert_eq!(wb.debug_console.input.value, "po obj.b01"));
    assert!(requests(&host).is_empty());
}

#[gpui::test]
fn lldb_block_completion_includes_draft_bindings_and_frame_locals_without_execution(cx: &mut TestAppContext) {
    let (wb, host, cx) = lldb_console(cx, json!({}));
    let draft = "po\nlet anchor = \"{\"\nvar angle = 0\nif true { let another = 2 }\n/* let antique = 4 */\nlet b = an";
    wb.update(cx, |wb, _| {
        pause(wb, json!([{"name":"answer","type":"Int"}]));
        wb.debug_console.history.add(draft);
        wb.debug_console.input.set_value(draft.into());
    });
    cx.simulate_keystrokes("ctrl-space");
    let mut suggestions = labels(&wb, cx);
    suggestions.sort();
    assert_eq!(suggestions, ["anchor", "angle", "answer"]);
    cx.simulate_keystrokes("escape");
    wb.update(cx, |wb, _| wb.debug_console.input.set_value("po\nlet answer = 1\nanswer.".into()));
    cx.simulate_keystrokes("ctrl-space");
    assert!(labels(&wb, cx).is_empty());
    assert!(requests(&host).is_empty());
}

#[gpui::test]
fn lldb_suggestion_survives_a_shorter_panel_before_tab(cx: &mut TestAppContext) {
    use crate::workbench::layout::Part;
    let (wb, host, cx) = lldb_console(cx, json!({}));
    let resize = |height, cx: &mut VisualTestContext| {
        wb.update(cx, |wb, cx| {
            wb.part_grid.grid.as_mut().unwrap().resize(Part::Panel, height);
            cx.notify();
        });
        cx.run_until_parked();
        // The renderer reads the scroll handle's last measured bounds.
        wb.update(cx, |_, cx| cx.notify());
        cx.run_until_parked();
    };
    resize(450., cx);
    cx.simulate_keystrokes("ctrl-space down down down down down down down");
    let label = labels(&wb, cx)[7].clone();
    assert!(cx.debug_bounds("repl-suggest-row-7").is_some());
    resize(190., cx);
    assert!(wb.read_with(cx, |wb, _| wb.repl_visible_rows()) < 8);
    assert!(cx.debug_bounds("repl-suggest-row-7").is_some(), "Tab should accept a visible row");
    cx.simulate_keystrokes("tab");
    wb.read_with(cx, |wb, _| assert_eq!(wb.debug_console.input.value.trim_end(), label));
    assert!(requests(&host).is_empty());
}

#[gpui::test]
fn lldb_footer_inserts_the_suggestion_without_running_the_draft(cx: &mut TestAppContext) {
    let (wb, host, cx) = lldb_console(cx, json!({}));
    type_text(&wb, cx, "po\nlet harborCount = 5\nprint(har");
    cx.simulate_keystrokes("ctrl-space");
    let insert = cx.debug_bounds("lldb-insert-Tab").expect("Tab inserts an item when Enter runs a block");
    cx.simulate_click(insert.center(), gpui::Modifiers::none());
    wb.read_with(cx, |wb, _| assert_eq!(wb.debug_console.input.value, "po\nlet harborCount = 5\nprint(harborCount"));
    assert!(requests(&host).is_empty());
}

/// repl.ts: the input is a code editor of its own, so the keys bound under `textInputFocus` edit it and move its caret,
/// and leave the editor with the open file as it is.
#[gpui::test]
fn the_inputs_keys_leave_the_open_file_alone(cx: &mut TestAppContext) {
    let (workbench, _receiver, cx) = workbench(cx, json!({}));
    let dir = std::env::temp_dir().join(format!("code-gpui-console-keys-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join("notes.txt"), "file text").unwrap();
    let selection = crate::editor::Selection { anchor: crate::editor::Position::new(0, 2), head: crate::editor::Position::new(0, 4) };
    workbench.update_in(cx, |workbench, window, cx| {
        workbench.load_keybindings(crate::keybindings::default_keybindings(&[]), dir.join("keybindings.json"));
        workbench.open_file(dir.join("notes.txt"), true, window, cx);
        workbench.editors.active_mut().unwrap().set_selections(vec![selection]);
        window.focus(&workbench.debug_console.input_focus, cx);
    });
    cx.run_until_parked();
    let console = |keys: &str, cx: &mut VisualTestContext| {
        cx.simulate_keystrokes(keys);
        cx.run_until_parked();
        workbench.read_with(cx, |workbench, _| {
            let editor = workbench.editors.active().unwrap();
            assert_eq!((editor.document().lines.as_slice(), editor.selection()), (["file text".to_owned()].as_slice(), selection), "after {keys}");
            (workbench.debug_console.input.value.clone(), workbench.debug_console.input.selection)
        })
    };
    cx.simulate_input("one two");
    assert_eq!(console("backspace", cx), ("one tw".into(), (6, 6)));
    assert_eq!(console("left shift-left", cx), ("one tw".into(), (5, 4)));
    assert_eq!(console("delete", cx), ("one w".into(), (4, 4)));
    assert_eq!(console("home", cx), ("one w".into(), (0, 0)));
    assert_eq!(console("shift-end", cx), ("one w".into(), (0, 5)));
    console("escape", cx);
    let word_left = if cfg!(target_os = "macos") { "alt-backspace" } else { "ctrl-backspace" };
    assert_eq!(console(&format!("end {word_left}"), cx).0, "one ");
    std::fs::remove_dir_all(&dir).unwrap();
}

/// repl.ts: a snippet in the console input runs its session there, beside the one of the active editor.
#[gpui::test]
fn a_snippet_in_the_console_input_runs_a_session(cx: &mut TestAppContext) {
    let (workbench, _receiver, cx) = workbench(cx, json!({}));
    workbench.update_in(cx, |workbench, window, cx| {
        workbench.load_keybindings(crate::keybindings::default_keybindings(&[]), std::env::temp_dir().join(format!("code-gpui-console-snippet-keybindings-{}.json", std::process::id())));
        drop(workbench.execute_command("editor.action.insertSnippet", vec![json!({ "snippet": "print(${1:a}, ${2:b}) $TM_FILENAME" })], window, cx));
    });
    cx.run_until_parked();
    cx.simulate_input("x");
    cx.simulate_keystrokes("tab");
    cx.simulate_input("y");
    cx.run_until_parked();
    assert_eq!(workbench.read_with(cx, |workbench, _| workbench.debug_console.input.value.clone()), "print(x, y) replinput");
}
