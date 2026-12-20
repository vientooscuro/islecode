use super::tests::{adapter_traffic, lldb_workbench};
use super::*;
use gpui::{Entity, Modifiers, TestAppContext, VisualTestContext};

fn answer(workbench: &Entity<Workbench>, cx: &mut VisualTestContext, request: &Value, body: Value) {
    workbench.update(cx, |wb, _| {
        wb.debug.sessions[0].accept_response(&json!({
            "type": "response", "request_seq": request["seq"], "success": true, "command": request["command"], "body": body
        }));
    });
    cx.run_until_parked();
}

fn click(cx: &mut VisualTestContext, id: &'static str) {
    let bounds = cx.debug_bounds(id).unwrap_or_else(|| panic!("missing {id}"));
    cx.simulate_click(bounds.center(), Modifiers::none());
    cx.run_until_parked();
}

#[gpui::test]
fn lldb_print_is_a_snapshot_and_copy_or_reuse_never_evaluates_it_again(cx: &mut TestAppContext) {
    let (wb, receiver, cx) = lldb_workbench(cx);
    wb.update_in(cx, |wb, window, cx| {
        wb.debug.sessions[0].capabilities = json!({"supportsClipboardContext":true});
        wb.debug.focus.frame = Some(5);
        wb.evaluate_in_repl("p ports".into(), window, cx);
    });
    let request = adapter_traffic(&receiver).0.remove(0);
    let output = "([Stop]) 1 value {\n  [0] = (name = \"Tórshavn 🛟\", population = 14222)\n}\n";
    answer(&wb, cx, &request, json!({"result":output,"variablesReference":0}));
    assert!(cx.debug_bounds("lldb-node-0-2").is_none());
    click(cx, "lldb-toggle-0-1");
    let name = cx.debug_bounds("lldb-node-0-2").expect("name revealed");
    cx.simulate_mouse_down(name.center(), MouseButton::Right, Modifiers::none());
    let args = wb.read_with(cx, |wb, _| wb.context_menu.as_ref().unwrap().args.clone());
    cx.simulate_keystrokes("escape");
    wb.update_in(cx, |wb, window, cx| {
        drop(wb.execute_command("debug.replCopy", args.clone(), window, cx));
        assert_eq!(cx.read_from_clipboard().unwrap().text().unwrap(), "\"Tórshavn 🛟\"");
        drop(wb.execute_command("islecode.lldb.copyExpression", args.clone(), window, cx));
        assert_eq!(cx.read_from_clipboard().unwrap().text().unwrap(), "ports[0].name");
        wb.debug_console.input.select(2, 7);
        drop(wb.execute_command("islecode.lldb.useInInput", args.clone(), window, cx));
        assert_eq!(wb.debug_console.input.value, "p ports[0].name");
        wb.debug_console.input.undo(false);
        assert_eq!(wb.debug_console.input.value, "p count");
        assert_eq!(wb.repl_visible_content(), format!("p ports\n{output}"));
        let root = vec![json!(0),json!(true),json!(wb.debug.repl[0].id())];
        drop(wb.execute_command("debug.replCopy", root, window, cx));
        assert_eq!(cx.read_from_clipboard().unwrap().text().unwrap(), output);
        drop(wb.execute_command("islecode.lldb.toggleRaw", args.clone(), window, cx));
    });
    cx.run_until_parked();
    assert!(cx.debug_bounds("lldb-node-0-1").is_none());
    wb.update_in(cx, |wb, window, cx| {
        drop(wb.execute_command("islecode.lldb.toggleRaw", args, window, cx));
        drop(wb.execute_command("debug.collapseRepl", vec![], window, cx));
    });
    cx.run_until_parked();
    assert!(cx.debug_bounds("lldb-node-0-1").is_none());
    click(cx, "lldb-toggle-0-0");
    assert!(cx.debug_bounds("lldb-node-0-1").is_some());
    assert!(cx.debug_bounds("lldb-node-0-2").is_none());
    assert!(!adapter_traffic(&receiver).0.iter().any(|request| matches!(request["command"].as_str(), Some("evaluate" | "variables"))));
}

#[gpui::test]
fn lldb_reference_loads_once_and_cannot_read_a_reused_handle_after_a_step(cx: &mut TestAppContext) {
    let (wb, receiver, cx) = lldb_workbench(cx);
    wb.update_in(cx, |wb, window, cx| wb.evaluate_in_repl("island".into(), window, cx));
    let request = adapter_traffic(&receiver).0.remove(0);
    answer(&wb, cx, &request, json!({"result":"Stop","type":"Stop","variablesReference":4294967296u64}));
    click(cx, "lldb-toggle-0-0");
    let sent = adapter_traffic(&receiver).0;
    assert_eq!(sent.len(), 1);
    assert_eq!(sent[0]["command"], "variables");
    assert_eq!(sent[0]["arguments"]["variablesReference"], 4294967296u64);
    click(cx, "lldb-toggle-0-0");
    answer(&wb, cx, &sent[0], json!({"variables":[
        {"name":"name","value":"\"Tórshavn\"","type":"String","evaluateName":"$R0.name"},
        {"name":"weather","value":"Weather","variablesReference":101},
        {"name":"harbor","value":"Harbor","variablesReference":102}
    ]}));
    assert!(cx.debug_bounds("lldb-node-0-1").is_none(), "a late reply must not reopen a folded row");
    click(cx, "lldb-toggle-0-0");
    assert!(cx.debug_bounds("lldb-node-0-1").is_some());
    assert!(adapter_traffic(&receiver).0.is_empty());
    click(cx, "lldb-toggle-0-2");
    let request = adapter_traffic(&receiver).0.remove(0);
    assert_eq!(request["arguments"]["variablesReference"], 101);
    wb.update(cx, |wb, _| wb.debug.sessions[0].continue_threads(None));
    answer(&wb, cx, &request, json!({"variables":[{"name":"stale","value":"0"}]}));
    assert!(cx.debug_bounds("lldb-node-0-4").is_none());
    assert!(cx.debug_bounds("lldb-status-0-2").is_some());
    click(cx, "lldb-toggle-0-3");
    assert!(adapter_traffic(&receiver).0.is_empty());
    assert!(cx.debug_bounds("lldb-status-0-3").is_some());
    click(cx, "lldb-toggle-0-0");
    click(cx, "lldb-toggle-0-0");
    assert!(cx.debug_bounds("lldb-node-0-1").is_some(), "loaded children remain readable");
}

#[gpui::test]
fn lldb_object_keyboard_navigation_preserves_the_command_draft(cx: &mut TestAppContext) {
    let (wb, receiver, cx) = lldb_workbench(cx);
    wb.update_in(cx, |wb, window, cx| wb.evaluate_in_repl("po stops".into(), window, cx));
    let request = adapter_traffic(&receiver).0.remove(0);
    answer(&wb, cx, &request, json!({"result":"▿ 1 element\n  ▿ 0 : Stop\n    - name : \"Havn\"\n\n"}));
    cx.simulate_keystrokes("alt-up");
    wb.update_in(cx, |wb, window, _| assert!(wb.debug_console.focus.is_focused(window)));
    cx.simulate_keystrokes("right right");
    assert!(cx.debug_bounds("lldb-node-0-2").is_some());
    cx.simulate_keystrokes("down ctrl-c");
    wb.update(cx, |_, cx| assert_eq!(cx.read_from_clipboard().unwrap().text().unwrap(), "\"Havn\""));
    cx.simulate_keystrokes("left left");
    assert!(cx.debug_bounds("lldb-node-0-2").is_none());
    cx.simulate_keystrokes("escape");
    wb.update_in(cx, |wb, window, _| {
        assert!(wb.debug_console.input_focus.is_focused(window));
        assert_eq!(wb.debug_console.input.value, "p count");
    });
    assert!(adapter_traffic(&receiver).0.is_empty());
}

#[gpui::test]
fn lldb_output_reference_can_be_cleared_while_loading(cx: &mut TestAppContext) {
    let (wb, receiver, cx) = lldb_workbench(cx);
    wb.update(cx, |wb, cx| {
        wb.debug.repl.push(ReplElement::Variable {
            id: next_repl_id(), session_id: "a".into(), severity: Severity::Info,
            variable: Variable { variables_reference: 8, type_name: Some("Item".into()), ..Default::default() },
        });
        wb.index_lldb_tree(0);
        cx.notify();
    });
    cx.run_until_parked();
    wb.update_in(cx, |wb, window, cx| {
        let args = wb.lldb_row(0, false).args();
        drop(wb.execute_command("islecode.lldb.toggleRaw", args, window, cx));
    });
    cx.run_until_parked();
    click(cx, "lldb-toggle-0-0");
    let request = adapter_traffic(&receiver).0.remove(0);
    wb.update(cx, |wb, cx| {
        wb.clear_repl();
        wb.append_to_repl("a", "new output", Severity::Info, None, cx);
    });
    answer(&wb, cx, &request, json!({"variables":[{"name":"stale","value":"0"}]}));
    assert!(cx.debug_bounds("lldb-node-0-1").is_none());
    assert_eq!(wb.read_with(cx, |wb, _| wb.repl_visible_content()), "new output\n");
}

#[gpui::test]
fn lldb_lazy_evaluations_wait_for_expansion_and_do_not_survive_clear(cx: &mut TestAppContext) {
    let (wb, receiver, cx) = lldb_workbench(cx);
    let lazy = json!({"result":"","type":"Item","variablesReference":8,"presentationHint":{"lazy":true}});
    wb.update_in(cx, |wb, window, cx| wb.evaluate_in_repl("item".into(), window, cx));
    let request = adapter_traffic(&receiver).0.remove(0);
    wb.update(cx, |wb, _| wb.clear_repl());
    answer(&wb, cx, &request, lazy.clone());
    assert!(adapter_traffic(&receiver).0.is_empty());
    wb.update_in(cx, |wb, window, cx| wb.evaluate_in_repl("other".into(), window, cx));
    let request = adapter_traffic(&receiver).0.remove(0);
    answer(&wb, cx, &request, lazy);
    assert!(adapter_traffic(&receiver).0.is_empty());
    click(cx, "lldb-toggle-0-0");
    let requests = adapter_traffic(&receiver).0;
    assert_eq!(requests.len(), 1);
    assert_eq!(requests[0]["arguments"]["variablesReference"], 8);
}
