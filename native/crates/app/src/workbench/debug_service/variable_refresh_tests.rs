//! DAP traffic when the Variables, Watch and REPL views switch between paused frames.

use std::sync::mpsc::Receiver;

use super::*;
use crate::host_sync::HostMessage;
use crate::workbench::variable_menu::tests::{respond, sent_request, stopped_session};
use gpui::{Entity, TestAppContext, VisualTestContext};

fn scopes() -> Value {
    json!({ "scopes": [{ "name": "Locals", "variablesReference": 4 }] })
}

fn old_rows(wb: &mut Workbench) {
    wb.debug.scopes = vec![Variable::from_dap(&scopes()["scopes"][0])];
    wb.debug_view.expanded.insert("scope/Locals".into());
    let old = Variable { name: "old".into(), value: "old".into(), variables_reference: 7, ..Variable::default() };
    wb.debug.children.insert(("s".into(), 4), vec![old.clone()]);
    wb.debug.watch_values.insert("w".into(), old);
}

fn requests(host: &Receiver<HostMessage>) -> Vec<Value> {
    host.try_iter().filter(|msg| msg.method == "$sendDAMessage").map(|msg| msg.args[1].clone()).collect()
}

fn variables(host: &Receiver<HostMessage>, expected: &[i64]) -> Vec<Value> {
    let mut calls = requests(host);
    calls.sort_by_key(|call| call["arguments"]["variablesReference"].as_i64());
    let actual: Vec<_> = calls.iter().map(|call| {
        assert_eq!(call["command"], "variables");
        call["arguments"]["variablesReference"].as_i64().unwrap()
    }).collect();
    assert_eq!(actual, expected);
    calls
}

fn invalidate(wb: &Entity<Workbench>, cx: &mut VisualTestContext, session: &str, frame: i64) {
    let event = json!({ "event": "invalidated", "body": { "areas": ["variables"], "threadId": 1, "stackFrameId": frame } });
    wb.update_in(cx, |wb, window, cx| wb.accept_adapter_event(session, &event, window, cx));
    cx.run_until_parked();
}

/// variablesView.ts restores the expanded paths on setInput. The adapter can change every reference.
#[gpui::test]
fn a_new_frame_reloads_just_the_expanded_scope_and_watch_paths(cx: &mut TestAppContext) {
    let (wb, cx, host) = stopped_session(cx, json!({}));
    wb.update_in(cx, |wb, window, cx| {
        old_rows(wb);
        wb.debug.model.watch_expressions.push(crate::debug::WatchExpression { id: "w".into(), name: "app".into() });
        wb.debug_view.variables_view_created = true;
        wb.debug_view.expanded.extend(["scope/Registers", "scope/Locals/self", "scope/Locals/self/foo", "watch/w", "watch/w/model"].map(String::from));
        wb.set_debug_focus(DebugFocus { frame: Some(10), ..wb.debug.focus.clone() }, Reveal::No, window, cx);
    });
    let scope = sent_request(&host, "scopes");
    let watch = sent_request(&host, "evaluate");
    assert_eq!(scope["arguments"]["frameId"], 10);
    assert_eq!(watch["arguments"]["context"], "watch");
    respond(&wb, cx, &scope, true, json!({ "scopes": [
        { "name": "Locals", "variablesReference": 40 },
        { "name": "Registers", "variablesReference": 50, "expensive": true },
        { "name": "Other", "variablesReference": 51, "expensive": true }
    ] }));
    let roots = variables(&host, &[40, 50]);
    wb.update(cx, |wb, _| {
        wb.debug_view.expanded.remove("scope/Registers");
        wb.debug_view.expanded.insert("scope/Registers/group".into());
    });
    respond(&wb, cx, &roots[1], true, json!({ "variables": [{ "name": "group", "variablesReference": 52 }] }));
    variables(&host, &[]);
    respond(&wb, cx, &roots[0], true, json!({ "variables": [
        { "name": "self", "variablesReference": 60 }, { "name": "unused", "variablesReference": 61 }
    ] }));
    let this = variables(&host, &[60]);
    respond(&wb, cx, &watch, true, json!({ "result": "App", "variablesReference": 70 }));
    let app = variables(&host, &[70]);
    respond(&wb, cx, &app[0], true, json!({ "variables": [{ "name": "model", "variablesReference": 80 }] }));
    let shared = variables(&host, &[80]);
    respond(&wb, cx, &this[0], true, json!({ "variables": [{ "name": "foo", "variablesReference": 80 }] }));
    variables(&host, &[]);
    respond(&wb, cx, &shared[0], true, json!({ "variables": [{ "name": "value", "value": "42" }] }));
    wb.read_with(cx, |wb, _| assert_eq!(wb.debug.children[&("s".into(), 80)][0].value, "42"));
}

#[gpui::test]
fn watch_results_disappear_at_frame_change_and_resume_before_the_adapter_replies(cx: &mut TestAppContext) {
    let (wb, cx, host) = stopped_session(cx, json!({}));
    wb.update_in(cx, |wb, window, cx| {
        old_rows(wb);
        wb.debug.model.watch_expressions.push(crate::debug::WatchExpression { id: "w".into(), name: "app".into() });
        wb.set_debug_focus(DebugFocus { frame: Some(10), ..wb.debug.focus.clone() }, Reveal::No, window, cx);
        assert!(wb.debug.watch_values.is_empty(), "old watch still interactive in another frame");
    });
    let scope = sent_request(&host, "scopes");
    let watch = sent_request(&host, "evaluate");
    respond(&wb, cx, &scope, true, scopes());
    respond(&wb, cx, &watch, true, json!({ "result": "new", "variablesReference": 20 }));
    wb.update_in(cx, |wb, window, cx| {
        assert_eq!(wb.debug.watch_values["w"].value, "new");
        drop(wb.execute_command("workbench.action.debug.stepOver", vec![], window, cx));
        assert!(wb.debug.focus.frame.is_none());
        assert!(wb.debug.watch_values.is_empty());
        old_rows(wb);
        wb.debug.focus.frame = Some(10);
        wb.threads_continued("s", Some(1), cx);
        assert!(wb.debug.watch_values.is_empty());
    });
}

#[gpui::test]
fn stale_scopes_and_lazy_watch_results_cannot_follow_a_session_switch(cx: &mut TestAppContext) {
    let (wb, cx, host) = stopped_session(cx, json!({}));
    wb.update_in(cx, |wb, window, cx| {
        wb.debug.model.watch_expressions.push(crate::debug::WatchExpression { id: "w".into(), name: "app".into() });
        wb.debug_view.expanded.extend(["scope/Locals".into(), "watch/w".into()]);
        wb.refresh_focus(window, cx);
    });
    let scope = sent_request(&host, "scopes");
    let watch = sent_request(&host, "evaluate");
    wb.update_in(cx, |wb, window, cx| {
        old_rows(wb);
        wb.debug.sessions.push(Session::new("other".into(), 2, json!({}), json!({}), None, json!({})));
        wb.set_debug_focus(DebugFocus { session: Some("other".into()), ..wb.debug.focus.clone() }, Reveal::No, window, cx);
        assert!(wb.debug.watch_values.is_empty());
    });
    assert_eq!(requests(&host).len(), 2, "refresh both views of the new session");
    respond(&wb, cx, &scope, true, scopes());
    respond(&wb, cx, &watch, true, json!({ "result": "old", "variablesReference": 90, "presentationHint": { "lazy": true } }));
    assert!(requests(&host).is_empty(), "do not evaluate the old lazy handle");
    wb.read_with(cx, |wb, _| assert!(wb.debug.scopes.is_empty() && wb.debug.watch_values.is_empty() && wb.debug.children.is_empty()));
}

#[gpui::test]
fn ending_the_focused_session_requests_the_other_stopped_frames_variables(cx: &mut TestAppContext) {
    let (wb, cx, host) = stopped_session(cx, json!({}));
    wb.update_in(cx, |wb, window, cx| {
        old_rows(wb);
        wb.debug.model.watch_expressions.push(crate::debug::WatchExpression { id: "w".into(), name: "app".into() });
        let mut other = Session::new("other".into(), 2, json!({ "name": "other", "type": "node" }), json!({}), None, json!({}));
        other.initialized = true;
        other.set_threads(&[json!({ "id": 2, "name": "main" })]);
        other.threads[0].stopped = true;
        other.threads[0].frames.push(StackFrame { id: 12, ..Default::default() });
        wb.debug.sessions.push(other);
        wb.session_ended("s", window, cx);
        assert_eq!(wb.debug.focus.frame, Some(12));
        assert!(wb.debug.watch_values.is_empty() && wb.debug.children.is_empty());
    });
    let requests: Vec<_> = host.try_iter().filter(|msg| msg.method == "$sendDAMessage").map(|msg| {
        assert_eq!(msg.args[0], 2);
        assert_eq!(msg.args[1]["arguments"]["frameId"], 12);
        msg.args[1]["command"].clone()
    }).collect();
    assert_eq!(requests, [json!("scopes"), json!("evaluate")]);
}

#[gpui::test]
fn invalidation_reloads_reused_references_and_ignores_late_children(cx: &mut TestAppContext) {
    let (wb, cx, host) = stopped_session(cx, json!({}));
    wb.update_in(cx, |wb, window, cx| {
        wb.debug_view.expanded.insert("scope/Locals".into());
        wb.fetch_children("s", 4, window, cx);
    });
    let old = variables(&host, &[4]);
    invalidate(&wb, cx, "s", 9);
    let scope = sent_request(&host, "scopes");
    respond(&wb, cx, &scope, true, scopes());
    let fresh = variables(&host, &[4]);
    for (request, value) in [(&fresh[0], "new"), (&old[0], "stale")] {
        respond(&wb, cx, request, true, json!({ "variables": [{ "name": "value", "value": value }] }));
    }
    wb.read_with(cx, |wb, _| assert_eq!(wb.debug.children[&("s".into(), 4)][0].value, "new"));
    variables(&host, &[]);
}

#[gpui::test]
fn a_repl_evaluation_updates_locals_even_when_the_scope_reference_is_unchanged(cx: &mut TestAppContext) {
    let (wb, cx, host) = stopped_session(cx, json!({}));
    wb.update_in(cx, |wb, window, cx| {
        old_rows(wb);
        wb.evaluate_in_repl("x = 1".into(), window, cx);
    });
    let eval = sent_request(&host, "evaluate");
    respond(&wb, cx, &eval, true, json!({ "result": "1" }));
    let scope = sent_request(&host, "scopes");
    respond(&wb, cx, &scope, true, scopes());
    let fresh = variables(&host, &[4]);
    respond(&wb, cx, &fresh[0], true, json!({ "variables": [{ "name": "x", "value": "1" }] }));
    wb.read_with(cx, |wb, _| assert_eq!(wb.debug.children[&("s".into(), 4)][0].value, "1"));
    invalidate(&wb, cx, "s", 10);
    invalidate(&wb, cx, "other", 9);
    assert!(requests(&host).is_empty(), "another session or frame must not refresh the current view");
}

#[gpui::test]
fn a_late_repl_answer_does_not_repeat_an_invalidation_or_refresh_another_session(cx: &mut TestAppContext) {
    let (wb, cx, host) = stopped_session(cx, json!({}));
    wb.update_in(cx, |wb, window, cx| wb.evaluate_in_repl("x = 2".into(), window, cx));
    let eval = sent_request(&host, "evaluate");
    invalidate(&wb, cx, "s", 9);
    let _ = sent_request(&host, "scopes");
    respond(&wb, cx, &eval, true, json!({ "result": "2" }));
    assert!(requests(&host).is_empty(), "invalidated already refreshed this frame");
    wb.update_in(cx, |wb, window, cx| {
        wb.evaluate_in_repl("x = 3".into(), window, cx);
        wb.debug.sessions.push(Session::new("other".into(), 2, json!({}), json!({}), None, json!({})));
        wb.set_debug_focus(DebugFocus { session: Some("other".into()), ..wb.debug.focus.clone() }, Reveal::No, window, cx);
    });
    let late = sent_request(&host, "evaluate");
    let _ = sent_request(&host, "scopes");
    respond(&wb, cx, &late, true, json!({ "result": "3" }));
    assert!(requests(&host).is_empty());
}

/// repl.ts acceptReplInput checks the tree's session. A merged child uses its own frame in the parent's console.
#[gpui::test]
fn an_inactive_console_cannot_evaluate_or_copy_through_the_focused_session(cx: &mut TestAppContext) {
    let (wb, cx, host) = stopped_session(cx, json!({ "supportsClipboardContext": true }));
    wb.update_in(cx, |wb, window, cx| {
        let mut ended = Session::new("ended".into(), 2, json!({}), json!({}), None, json!({}));
        ended.exited = true;
        wb.debug.inactive_sessions.push(ended);
        wb.debug.repl.push(ReplElement::Evaluation { id: crate::debug::session::next_repl_id(), session_id: "ended".into(), input: "a".into(), result: Some(Variable { value: "saved".into(), ..Default::default() }) });
        wb.select_repl("ended", window, cx);
        wb.debug_console.input.set_value("foo()".into());
        drop(wb.execute_command("repl.action.acceptInput", vec![], window, cx));
        wb.evaluate_in_repl("foo()".into(), window, cx);
        drop(wb.execute_command("debug.replCopy", vec![json!(0), json!(true)], window, cx));
        assert!(requests(&host).is_empty());
        assert_eq!(wb.debug.repl.len(), 1);
        assert_eq!(wb.debug_console.input.value, "foo()");
        assert_eq!(cx.read_from_clipboard().and_then(|item| item.text()).as_deref(), Some("saved"));

        wb.debug.sessions.push(Session::new("parent".into(), 3, json!({}), json!({}), None, json!({})));
        wb.debug.sessions[0].parent = Some("parent".into());
        wb.debug.sessions[0].options["repl"] = json!("mergeWithParent");
        wb.debug_console.selected_session = Some("parent".into());
        wb.evaluate_in_repl("child".into(), window, cx);
    });
    let calls: Vec<_> = host.try_iter().filter(|msg| msg.method == "$sendDAMessage").collect();
    assert_eq!(calls.len(), 1);
    assert_eq!(calls[0].args[0], 1);
    assert_eq!(calls[0].args[1]["arguments"], json!({ "expression": "child", "frameId": 9, "context": "repl" }));
}

#[gpui::test]
fn empty_or_unrecognized_invalidation_and_process_exit_expire_repl_objects(cx: &mut TestAppContext) {
    let (wb, cx, _host) = stopped_session(cx, json!({}));
    wb.update_in(cx, |wb, window, cx| {
        for event in [
            json!({"event":"invalidated","body":{"areas":[]}}),
            json!({"event":"invalidated","body":{"areas":["adapterSpecificArea"]}}),
            json!({"event":"exited","body":{"exitCode":0}}),
        ] {
            let last = session::next_repl_id();
            wb.accept_adapter_event("s", &event, window, cx);
            assert!(wb.debug.session("s").unwrap().repl_references_from > last);
        }
    });
}
