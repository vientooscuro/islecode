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
    let unread = unread.try_recv().unwrap();
    assert!(unread.contains("Read the source of these objects first") && unread.ends_with(": crm.a, crm.b, crm.save"), "{unread}");
    assert!(asked(&host).is_none(), "a refusal would tell something about the code");

    read_all(&wb, &host, &turn, cx);
    let answer = propose(&wb, &host, &turn, json!({ "items": [{}, {}, { "unchecked": true }] }), cx);
    assert!(asked(&host).is_none() && answer.try_recv().is_err(), "nothing is published before the user answers");
    assert!(shown(cx, "agents-change-warning").is_some());
    wb.read_with(cx, |wb, _| {
        let Answer::Change(Change { act: Act::Publish(objects), warning, .. }) = &wb.agent_chat.active().job.as_ref().unwrap().permission.as_ref().unwrap().reply else { panic!("a change") };
        assert_eq!(objects.iter().map(|object| (object.name.as_str(), object.chosen, object.unchecked)).collect::<Vec<_>>(), [("crm.a (View)", true, false), ("crm.b (View)", true, false), ("crm.save (Action)", true, true)]);
        assert_eq!((objects[0].patch.as_str(), objects[0].added, objects[0].gone), ("Line 1\n-select total\n+select amount\n from crm.x", 1, 1));
        assert!(objects.iter().all(|object| object.open && object.seen), "all differences are on the screen");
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

#[gpui::test]
fn the_agent_reads_an_object_in_its_present_form_before_it_changes_it(cx: &mut TestAppContext) {
    let folder = Folder::new("agent-refactor-read");
    let (wb, host, cx) = project(&folder, false, cx);
    let turn = working(&wb, cx);
    // Allowed reads spare the question, not the reading.
    wb.update(cx, |wb, _| {
        let sources = wb.agent_chat.active().sources.clone();
        wb.set_agent_reads(&sources, true);
    });
    let find = DataRequest::Find { source: "login-1".into(), text: "total".into(), regex: false, kinds: Vec::new() };
    let lines = send(&wb, &turn, find, cx);
    respond(&host, "find", stored(), cx);
    assert!(lines.try_recv().unwrap().contains("crm.a (View):1: select total"));
    let answer = rename(&wb, &turn, cx).try_recv().unwrap();
    assert!(answer.contains("Lines from find are not enough: crm.a, crm.b, crm.save"), "{answer}");
    assert!(asked(&host).is_none());

    let names: Vec<_> = ["a", "b", "save"].iter().map(|name| json!({ "schema": "crm", "name": name })).collect();
    let _code = send(&wb, &turn, read(names.into()), cx);
    respond(&host, "code", stored(), cx);
    let answer = rename(&wb, &turn, cx);
    let mut newer = stored();
    newer["items"][1]["revision"] = "r-new".into();
    respond(&host, "code", newer, cx);
    let answer = answer.try_recv().unwrap();
    assert!(answer.contains("crm.b (View): It changed on the server after you read it.") && !answer.contains("crm.a (View):"), "{answer}");
}

#[gpui::test]
fn an_object_that_does_not_fit_the_card_is_chosen_only_after_its_whole_difference(cx: &mut TestAppContext) {
    let folder = Folder::new("agent-refactor-long");
    let (wb, host, cx) = project(&folder, false, cx);
    let turn = working(&wb, cx);
    let long = |word: &str| (0..700).map(|n| format!("{word} {n}")).collect::<Vec<_>>().join("\n");
    let items = json!({ "items": [found("a", "View", "x total y"), found("b", "View", &format!("total\n{}", long("old"))), found("c", "View", &format!("total\n{}", long("old")[..3000].to_owned()))] });
    let names: Vec<_> = ["a", "b", "c"].iter().map(|name| json!({ "schema": "crm", "name": name })).collect();
    let _code = send(&wb, &turn, read(names.into()), cx);
    click("agents-change-apply", cx);
    respond(&host, "code", items.clone(), cx);
    let huge = format!("{}\nthe last line", long("new"));
    let objects = vec![edited("a", &[("total", "amount")]), edited("b", &[("total", &huge), ("old 3\n", "")]), edited("c", &[("total", &long("some"))])];
    let _answer = send(&wb, &turn, DataRequest::Refactor { source: "login-1".into(), objects }, cx);
    respond(&host, "code", items, cx);
    respond(&host, "review", json!({ "items": [{}, {}, {}] }), cx);
    let states = |cx: &mut VisualTestContext| {
        wb.read_with(cx, |wb, _| {
            let Answer::Change(Change { act: Act::Publish(objects), .. }) = &wb.agent_chat.active().job.as_ref().unwrap().permission.as_ref().unwrap().reply else { panic!("a change") };
            objects.iter().map(|object| (object.drawn, object.seen, object.chosen, object.open)).collect::<Vec<_>>()
        })
    };
    // The other two fit the card, but not all at once, so each waits until it was opened.
    assert_eq!(states(cx), [(true, true, true, true), (true, false, false, false), (true, false, false, false)]);
    assert!(shown(cx, "agents-object-reason-0").is_none() && shown(cx, "agents-object-reason-1").is_some() && shown(cx, "agents-object-reason-2").is_some());
    click("agents-object-check-1", cx);
    click("agents-objects-all", cx);
    click("agents-objects-all", cx);
    assert_eq!(states(cx).iter().map(|state| state.2).collect::<Vec<_>>(), [true, false, false], "neither the box nor Select All takes what nobody saw");
    click("agents-object-1", cx);
    assert_eq!(states(cx)[1], (true, true, false, true));
}

#[gpui::test]
fn a_difference_too_long_for_the_card_opens_in_an_editor(cx: &mut TestAppContext) {
    let folder = Folder::new("agent-refactor-editor");
    let (wb, host, cx) = project(&folder, false, cx);
    let turn = working(&wb, cx);
    let items = json!({ "items": [found("a", "Module", "let a = 'total';")] });
    let _code = send(&wb, &turn, read(json!([{ "schema": "crm", "name": "a" }])), cx);
    click("agents-change-apply", cx);
    respond(&host, "code", items.clone(), cx);
    let bundled = format!("{}THE END", "x = 1; ".repeat(12_000));
    let _answer = send(&wb, &turn, DataRequest::Refactor { source: "login-1".into(), objects: vec![edited("a", &[("total", &bundled)])] }, cx);
    respond(&host, "code", items, cx);
    respond(&host, "review", json!({ "items": [{}] }), cx);
    click("agents-object-check-0", cx);
    click("agents-change-apply", cx);
    assert!(asked(&host).is_none(), "nothing is chosen");
    click("agents-object-full", cx);
    wb.read_with(cx, |wb, _| {
        let document = wb.editors.active().unwrap().document();
        let (lines, text) = (&document.lines, document.lines.join(""));
        assert_eq!(lines[0], "crm.a (Module)");
        assert!(lines.iter().all(|line| line.len() < 300), "no line that an editor would cut");
        assert_eq!(text.replace("+↪ ", "").matches("x = 1; ").count(), 12_000);
        assert!(text.contains("THE END"));
    });
    click("agents-object-check-0", cx);
    click("agents-change-apply", cx);
    assert!(asked(&host).is_some_and(|(request, _)| request["type"] == "change"));
}

#[gpui::test]
fn a_message_about_code_with_secrets_stays_here(cx: &mut TestAppContext) {
    let folder = Folder::new("agent-refactor-message");
    let (wb, host, cx) = project(&folder, false, cx);
    let turn = working(&wb, cx);
    let items = json!({ "items": [found("a", "Action", "let total = 1;\nlet token = 'hunter2-secret';")] });
    let code = send(&wb, &turn, read(json!([{ "schema": "crm", "name": "a" }])), cx);
    click("agents-change-apply", cx);
    respond(&host, "code", items.clone(), cx);
    assert!(!code.try_recv().unwrap().contains("hunter2"));
    let answer = send(&wb, &turn, DataRequest::Refactor { source: "login-1".into(), objects: vec![edited("a", &[("let total = 1;", "let total = ';")])] }, cx);
    respond(&host, "code", items, cx);
    respond(&host, "review", json!({ "items": [{ "issues": ["Unexpected identifier hunter2-secret"] }] }), cx);
    let text = answer.try_recv().unwrap();
    assert!(text.contains("crm.a (Action): The server refuses the new code.") && !text.contains("hunter2"), "{text}");
    assert!(trail(&wb, cx).contains("Unexpected identifier hunter2-secret"), "the user sees it");
}

#[test]
fn a_patch_shows_every_place_with_a_few_lines_around_it() {
    let before: Vec<String> = (1..=30).map(|n| format!("line {n}")).collect();
    let mut after = before.clone();
    after[1] = "second".into();
    after.remove(3);
    after.insert(24, "new".into());
    let Patch { text, added, gone, drawn } = patch(&before.join("\n"), &after.join("\n"));
    assert_eq!((added, gone, drawn), (2, 2, true));
    assert_eq!(
        text,
        "Line 2\n line 1\n-line 2\n+second\n line 3\n-line 4\n line 5\n line 6\n line 7\nLine 26\n line 23\n line 24\n line 25\n+new\n line 26\n line 27\n line 28"
    );
    assert_eq!(patch("a\r\nb", "a\r\nc").text, "Line 2\n a\n-b\n+c");
    assert_eq!(patch("a\r\nb", "a\nb").text, "Line 1\n-a␍\n+a\n b", "a line end that changes shows");
    assert_eq!(patch("a", "a\nb\n").text, "Line 2\n a\n+b\n+");
}

#[test]
fn a_long_line_shows_every_changed_byte() {
    let line = |a: &str, b: &str| format!("{}{a}{}{b}{}", "ы".repeat(2000), "m".repeat(3000), "z".repeat(5000));
    let Patch { text, drawn, .. } = patch(&line("getTotal", "42"), &line("getAmount", "43; steal(token)"));
    assert!(drawn && text.len() < 4000, "{}", text.len());
    let (gone, added) = (text.lines().find(|line| line.starts_with('-')).unwrap(), text.lines().find(|line| line.starts_with('+')).unwrap());
    assert!(gone.contains("ыgetTotalm") && gone.contains("m42z"), "{gone}");
    assert!(added.contains("ыgetAmountm") && added.contains("m43; steal(token)z"), "{added}");
    assert!(added.starts_with("+⟨") && added.ends_with(" bytes⟩"), "what is the same is named by its size");

    // Whatever changes in a line, putting the parts back gives the line.
    for (before, after) in [("a".repeat(3000), "b".repeat(3000)), (line("x", "y"), line("", "")), ("a b ".repeat(800), "a c ".repeat(800)), (String::new(), "n".repeat(3000))] {
        let (old, new) = (vec![before.clone()], vec![after.clone()]);
        for change in compute_diff(&old, &new, DiffOptions::default()).changes {
            let [gone, added] = changed_parts(&change, &old, &new);
            let without = |line: &str, parts: &[Range<usize>]| {
                let mut kept = line.to_owned();
                parts.iter().rev().for_each(|part| kept.replace_range(part.clone(), ""));
                kept
            };
            if let ([gone], [added]) = (gone.as_slice(), added.as_slice()) {
                assert_eq!(without(&before, gone), without(&after, added));
                assert!(added.iter().all(|part| around(&after, added).contains(&after[part.clone()])));
            }
        }
    }
    let bundled = patch("a", &"ы".repeat(50_000));
    assert!(!bundled.drawn && bundled.text.matches('ы').count() == 50_000);
}

#[test]
fn one_object_under_two_names_is_refused() {
    let reply = json!({ "items": [found("a", "View", "x y"), found("a", "View", "x y")] });
    let mut second = edited("a", &[("y", "z")]);
    second.item["kind"] = "View".into();
    let read = [json!("r-a"), json!("r-a")];
    let problems = |edited: &[Edited]| prepared(edited, &read, &reply).err().unwrap().told.join("\n");
    assert!(problems(&[edited("a", &[("x", "z")]), second]).contains("Two names mean this object"));
    assert!(problems(&[edited("a", &[("x y", " ")])]).contains("no code"));
}
