use super::super::super::data::tests::{Host, asked, respond};
use super::super::tests::{project, read, send, trail, working};
use super::*;
use crate::workbench::islands::tests::{Folder, click, shown};
use gpui::{Entity, TestAppContext, VisualTestContext};
use std::sync::mpsc::Receiver;

fn found(name: &str, kind: &str, text: &str) -> Value {
    json!({ "schema": "crm", "name": name, "kind": kind, "text": text, "revision": format!("r-{name}") })
}

fn edited(name: &str, edits: &[(&str, &str)]) -> Edited {
    Edited { item: json!({ "schema": "crm", "name": name }), edits: edits.iter().map(|(old, new)| ((*old).to_owned(), (*new).to_owned())).collect() }
}

type Running = (String, Arc<AtomicBool>);

/// Three objects the turn has read.
fn stored() -> Value {
    json!({ "items": [found("a", "View", "select total\nfrom crm.x"), found("b", "View", "select total\nfrom crm.y"), found("save", "Action", "let total = 1;")] })
}

fn read_all(wb: &Entity<Workbench>, host: &Host, turn: &Running, cx: &mut VisualTestContext) {
    let names: Vec<_> = ["a", "b", "save"].iter().map(|name| json!({ "schema": "crm", "name": name })).collect();
    let _code = send(wb, turn, read(names.into()), cx);
    click("agents-change-apply", cx);
    respond(host, "code", stored(), cx);
}

fn rename(wb: &Entity<Workbench>, turn: &Running, cx: &mut VisualTestContext) -> Receiver<String> {
    let objects = ["a", "b", "save"].map(|name| edited(name, &[("total", "amount")])).to_vec();
    send(wb, turn, DataRequest::Refactor { source: "login-1".into(), objects }, cx)
}

/// As far as the card.
fn propose(wb: &Entity<Workbench>, host: &Host, turn: &Running, review: Value, cx: &mut VisualTestContext) -> Receiver<String> {
    let answer = rename(wb, turn, cx);
    respond(host, "code", stored(), cx);
    let request = respond(host, "review", review, cx);
    assert_eq!(request["edits"][2], json!({ "item": { "schema": "crm", "name": "save", "kind": "Action" }, "text": "let amount = 1;" }));
    answer
}

fn ticket(wb: &Entity<Workbench>, host: &Host, cx: &mut VisualTestContext) -> (Value, futures::channel::oneshot::Sender<Result<Value, Value>>) {
    let (request, reply) = asked(host).expect("the extension is asked");
    assert_eq!((request["type"].as_str(), request.get("edits")), (Some("change"), None), "the code does not travel with the request");
    let ticket = request["ticket"].as_str().unwrap().to_owned();
    (wb.update(cx, |wb, _| wb.agent_chat.approved.remove(&ticket)).expect("a ticket"), reply)
}

#[gpui::test]
fn the_user_publishes_the_chosen_objects_under_one_ticket(cx: &mut TestAppContext) {
    let folder = Folder::new("agent-refactor-publish");
    let (wb, host, cx) = project(&folder, false, cx);
    let turn = working(&wb, cx);
    let unread = rename(&wb, &turn, cx);
    assert!(unread.try_recv().unwrap().contains("Read the source of these objects first: crm.a, crm.b, crm.save"));
    assert!(asked(&host).is_none(), "a refusal would tell something about the code");

    read_all(&wb, &host, &turn, cx);
    let answer = propose(&wb, &host, &turn, json!({ "items": [{}, {}, { "unchecked": true }] }), cx);
    assert!(asked(&host).is_none() && answer.try_recv().is_err(), "nothing is published before the user answers");
    assert!(shown(cx, "agents-change-warning").is_some());
    wb.read_with(cx, |wb, _| {
        let Answer::Change(Change { act: Act::Publish(objects), warning, .. }) = &wb.agent_chat.active().job.as_ref().unwrap().permission.as_ref().unwrap().reply else { panic!("a change") };
        assert_eq!(objects.iter().map(|object| (object.name.as_str(), object.chosen, object.unchecked)).collect::<Vec<_>>(), [("crm.a (View)", true, false), ("crm.b (View)", true, false), ("crm.save (Action)", true, true)]);
        assert_eq!((objects[0].patch.as_str(), objects[0].added, objects[0].gone), ("Line 1\n-select total\n+select amount\n from crm.x", 1, 1));
        assert!(warning.as_ref().unwrap().contains("1 of 3 Objects is not checked"));
    });

    // With nothing chosen the button waits.
    click("agents-objects-all", cx);
    click("agents-change-apply", cx);
    assert!(asked(&host).is_none() && shown(cx, "agents-change-apply").is_some());
    click("agents-objects-all", cx);
    click("agents-object-check-1", cx);
    click("agents-object-0", cx);
    click("agents-change-apply", cx);
    let (change, reply) = ticket(&wb, &host, cx);
    assert_eq!(change["type"], "refactor");
    assert_eq!(change["edits"].as_array().unwrap().len(), 2);
    assert_eq!(change["edits"][1], json!({ "item": { "schema": "crm", "name": "save", "kind": "Action" }, "text": "let amount = 1;", "revision": "r-save" }));
    let _ = reply.send(Ok(json!({ "items": [{ "state": "published" }, { "state": "published" }] })));
    cx.run_until_parked();
    let text = answer.try_recv().unwrap();
    assert!(text.starts_with("crm.a (View): Published\ncrm.save (Action): Published\ncrm.b (View): Not Selected\n"), "{text}");
    assert!(trail(&wb, cx).contains("crm.b (View): Not Selected"));
}

#[gpui::test]
fn each_object_is_reported_as_the_server_has_it(cx: &mut TestAppContext) {
    let folder = Folder::new("agent-refactor-report");
    let (wb, host, cx) = project(&folder, false, cx);
    let turn = working(&wb, cx);
    read_all(&wb, &host, &turn, cx);
    let checked = json!({ "items": [{}, {}, {}] });
    let publish = |reply: Option<Value>, cx: &mut VisualTestContext| {
        let answer = propose(&wb, &host, &turn, checked.clone(), cx);
        click("agents-change-apply", cx);
        let (_, sender) = ticket(&wb, &host, cx);
        match reply {
            Some(reply) => drop(sender.send(Ok(reply))),
            None => drop(sender),
        }
        cx.run_until_parked();
        answer.try_recv().unwrap()
    };
    let text = publish(Some(json!({ "items": [{ "state": "published" }, { "state": "changed" }, { "state": "published" }] })), cx);
    assert!(text.contains("crm.a (View): Published\ncrm.b (View): Changed on Server\ncrm.save (Action): Published") && text.contains("Read them again"), "{text}");
    let text = publish(Some(json!({ "items": [{ "state": "skipped" }, { "state": "changed" }, { "state": "skipped" }] })), cx);
    assert!(text.contains("crm.a (View): Not Published") && text.contains("Nothing was published, because"), "{text}");
    for lost in [Some(json!({ "items": [{ "state": "unknown" }, { "state": "unknown" }, { "state": "unknown" }] })), None] {
        let text = publish(lost, cx);
        assert!(text.contains("crm.a (View): Unknown") && text.contains("Do not publish them again"), "{text}");
        assert!(asked(&host).is_none(), "nothing is sent a second time");
    }
    let text = publish(Some(json!({ "error": "Broken view crm.secret. Ozma HTTP 422.", "hint": "Ozma HTTP 422." })), cx);
    assert_eq!(text, "Nothing was published: Ozma HTTP 422.");
    assert!(trail(&wb, cx).contains("Broken view crm.secret"), "the user sees the whole error");
}

#[gpui::test]
fn wrong_edits_go_back_to_the_agent_without_a_question(cx: &mut TestAppContext) {
    let folder = Folder::new("agent-refactor-wrong");
    let (wb, host, cx) = project(&folder, false, cx);
    let turn = working(&wb, cx);
    read_all(&wb, &host, &turn, cx);
    let objects = vec![edited("a", &[("nope", "x")]), edited("b", &[("total", "amount")]), edited("save", &[("l", "x")])];
    let answer = send(&wb, &turn, DataRequest::Refactor { source: "login-1".into(), objects }, cx);
    let mut items = stored();
    items["items"][1] = json!({ "schema": "crm", "name": "b", "error": "It is not on the server any more." });
    respond(&host, "code", items, cx);
    let text = answer.try_recv().unwrap();
    assert!(text.starts_with("Nothing was proposed.") && text.contains("crm.a (View): The fragment is not in the current source."), "{text}");
    assert!(text.contains("crm.b: It is not on the server any more.") && text.contains("crm.save (Action): The fragment is in the source more than once."));
    assert!(asked(&host).is_none() && shown(cx, "agents-change-apply").is_none());

    let answer = propose(&wb, &host, &turn, json!({ "items": [{ "issues": ["Line 1: Unknown column: amount"] }, {}, {}] }), cx);
    assert!(answer.try_recv().unwrap().contains("crm.a (View): Line 1: Unknown column: amount"));
    assert!(shown(cx, "agents-change-apply").is_none());

    // A check that does not come leaves the decision to the user, who is told.
    let _answer = propose(&wb, &host, &turn, json!({ "error": "Time limit exceeded." }), cx);
    wb.read_with(cx, |wb, _| {
        let Answer::Change(Change { warning, .. }) = &wb.agent_chat.active().job.as_ref().unwrap().permission.as_ref().unwrap().reply else { panic!("a change") };
        assert!(warning.as_ref().unwrap().contains("3 of 3 Objects"));
    });
}

#[gpui::test]
fn a_stopped_turn_and_an_escape_publish_nothing(cx: &mut TestAppContext) {
    let folder = Folder::new("agent-refactor-stop");
    let (wb, host, cx) = project(&folder, true, cx);
    let turn = working(&wb, cx);
    read_all(&wb, &host, &turn, cx);
    let checked = json!({ "items": [{}, {}, {}] });
    let answer = propose(&wb, &host, &turn, checked, cx);
    assert!(shown(cx, "agents-change-production").is_some(), "production has its label");
    let id = wb.read_with(cx, |wb, _| wb.agent_chat.active().job.as_ref().unwrap().permission.as_ref().unwrap().id);
    wb.update(cx, |wb, cx| wb.answer_agent_permission(&turn.0, id, false, Remember::No, cx));
    assert_eq!(answer.try_recv().unwrap(), DENIED);

    let late = rename(&wb, &turn, cx);
    turn.1.store(true, Ordering::Release);
    respond(&host, "code", stored(), cx);
    respond(&host, "review", json!({ "items": [{}, {}, {}] }), cx);
    assert!(shown(cx, "agents-change-apply").is_none() && late.try_recv().is_err());
}

#[test]
fn a_patch_shows_every_place_with_a_few_lines_around_it() {
    let before: Vec<String> = (1..=30).map(|n| format!("line {n}")).collect();
    let mut after = before.clone();
    after[1] = "second".into();
    after.remove(3);
    after.insert(24, "new".into());
    let (text, added, gone) = patch(&before.join("\n"), &after.join("\n"));
    assert_eq!((added, gone), (2, 2));
    assert_eq!(
        text,
        "Line 2\n line 1\n-line 2\n+second\n line 3\n-line 4\n line 5\n line 6\n line 7\nLine 26\n line 23\n line 24\n line 25\n+new\n line 26\n line 27\n line 28"
    );
    assert_eq!(patch("a\r\nb", "a\r\nc").0, "Line 2\n a\n-b\n+c", "line ends are not shown as changes");
    assert_eq!(patch("a\nb", "a\r\nb"), ("Only line ends change.".into(), 0, 0));
    assert_eq!(patch("a", "a\nb\n").0, "Line 2\n a\n+b\n+");
    let bundled = patch("a", &"ы".repeat(5000)).0;
    assert!(bundled.ends_with("ы … 8000 more bytes in this line") && bundled.len() < 2100, "a bundled file is one line");
}

#[test]
fn one_object_under_two_names_is_refused() {
    let reply = json!({ "items": [found("a", "View", "x y"), found("a", "View", "x y")] });
    let mut second = edited("a", &[("y", "z")]);
    second.item["kind"] = "View".into();
    let problems = prepared(&[edited("a", &[("x", "z")]), second], &reply).err().unwrap();
    assert!(problems.contains("Two names mean this object"));
    assert!(prepared(&[edited("a", &[("x y", " ")])], &reply).err().unwrap().contains("no code"));
}
