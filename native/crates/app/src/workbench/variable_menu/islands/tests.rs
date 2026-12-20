use std::sync::mpsc::Receiver;

use gpui::{Entity, Modifiers, MouseButton, TestAppContext, VisualTestContext, px};
use serde_json::{Value, json};

use super::super::tests::{respond, sent_request, stopped_session};
use super::*;
use crate::host_sync::HostMessage;
use crate::workbench::debug_view::Editing;
use crate::workbench::islands::tests::{run, shown};

fn put_locals(wb: &mut Workbench, reference: i64) {
    wb.debug.scopes = vec![Variable { name: "Locals".into(), variables_reference: reference, ..Default::default() }];
    let rows = [
        json!({"name":"counter","type":"Int","value":"42","evaluateName":"counter","memoryReference":"0xa10"}),
        json!({"name":"items","type":"[String : Item]","value":"1 key/value pair","evaluateName":"items","variablesReference":10,"indexedVariables":1}),
        json!({"name":"active","type":"Bool","value":"1 true","evaluateName":"active","presentationHint":{"attributes":["readOnly"]}}),
    ];
    wb.debug.children.insert(("s".into(), reference), rows.iter().map(Variable::from_dap).collect());
    wb.debug_view.expanded.insert("scope/Locals".into());
    wb.index_variables();
}

fn paused(cx: &mut TestAppContext) -> (Entity<Workbench>, &mut VisualTestContext, Receiver<HostMessage>) {
    let (wb, cx, host) = stopped_session(cx, json!({"supportsSetVariable":true,"supportsReadMemoryRequest":true}));
    wb.update_in(cx, |wb, window, cx| {
        {
            let mut settings = wb.settings.lock().unwrap();
            settings.configuration.has_workspace = true;
            settings.configuration.workspace.set_value("rscode.design", json!("islands"));
            settings.configuration.layers_changed();
        }
        wb.load_keybindings(crate::keybindings::default_keybindings(&[]), "/nonexistent/User/keybindings.json".into());
        wb.debug.sessions[0].configuration["type"] = json!("lldb-dap");
        wb.debug.sessions[0].unresolved_configuration = json!({"type":"rscode-xcode"});
        put_locals(wb, 4);
        wb.show_debug_view(cx);
        wb.open_debug_console(false, window, cx);
        cx.notify();
    });
    cx.run_until_parked();
    host.try_iter().for_each(drop);
    (wb, cx, host)
}

fn open(cx: &mut VisualTestContext, key: &str) {
    let bounds = shown(cx, key).unwrap_or_else(|| panic!("no row for {key}"));
    let mut point = bounds.center();
    if key == "isle-variable-content" {
        point.y = bounds.bottom() - px(5.);
    }
    cx.simulate_mouse_down(point, MouseButton::Right, Modifiers::none());
    cx.simulate_mouse_up(point, MouseButton::Right, Modifiers::none());
    cx.run_until_parked();
}

fn choose(wb: &Entity<Workbench>, cx: &mut VisualTestContext, id: &str) {
    wb.update_in(cx, |wb, window, cx| {
        let items = &wb.context_menu.as_ref().expect("open menu").levels[0].actions;
        let matches = |action: &MenuAction| matches!(action, MenuAction::Command { id: name, enabled: true, .. } if name == id);
        let item = items.iter().enumerate().find_map(|(index, action)| match action {
            MenuAction::Submenu { actions, .. } => actions.iter().position(matches).map(|child| (index, Some(child))),
            _ => matches(action).then_some((index, None)),
        }).unwrap_or_else(|| panic!("missing enabled item {id} in {items:?}"));
        wb.run_context_menu_item(0, item.0, false, window, cx);
        if let Some(index) = item.1 {
            wb.run_context_menu_item(1, index, false, window, cx);
        }
    });
    cx.run_until_parked();
}

fn dap(host: &Receiver<HostMessage>) -> Vec<Value> {
    host.try_iter().filter(|msg| msg.method == "$sendDAMessage").map(|msg| msg.args[1].clone()).collect()
}

const COUNTER: &str = "scope/Locals/counter";
const ITEMS: &str = "scope/Locals/items";

#[gpui::test]
fn right_click_formats_just_that_row_and_keeps_the_original_for_editing(cx: &mut TestAppContext) {
    let (wb, cx, host) = paused(cx);
    open(cx, "scope/Locals/active");
    wb.read_with(cx, |wb, _| {
        let actions = &wb.context_menu.as_ref().unwrap().levels[0].actions;
        assert!(actions.iter().any(|item| matches!(item, MenuAction::Command {id, enabled:false, ..} if id == EDIT)));
    });
    choose(&wb, cx, COPY);
    assert_eq!(cx.read_from_clipboard().unwrap().text().as_deref(), Some("1 true"));
    open(cx, COUNTER);
    wb.read_with(cx, |wb, _| {
        let actions = &wb.context_menu.as_ref().unwrap().levels[0].actions;
        assert!(actions.iter().any(|item| matches!(item, MenuAction::Command {id, enabled:true, ..} if id == MEMORY)));
    });
    choose(&wb, cx, "islecode.debug.format.hex");
    let call = sent_request(&host, "evaluate");
    assert_eq!(call["arguments"], json!({"expression":"frame variable -Y -D 0 -f x -- counter","frameId":9,"context":"repl"}));
    respond(&wb, cx, &call, true, json!({"result":"(Int) counter = 0x000000000000002a {...}\n"}));
    wb.read_with(cx, |wb, _| {
        assert_eq!(wb.debug_view.variables.formats.value(COUNTER), Some("0x000000000000002a"));
        assert!(wb.debug_view.variables.formats.value(ITEMS).is_none());
        assert_eq!(wb.debug.children[&("s".into(), 4)][0].value, "42");
        assert!(wb.debug.repl.is_empty());
    });
    open(cx, COUNTER);
    choose(&wb, cx, COPY);
    assert_eq!(cx.read_from_clipboard().unwrap().text().as_deref(), Some("0x000000000000002a"));
    open(cx, COUNTER);
    choose(&wb, cx, EDIT);
    wb.read_with(cx, |wb, _| assert_eq!(wb.debug_view.input.value, "42"));
    assert!(dap(&host).is_empty(), "copy and edit do not evaluate or refresh the frame");
}

#[gpui::test]
fn a_late_data_breakpoint_reply_cannot_replace_the_clicked_menu(cx: &mut TestAppContext) {
    let (wb, cx, host) = paused(cx);
    wb.update(cx, |wb, _| wb.debug.sessions[0].capabilities["supportsDataBreakpoints"] = json!(true));
    open(cx, COUNTER);
    let late = sent_request(&host, "dataBreakpointInfo");
    open(cx, ITEMS);
    let current = sent_request(&host, "dataBreakpointInfo");
    respond(&wb, cx, &late, true, json!({"dataId":"old","accessTypes":["write"]}));
    wb.read_with(cx, |wb, _| assert!(wb.context_menu.is_none()));
    respond(&wb, cx, &current, false, json!({"error":{"format":"unavailable"}}));
    choose(&wb, cx, COPY);
    assert_eq!(cx.read_from_clipboard().unwrap().text().as_deref(), Some("1 key/value pair"));
}

#[gpui::test]
fn summary_accept_validates_before_sending_and_clear_restores_the_adapter(cx: &mut TestAppContext) {
    let (wb, cx, host) = paused(cx);
    open(cx, ITEMS);
    choose(&wb, cx, SUMMARY);
    let edit = |text: &str, cx: &mut VisualTestContext| {
        wb.update_in(cx, |wb, window, cx| drop(wb.with_current_quick_input(window, cx, |input| input.set_value(text.into()))));
        cx.run_until_parked();
    };
    edit("bad ${script.var:call}", cx);
    run(&wb, "quickInput.accept", cx);
    wb.read_with(cx, |wb, _| assert_eq!(wb.quick_inputs.current().unwrap().severity, Severity::Error));
    edit("Items: ${svar%#}", cx);
    assert!(dap(&host).is_empty(), "ignore drafts");
    run(&wb, "quickInput.accept", cx);
    let call = sent_request(&host, "evaluate");
    assert_eq!(call["arguments"]["expression"], "frame variable -D 0 -z '[[isle-summary:Items: ${svar%#}:isle-summary]]' -- items");
    respond(&wb, cx, &call, true, json!({"result":"([String : Item]) items = [[isle-summary:Items: 1:isle-summary]] {...}\n"}));
    wb.read_with(cx, |wb, _| assert_eq!(wb.debug_view.variables.formats.value(ITEMS), Some("Items: 1")));
    open(cx, ITEMS);
    choose(&wb, cx, SUMMARY);
    wb.read_with(cx, |wb, _| assert_eq!(wb.quick_inputs.current().unwrap().input_box.value, "Items: ${svar%#}"));
    edit("", cx);
    run(&wb, "quickInput.accept", cx);
    wb.read_with(cx, |wb, _| assert_eq!(wb.debug_view.variables.formats.value(ITEMS), None));
    assert!(dap(&host).is_empty());
}

#[gpui::test]
fn formatting_survives_a_step_but_late_replies_and_other_frames_do_not(cx: &mut TestAppContext) {
    let (wb, cx, host) = paused(cx);
    open(cx, COUNTER);
    choose(&wb, cx, "islecode.debug.format.hex");
    let first = sent_request(&host, "evaluate");
    respond(&wb, cx, &first, true, json!({"result":"(Int) counter = 0x2a {...}\n"}));
    let step = |reference, frame, cx: &mut VisualTestContext| {
        wb.update(cx, |wb, cx| {
            wb.clear_debug_variables();
            wb.debug.focus.frame = Some(frame);
            put_locals(wb, reference);
            cx.notify();
        });
        cx.run_until_parked();
    };
    step(40, 9, cx);
    let stale = sent_request(&host, "evaluate");
    step(80, 9, cx);
    let fresh = sent_request(&host, "evaluate");
    respond(&wb, cx, &fresh, true, json!({"result":"(Int) counter = 0x2c {...}\n"}));
    respond(&wb, cx, &stale, true, json!({"result":"(Int) counter = 0x2b {...}\n"}));
    wb.read_with(cx, |wb, _| assert_eq!(wb.debug_view.variables.formats.value(COUNTER), Some("0x2c")));
    step(4, 11, cx);
    assert!(dap(&host).is_empty());
    wb.read_with(cx, |wb, _| assert!(wb.debug_view.variables.formats.value(COUNTER).is_none()));
}

#[gpui::test]
fn raw_and_sort_on_empty_space_leave_adapter_order_unchanged_and_accept_new_watches(cx: &mut TestAppContext) {
    let (wb, cx, host) = paused(cx);
    open(cx, "isle-variable-content");
    choose(&wb, cx, "islecode.debug.sort.type");
    assert!(shown(cx, "scope/Locals/active").unwrap().top() < shown(cx, COUNTER).unwrap().top());
    open(cx, "isle-variable-content");
    choose(&wb, cx, TYPES);
    assert!(shown(cx, "scope/Locals/counter/type").is_none());
    open(cx, "isle-variable-content");
    choose(&wb, cx, RAW);
    let calls = dap(&host);
    assert_eq!(calls.len(), 1);
    assert!(calls[0]["arguments"]["expression"].as_str().unwrap().starts_with("frame variable -R -D 1 -- "));
    respond(&wb, cx, &calls[0], true, json!({"result":"(Swift.Bool) active = {\n  _value = 1\n}\n(Swift.Int) counter = 42 {\n  _value = 42\n}\nerror: missing items\n"}));
    wb.read_with(cx, |wb, _| {
        assert_eq!(wb.debug.children[&("s".into(), 4)][0].name, "counter");
        assert_eq!(wb.debug_view.variables.formats.value("scope/Locals/active"), Some("{ _value = 1 }"));
        assert_eq!(wb.debug_view.variables.formats.value(ITEMS), None);
    });
    open(cx, COUNTER);
    choose(&wb, cx, RAW);
    open(cx, "isle-variable-content");
    choose(&wb, cx, ADD);
    assert!(shown(cx, "watch/new").is_some());
    wb.read_with(cx, |wb, _| assert_eq!(wb.debug_view.editing, Some(Editing::NewWatch)));
    assert!(dap(&host).is_empty());
    cx.simulate_keystrokes("escape");
    open(cx, "isle-variable-content");
    choose(&wb, cx, ADD);
    assert!(shown(cx, "watch/new").is_some());
}

#[gpui::test]
fn watch_sort_keeps_ids_with_rows_and_equal_paths_share_raw_results(cx: &mut TestAppContext) {
    let (wb, cx, host) = paused(cx);
    let keys = wb.update(cx, |wb, cx| {
        wb.debug_view.variables.expressions = true;
        let keys = [("counter", "42"), ("counter", "42"), ("delta", "-1")].map(|(name, value)| {
            let id = wb.debug.model.add_watch_expression(name);
            wb.debug.watch_values.insert(id.clone(), Variable { name: name.into(), value: value.into(), ..Default::default() });
            format!("watch/{id}")
        });
        cx.notify();
        keys
    });
    cx.run_until_parked();
    open(cx, &keys[2]);
    choose(&wb, cx, "islecode.debug.sort.value");
    assert!(shown(cx, &keys[2]).unwrap().top() < shown(cx, &keys[0]).unwrap().top());
    open(cx, &keys[0]);
    choose(&wb, cx, RAW);
    let call = sent_request(&host, "evaluate");
    respond(&wb, cx, &call, true, json!({"result":"(Int) delta = -1\n(Int) counter = 42\n"}));
    wb.read_with(cx, |wb, _| {
        assert_eq!(wb.debug_view.variables.formats.value(&keys[1]), Some("42"));
        assert_eq!(wb.debug_view.variables.formats.value(&keys[0]), Some("42"));
        assert_eq!(wb.debug.model.watch_expressions[0].name, "counter");
    });
    open(cx, &keys[0]);
    choose(&wb, cx, "islecode.debug.sort.declaration");
    assert!(shown(cx, &keys[2]).unwrap().top() > shown(cx, &keys[0]).unwrap().top());
    assert!(dap(&host).is_empty());
}

#[gpui::test]
fn raw_batches_only_request_rows_near_the_viewport(cx: &mut TestAppContext) {
    let (wb, cx, host) = paused(cx);
    wb.update(cx, |wb, cx| {
        let rows = (0..100).map(|i| Variable { name: format!("v{i}"), value: i.to_string(), ..Default::default() }).collect();
        wb.debug.children.insert(("s".into(), 4), rows);
        wb.index_variables();
        cx.notify();
    });
    cx.run_until_parked();
    open(cx, "scope/Locals/v0");
    choose(&wb, cx, RAW);
    let calls = dap(&host);
    assert!(!calls.is_empty());
    for call in calls {
        let command = call["arguments"]["expression"].as_str().unwrap();
        let paths = command.strip_prefix("frame variable -R -D 1 -- ").unwrap();
        assert!(paths.split(' ').count() <= 12 && !paths.contains("v99"));
        respond(&wb, cx, &call, false, json!({"error":{"format":"unsupported"}}));
    }
    assert!(dap(&host).is_empty(), "a failed dump must not loop on repaint");
}

#[gpui::test]
fn synthetic_dictionary_fields_use_the_full_path_for_description_and_watch(cx: &mut TestAppContext) {
    let (wb, cx, host) = paused(cx);
    wb.update(cx, |wb, cx| {
        for (reference, row) in [
            (10, json!({"name":"[0]","type":"(key: String, value: Item)","variablesReference":11})),
            (11, json!({"name":"value","type":"Item","variablesReference":12})),
            (12, json!({"name":"count","value":"12","type":"Int"})),
        ] {
            wb.debug.children.insert(("s".into(), reference), vec![Variable::from_dap(&row)]);
        }
        wb.debug_view.expanded.extend([ITEMS, "scope/Locals/items/[0]", "scope/Locals/items/[0]/value"].map(str::to_owned));
        wb.index_variables();
        cx.notify();
    });
    cx.run_until_parked();
    let key = "scope/Locals/items/[0]/value/count";
    open(cx, key);
    choose(&wb, cx, LLDB_PRINT);
    assert_eq!(sent_request(&host, "evaluate")["arguments"]["expression"], "frame variable -O -- items[0].value.count");
    open(cx, key);
    choose(&wb, cx, WATCH);
    let call = sent_request(&host, "evaluate");
    assert_eq!(call["arguments"], json!({"expression":"items[0].value.count","frameId":9,"context":"watch"}));
    respond(&wb, cx, &call, true, json!({"result":"12","type":"Int"}));
    let id = wb.read_with(cx, |wb, _| wb.debug.model.watch_expressions[0].id.clone());
    open(cx, &format!("watch/{id}"));
    choose(&wb, cx, DELETE);
    wb.read_with(cx, |wb, _| assert!(wb.debug.model.watch_expressions.is_empty()));
}

#[test]
fn lldb_formats_validate_substitutions_and_never_fall_back_to_a_synthetic_leaf() {
    for valid in ["", "name=${var.name} (${svar%#} elements)", "id=${var[0].value.id%x}", "${*var.ptr}", "${var._value%u}"] {
        assert!(value::validate_summary(valid).is_ok(), "{valid}");
    }
    for invalid in ["bad '", "\x60x\x60", "one\ntwo", "${script.var:call}", "${var[]}", "${var%bad}", "${var.field()}", "${var", "\\x0a"] {
        assert!(value::validate_summary(invalid).is_err(), "{invalid}");
    }
    let field = Variable { name: "name".into(), ..Default::default() };
    assert_eq!(value::path("scope/Locals/dict/[0]/value/[3]/value/name", &field, None).as_deref(), Some("dict[0].value[3].value.name"));
    assert_eq!(value::path("watch/w/[2]/name", &field, Some("items")).as_deref(), Some("items[2].name"));
    assert!(value::path("watch/w/name", &field, Some("other()")).is_none());
    assert!(value::path("scope/Locals/foo%2Fbar/name", &field, None).is_none());
    let injected = Variable { evaluate_name: Some("self.name\nquit".into()), ..field };
    assert!(value::path("scope/Locals/self/name", &injected, None).is_none());
}

#[gpui::test]
fn recursive_calls_keep_separate_formats_across_frame_id_changes(cx: &mut TestAppContext) {
    use crate::debug::session::{StackFrame, Thread};

    let (wb, cx, host) = paused(cx);
    let stop = |ids: &[i64], focus: i64, cx: &mut VisualTestContext| {
        wb.update(cx, |wb, cx| {
            wb.clear_debug_variables();
            wb.debug_view.variables.formats.begin_stop("s");
            wb.debug.sessions[0].threads = vec![Thread {
                id: 1, stopped: true,
                frames: ids.iter().map(|&id| StackFrame {
                    id, name: "visit(_:)".into(), source: json!({"path":"/model.swift"}), ..Default::default()
                }).collect(),
                ..Default::default()
            }];
            wb.debug.focus.frame = Some(focus);
            put_locals(wb, 4);
            cx.notify();
        });
        cx.run_until_parked();
    };
    stop(&[9, 8], 9, cx);
    open(cx, COUNTER);
    choose(&wb, cx, "islecode.debug.format.hex");
    let call = sent_request(&host, "evaluate");
    respond(&wb, cx, &call, true, json!({"result":"(Int) counter = 0x2a"}));
    stop(&[9, 8], 8, cx);
    assert!(dap(&host).is_empty(), "the caller has no formatter");
    stop(&[91, 90, 89], 91, cx);
    assert!(dap(&host).is_empty(), "a recursive callee has no formatter");
    stop(&[91, 90, 89], 90, cx);
    let call = sent_request(&host, "evaluate");
    assert_eq!(call["arguments"]["frameId"], 90);
    respond(&wb, cx, &call, true, json!({"result":"(Int) counter = 0x2b"}));
    wb.read_with(cx, |wb, _| assert_eq!(wb.debug_view.variables.formats.value(COUNTER), Some("0x2b")));

    let page: Vec<_> = (1..=20).rev().collect();
    stop(&page, 20, cx);
    open(cx, COUNTER);
    choose(&wb, cx, "islecode.debug.format.hex");
    let call = sent_request(&host, "evaluate");
    respond(&wb, cx, &call, true, json!({"result":"(Int) counter = 0x2c"}));
    stop(&page, 20, cx);
    assert!(dap(&host).is_empty(), "a repeated prefix without totalFrames cannot identify the same invocation");
}

#[gpui::test]
fn copy_uses_the_rendered_summary_and_running_watch_expression(cx: &mut TestAppContext) {
    let (wb, cx, host) = paused(cx);
    wb.update(cx, |wb, cx| {
        wb.debug.children.get_mut(&("s".into(), 4)).unwrap()[1].value.clear();
        cx.notify();
    });
    cx.run_until_parked();
    open(cx, ITEMS);
    choose(&wb, cx, SUMMARY);
    wb.update_in(cx, |wb, window, cx| drop(wb.with_current_quick_input(window, cx, |input| input.set_value("One".into()))));
    run(&wb, "quickInput.accept", cx);
    let call = sent_request(&host, "evaluate");
    respond(&wb, cx, &call, true, json!({"result":"(Item) items = [[isle-summary:One:isle-summary]] {...}"}));
    open(cx, ITEMS);
    choose(&wb, cx, COPY);
    assert_eq!(cx.read_from_clipboard().unwrap().text().as_deref(), Some("One"));

    let id = wb.update(cx, |wb, cx| {
        wb.clear_debug_variables();
        wb.debug.focus.frame = None;
        wb.debug_view.variables.expressions = true;
        cx.notify();
        wb.debug.model.add_watch_expression("counter + 1")
    });
    cx.run_until_parked();
    open(cx, &format!("watch/{id}"));
    choose(&wb, cx, "debug.copyWatchExpression");
    assert_eq!(cx.read_from_clipboard().unwrap().text().as_deref(), Some("counter + 1"));
    assert!(dap(&host).is_empty());
}

#[gpui::test]
fn queued_lldb_formats_recheck_trust_and_adapter_before_dispatch(cx: &mut TestAppContext) {
    let (wb, cx, host) = paused(cx);
    open(cx, COUNTER);
    let queue = |wb: &mut Workbench, window: &mut Window, cx: &mut Context<Workbench>| {
        let mut requests = Vec::new();
        wb.collect_variable_format(COUNTER, &wb.debug.children[&("s".into(), 4)][0], &mut requests);
        assert_eq!(requests.len(), 1);
        wb.defer_variable_formats(requests, window, cx);
    };
    wb.update_in(cx, |wb, window, cx| {
        wb.toggle_raw_variables(cx);
        queue(wb, window, cx);
        wb.workspace_trust.enabled = true;
        wb.workspace_trust.set_workspace_trust(false, &mut wb.workspace_storage.lock().unwrap(), false).unwrap();
    });
    cx.run_until_parked();
    choose(&wb, cx, "islecode.debug.format.hex");
    assert!(dap(&host).is_empty(), "neither the old menu nor a queued batch can run after revocation");
    wb.update_in(cx, |wb, window, cx| {
        wb.workspace_trust.set_workspace_trust(true, &mut wb.workspace_storage.lock().unwrap(), true).unwrap();
        assert!(wb.repl_writable());
        queue(wb, window, cx);
        wb.debug.sessions[0].configuration["type"] = json!("other");
        cx.notify();
    });
    cx.run_until_parked();
    assert!(dap(&host).is_empty(), "a different adapter never receives an LLDB command");
}

fn invalidate(wb: &Entity<Workbench>, cx: &mut VisualTestContext) {
    let event = json!({"type":"event","event":"invalidated","body":{"areas":["variables"],"threadId":1,"stackFrameId":9}});
    let accept = exthost::session::ForwardedRequest {
        req: 1, proxy: "MainThreadDebugService", method: "$acceptDAMessage".into(), args: vec![json!(1), event],
    };
    wb.update_in(cx, |wb, window, cx| drop(wb.handle_debug_request(accept, window, cx)));
    cx.run_until_parked();
}

#[gpui::test]
fn repeated_invalidation_after_evaluate_preserves_scopes_without_a_format_loop(cx: &mut TestAppContext) {
    let (wb, cx, host) = paused(cx);
    let refresh = |cx: &mut VisualTestContext| {
        invalidate(&wb, cx);
        let scopes = sent_request(&host, "scopes");
        respond(&wb, cx, &scopes, true, json!({"scopes":[{"name":"Locals","variablesReference":4}]}));
        let rows = sent_request(&host, "variables");
        respond(&wb, cx, &rows, true, json!({"variables":[{"name":"counter","value":"43","type":"Int"}]}));
    };
    open(cx, COUNTER);
    choose(&wb, cx, RAW);
    let stale = sent_request(&host, "evaluate");
    refresh(cx);
    let retry = sent_request(&host, "evaluate");
    respond(&wb, cx, &stale, true, json!({"result":"(Int) counter = 42"}));
    respond(&wb, cx, &retry, true, json!({"result":"(Int) counter = 43"}));
    refresh(cx);
    assert!(dap(&host).is_empty(), "the second echoed invalidation must not trigger another evaluate");
    wb.read_with(cx, |wb, _| assert_eq!(wb.debug.children[&("s".into(), 4)][0].value, "43"));
    wb.update(cx, |wb, cx| {
        wb.clear_debug_variables();
        put_locals(wb, 5);
        cx.notify();
    });
    cx.run_until_parked();
    let next = sent_request(&host, "evaluate");
    assert!(next["arguments"]["expression"].as_str().unwrap().starts_with("frame variable -R"));
}

#[gpui::test]
fn echoed_watch_invalidation_stops_until_an_explicit_refresh(cx: &mut TestAppContext) {
    let (wb, cx, host) = paused(cx);
    let refresh = |cx: &mut VisualTestContext| {
        wb.update_in(cx, |wb, window, cx| wb.refresh_focus(window, cx));
        cx.run_until_parked();
    };
    wb.update(cx, |wb, _| drop(wb.debug.model.add_watch_expression("counter")));
    refresh(cx);
    for _ in 0..2 {
        let watch = sent_request(&host, "evaluate");
        assert_eq!(watch["arguments"]["context"], "watch");
        respond(&wb, cx, &watch, true, json!({"result":"42"}));
        invalidate(&wb, cx);
    }
    let calls = dap(&host);
    assert_eq!(calls.len(), 1);
    assert_eq!(calls[0]["command"], "scopes");
    refresh(cx);
    assert_eq!(sent_request(&host, "evaluate")["arguments"]["context"], "watch");
}
