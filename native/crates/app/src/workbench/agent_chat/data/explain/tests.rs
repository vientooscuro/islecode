use super::super::tests::{asked, chat, respond, working};
use super::*;
use crate::workbench::islands::tests::{Folder, click, shown};
use gpui::{Entity, TestAppContext, VisualTestContext};
use std::sync::mpsc::{Receiver, channel};

fn explain(wb: &Entity<Workbench>, turn: &(String, Arc<AtomicBool>), text: &str, item: Option<Value>, tables: bool, cx: &mut VisualTestContext) -> Receiver<String> {
    let (reply, answer) = channel();
    let request = DataRequest::Explain { source: "login-1".into(), text: text.into(), item, tables };
    wb.update(cx, |wb, cx| wb.agent_message(&turn.0, &turn.1, Message::Event(Event::Data { request, reply }), cx));
    cx.run_until_parked();
    answer
}

fn detail(wb: &Entity<Workbench>, cx: &mut VisualTestContext) -> String {
    wb.read_with(cx, |wb, _| wb.agent_chat.active().job.as_ref().unwrap().permission.as_ref().unwrap().detail.to_string())
}

#[gpui::test]
fn a_plan_goes_to_the_provider_after_the_user_agreed(cx: &mut TestAppContext) {
    let folder = Folder::new("agent-explain");
    let (wb, host, cx) = chat(&folder, cx);
    let turn = working(&wb, cx);
    let query = "select * from orders where status = 'secret-status'";

    let refused = explain(&wb, &turn, query, None, false, cx);
    let request = respond(&host, "check", json!({ "error": "The function f is not allowed.", "hint": "The function f is not allowed." }), cx);
    assert_eq!((&request["explain"], &request["text"]), (&json!(true), &json!(query)));
    assert_eq!(refused.try_recv().unwrap(), "Query refused: The function f is not allowed.");

    let denied = explain(&wb, &turn, query, None, false, cx);
    respond(&host, "check", json!({}), cx);
    assert!(asked(&host).is_none() && shown(cx, "agents-change-note").is_some(), "a plan holds values of the query, so it is asked for like rows");
    assert_eq!(detail(&wb, cx), query);
    click("agents-change-deny", cx);
    assert_eq!(denied.try_recv().unwrap(), DENIED);

    let shared = explain(&wb, &turn, query, None, true, cx);
    respond(&host, "check", json!({}), cx);
    click("agents-change-apply", cx);
    let plan = json!({ "plan": [{ "Plan": { "Filter": "(status = 'secret-status')" } }], "tables": [
        { "schema": "public", "name": "orders", "rows": 1200, "bytes": 81920, "indexes": ["a (b) unique", "c (d)"] }, { "name": "new", "indexes": [] }] });
    let request = respond(&host, "explain", plan, cx);
    assert_eq!(request, json!({ "type": "explain", "source": "login-1", "text": query, "tables": true }));
    let text = shared.try_recv().unwrap();
    assert!(text.contains("secret-status") && text.contains("public.orders: about 1200 rows, about 81920 bytes, indexes: a (b) unique; c (d)\n"), "{text}");
    assert!(text.contains("new: rows unknown, bytes unknown, no indexes\n") && text.contains("The query did not run."));

    // The next one asks again: rows allowed for the turn do not cover plans.
    wb.update(cx, |wb, _| wb.agent_chat.active_mut().job.as_mut().unwrap().share_rows.push("login-1".into()));
    let _next = explain(&wb, &turn, query, None, false, cx);
    respond(&host, "check", json!({}), cx);
    assert!(shown(cx, "agents-change-apply").is_some());
}

#[gpui::test]
fn a_stored_view_is_explained_by_its_name_and_a_failure_gives_only_its_hint(cx: &mut TestAppContext) {
    let folder = Folder::new("agent-explain-view");
    let (wb, host, cx) = chat(&folder, cx);
    let turn = working(&wb, cx);
    let answer = explain(&wb, &turn, "", Some(json!({ "schema": "crm", "name": "people" })), true, cx);
    assert!(asked(&host).is_none(), "there is no text to check");
    assert_eq!(detail(&wb, cx), "Sends the plan of crm.people and the estimated sizes and the indexes of its tables to Codex. The query does not run. A plan can hold values from the query.");
    click("agents-change-apply", cx);
    respond(&host, "explain", json!({ "error": "value secret-ann", "hint": "The database refused the query." }), cx);
    assert_eq!(answer.try_recv().unwrap(), "Failed: The database refused the query.");

    let late = explain(&wb, &turn, "select 1", None, false, cx);
    turn.1.store(true, Ordering::Release);
    respond(&host, "check", json!({}), cx);
    assert!(shown(cx, "agents-change-apply").is_none() && late.try_recv().is_err(), "a stopped turn asks nothing");
}

#[test]
fn a_long_plan_is_cut_with_a_note() {
    let text = plan_text(&json!({ "plan": "SCAN orders\n".repeat(5000), "tables": null })).text;
    assert!(text.ends_with("\n[truncated]") && text.len() < FEEDBACK + 20);
    assert!(text.contains("This login may not see the sizes"));
    assert!(!plan_text(&json!({ "plan": "SCAN orders" })).text.contains("sizes"));
}
