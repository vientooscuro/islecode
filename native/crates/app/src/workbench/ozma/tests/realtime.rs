//! OzmaCRM e2e/realtime.spec.js, through the normal native command and its single reply.
use super::*;
use gpui::{Entity, EntityInputHandler, VisualTestContext};
use std::time::Duration;

type Request = oneshot::Receiver<Result<Value, Value>>;
const FIRST: &str = "01234567-89ab-4cde-8fab-000000000001";
const SECOND: &str = "01234567-89ab-4cde-8fab-000000000002";
const THIRD: &str = "01234567-89ab-4cde-8fab-000000000003";
const FOURTH: &str = "01234567-89ab-4cde-8fab-000000000004";

fn invoke(wb: &Entity<Workbench>, cx: &mut VisualTestContext, data: Value) -> Outcome {
    let result = wb.update_in(cx, |wb, window, cx| wb.execute_command("_isle.ozma.userView", vec![data], window, cx));
    cx.run_until_parked();
    result
}

fn open(wb: &Entity<Workbench>, cx: &mut VisualTestContext, session: &str) {
    wb.update_in(cx, |_, window, _| window.activate_window());
    cx.run_until_parked();
    let payload = json!({"open":true,"session":session,"routingKey":FOURTH,"schema":"crm","args":{"state":"open"}});
    assert!(matches!(invoke(wb, cx, payload), Outcome::Ready(Ok(_))));
}

fn reply(wb: &Entity<Workbench>, cx: &mut VisualTestContext, payload: Value) -> Request {
    let Outcome::Pending(rx) = invoke(wb, cx, payload) else { panic!("lost the native command reply") };
    rx
}

fn sent(rx: &mut Request) -> Value {
    rx.try_recv().unwrap().expect("expected a refresh on the previous native reply").unwrap()
}

fn advance(cx: &mut VisualTestContext, millis: u64) {
    cx.executor().advance_clock(Duration::from_millis(millis));
    cx.run_until_parked();
}

fn event(wb: &Entity<Workbench>, cx: &mut VisualTestContext, token: &str, kind: &str) {
    let payload = json!({"session":"one","realtime":{"online":true,"pages":[{"token":token,"kind":kind}]}});
    assert!(matches!(invoke(wb, cx, payload), Outcome::Ready(Ok(Value::Null))));
}

fn table(rows: &[(i64, &str)]) -> Value {
    let mut page = model::records::tests::writable();
    page["result"]["rows"] = Value::Array(rows.iter().map(|(id, value)| {
        json!({"mainId":id,"domainId":1,"entityIds":{"1":{"id":id}},"values":[{"value":value},{"value":"new"},{}]})
    }).collect());
    page
}

#[gpui::test]
fn sparse_rows_move_atomically_preserving_selection_and_the_current_reply(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    open(&wb, cx, "one");
    let data = json!({"session":"one","view":table(&[(7,"one"),(8,"two"),(9,"old"),(10,"remove")]),"pageToken":FIRST});
    let mut pending = reply(&wb, cx, data);
    click(cx, "ozma-check-0");
    event(&wb, cx, THIRD, "reload");
    advance(cx, 400);
    assert!(pending.try_recv().unwrap().is_none());
    event(&wb, cx, FIRST, "patch");
    event(&wb, cx, FIRST, "patch");
    advance(cx, 400);
    let refresh = sent(&mut pending);
    assert_eq!(refresh["type"], "load");
    assert_eq!(refresh["args"], json!({"state":"open"}));
    assert_eq!(refresh["realtime"], FIRST);
    // This notification must not be interpreted as the in-flight page response.
    event(&wb, cx, FIRST, "patch");
    let mut next = reply(&wb, cx, json!({
        "session":"one","view":table(&[(9,"updated"),(11,"new")]),"pageToken":SECOND,"more":false,"pageSize":50,
        "rowPatch":{"base":FIRST,"length":4,"moves":[[1,0],[0,1]],"indices":[2,3]}
    }));
    wb.update(cx, |wb, _| {
        let view = wb.ozma.as_ref().unwrap();
        let model = view.model.as_ref().unwrap();
        assert_eq!(model.rows.len(), 4);
        assert_eq!(view.route.query.loaded, 4);
        assert_eq!((0..4).map(|row| model.value(row, 0).as_str().unwrap()).collect::<Vec<_>>(), ["two", "one", "updated", "new"]);
        assert_eq!(view.grid.selected, std::collections::BTreeSet::from([1]));
    });
    event(&wb, cx, FIRST, "reload");
    advance(cx, 2000);
    assert!(next.try_recv().unwrap().is_none());
    wb.update(cx, |wb, _| {
        let model = wb.ozma.as_mut().unwrap().model.as_mut().unwrap();
        model.edit(1, 0, Some("after")).unwrap();
        assert_eq!(model.value(1, 0), "after");
        assert_eq!(model.operations()[0]["id"], 7);
    });
}

#[gpui::test]
fn hidden_drafts_composition_and_focus_defer_a_refresh_and_failure_keeps_it_retryable(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    open(&wb, cx, "one");
    let mut first = reply(&wb, cx, json!({"session":"one","view":table(&[(7,"original")]),"pageToken":FIRST}));
    open(&wb, cx, "two");
    let mut second = reply(&wb, cx, json!({"session":"two","view":table(&[(7,"other")]),"pageToken":SECOND}));
    event(&wb, cx, FIRST, "reload");
    advance(cx, 1000);
    assert!(first.try_recv().unwrap().is_none());
    click(cx, "tab-name-0");
    click(cx, "ozma-input");
    wb.update_in(cx, |wb, w, cx| wb.replace_and_mark_text_in_range(None, "京", Some(1..1), w, cx));
    advance(cx, 1000);
    assert!(first.try_recv().unwrap().is_none());
    wb.update_in(cx, |wb, w, cx| wb.replace_text_in_range(None, "", w, cx));
    advance(cx, 1000);
    assert!(first.try_recv().unwrap().is_none());
    wb.update_in(cx, |wb, window, cx| {
        window.focus(&wb.editor_focus, cx);
        let view = wb.ozma.as_mut().unwrap();
        view.model.as_mut().unwrap().edit(0, 0, Some("local")).unwrap();
        view.changed(cx);
    });
    advance(cx, 1000);
    assert!(first.try_recv().unwrap().is_none());
    wb.update(cx, |wb, cx| wb.discard_ozma(cx));
    advance(cx, 2000);
    assert_eq!(sent(&mut first)["realtime"], FIRST);
    let mut retry = reply(&wb, cx, json!({"session":"one","error":"Request failed"}));
    wb.update(cx, |wb, _| assert_eq!(wb.ozma.as_ref().unwrap().model.as_ref().unwrap().value(0, 0), "original"));
    advance(cx, 2000);
    assert_eq!(sent(&mut retry)["realtime"], FIRST);
    assert!(second.try_recv().unwrap().is_none());
}

#[gpui::test]
fn parent_without_ids_keeps_paused_and_live_children_independent_until_schema_changes(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let parent = json!({
        "info":{"columns":[{"name":"live","valueType":{"type":"json"}},{"name":"paused","valueType":{"type":"json"}}]},
        "result":{"attributes":{"type":"form"},"columnAttributes":[{"control":"user_view"},{"control":"user_view"}],
            "rows":[{"values":[{"value":{"ref":{"name":"live"},"args":{}}},{"value":{"ref":{"name":"paused"},"args":{}}}]}]}
    });
    open(&wb, cx, "one");
    let mut root = reply(&wb, cx, json!({"session":"one","view":parent,"pageToken":FIRST}));
    assert_eq!(sent(&mut root)["target"]["name"], "live");
    let mut live = reply(&wb, cx, json!({"session":"one","view":table(&[(1,"live0")]),"pageToken":SECOND}));
    assert_eq!(sent(&mut live)["target"]["name"], "paused");
    let mut paused = table(&[(2, "paused0")]);
    paused["result"]["attributes"]["realtime"] = false.into();
    let mut pending = reply(&wb, cx, json!({"session":"one","view":paused,"pageToken":THIRD}));
    event(&wb, cx, FIRST, "reload");
    event(&wb, cx, SECOND, "reload");
    advance(cx, 400);
    assert_eq!(sent(&mut pending)["scope"], 0);
    let mut next = reply(&wb, cx, json!({"session":"one","view":parent,"pageToken":FOURTH}));
    advance(cx, 1000);
    assert_eq!(sent(&mut next)["realtime"], SECOND);
    let mut idle = reply(&wb, cx, json!({"session":"one","view":table(&[(1,"live1")]),"pageToken":FIRST}));
    advance(cx, 1500);
    assert!(idle.try_recv().unwrap().is_none());
    wb.update(cx, |wb, _| {
        let view = wb.ozma.as_ref().unwrap();
        assert_eq!(view.model_at(1).unwrap().value(0, 0), "live1");
        assert_eq!(view.model_at(2).unwrap().value(0, 0), "paused0");
    });
    event(&wb, cx, THIRD, "schema");
    advance(cx, 400);
    assert_eq!(sent(&mut idle)["autoPage"], true);
}

#[gpui::test]
fn search_entered_during_a_slow_refresh_takes_the_next_reply(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    open(&wb, cx, "one");
    let mut initial = reply(&wb, cx, json!({"session":"one","view":table(&[(7,"old")]),"pageToken":FIRST}));
    event(&wb, cx, FIRST, "reload");
    advance(cx, 400);
    assert_eq!(sent(&mut initial)["realtime"], FIRST);
    click(cx, "ozma-input");
    cx.simulate_input("north");
    cx.simulate_keystrokes("enter");
    let mut pending = reply(&wb, cx, json!({"session":"one","view":table(&[(8,"stale")]),"pageToken":SECOND}));
    advance(cx, 1000);
    let query = sent(&mut pending);
    assert_eq!(query["search"], "north");
    assert!(query.get("realtime").is_none());
    wb.update(cx, |wb, _| {
        let view = wb.ozma.as_ref().unwrap();
        assert_eq!(view.grid.filter, "north");
        assert_eq!(view.input.input.value, "north");
        assert_eq!(view.model_at(0).unwrap().value(0, 0), "old");
    });
}

#[gpui::test]
fn an_inactive_child_search_does_not_starve_a_sibling_subscription(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    open(&wb, cx, "one");
    let parent = json!({
        "info":{"columns":[{"name":"left","valueType":{"type":"json"}},{"name":"right","valueType":{"type":"json"}}]},
        "result":{"attributes":{"type":"form","block_sizes":[12]},"columnAttributes":[{"control":"user_view","caption":false},{"control":"user_view","caption":false}],
            "rows":[{"values":[{"value":{"ref":{"name":"left"},"args":{}}},{"value":{"ref":{"name":"right"},"args":{}}}]}]}
    });
    let mut root = reply(&wb, cx, json!({"session":"one","view":parent,"pageToken":FIRST}));
    assert_eq!(sent(&mut root)["scope"], 1);
    let mut left = reply(&wb, cx, json!({"session":"one","view":table(&[(7,"north")]),"pageToken":SECOND}));
    assert_eq!(sent(&mut left)["scope"], 2);
    let mut pending = reply(&wb, cx, json!({"session":"one","view":table(&[(9,"right")]),"pageToken":THIRD}));
    click(cx, "ozma-child-1-input");
    cx.simulate_input("north");
    click(cx, "ozma-child-2-input");
    cx.simulate_keystrokes("escape");
    event(&wb, cx, THIRD, "patch");
    advance(cx, 1000);
    assert_eq!(sent(&mut pending)["realtime"], THIRD);
    let mut after = reply(&wb, cx, json!({"session":"one","view":table(&[(9,"updated")]),"pageToken":FOURTH}));
    advance(cx, 1000);
    assert!(after.try_recv().unwrap().is_none());
    click(cx, "ozma-child-1-input");
    advance(cx, 1000);
    let query = sent(&mut after);
    assert_eq!(query["scope"], 1);
    assert_eq!(query["search"], "north");
}

#[gpui::test]
fn an_explicit_move_beats_a_deleted_anonymous_parent_with_the_same_link(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    open(&wb, cx, "one");
    let row = json!({"values":[{"value":{"ref":{"name":"items"},"args":{}}}]});
    let mut parent = json!({
        "info":{"columns":[{"name":"items","valueType":{"type":"json"}}]},
        "result":{"attributes":{"type":"form"},"columnAttributes":[{"control":"user_view"}],"rows":[row,row]}
    });
    let mut root = reply(&wb, cx, json!({"session":"one","view":parent,"pageToken":FIRST}));
    assert_eq!(sent(&mut root)["scope"], 1);
    let mut first = reply(&wb, cx, json!({"session":"one","view":table(&[(7,"discard")]),"pageToken":SECOND}));
    wb.update(cx, |wb, _| wb.ozma.as_mut().unwrap().load_visible_row(0, 1));
    assert_eq!(sent(&mut first)["scope"], 2);
    let mut second = reply(&wb, cx, json!({"session":"one","view":table(&[(8,"retain")]),"pageToken":THIRD}));
    event(&wb, cx, FIRST, "patch");
    advance(cx, 400);
    assert_eq!(sent(&mut second)["realtime"], FIRST);
    parent["result"]["rows"] = json!([]);
    let mut idle = reply(&wb, cx, json!({
        "session":"one","view":parent,"pageToken":FOURTH,
        "rowPatch":{"base":FIRST,"length":1,"moves":[[0,1]],"indices":[]}
    }));
    assert!(idle.try_recv().unwrap().is_none());
    wb.update(cx, |wb, _| {
        let view = wb.ozma.as_ref().unwrap();
        assert!(view.model_at(1).is_none());
        assert_eq!(view.model_at(2).unwrap().value(0, 0), "retain");
    });
}

#[gpui::test]
fn an_invalid_internal_delta_retries_as_a_full_read_without_advancing_the_page(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    open(&wb, cx, "one");
    let mut initial = reply(&wb, cx, json!({"session":"one","view":table(&[(7,"old")]),"pageToken":FIRST}));
    event(&wb, cx, FIRST, "patch");
    advance(cx, 400);
    assert_eq!(sent(&mut initial)["realtime"], FIRST);
    let mut pending = reply(&wb, cx, json!({
        "session":"one","view":table(&[(8,"stale")]),"pageToken":SECOND,
        "rowPatch":{"base":THIRD,"length":1,"moves":[],"indices":[0]}
    }));
    advance(cx, 2000);
    let query = sent(&mut pending);
    assert_eq!(query["type"], "load");
    assert!(query.get("realtime").is_none());
    wb.update(cx, |wb, _| assert_eq!(wb.ozma.as_ref().unwrap().model_at(0).unwrap().value(0, 0), "old"));
}

#[gpui::test]
fn unchanged_permissions_advance_only_the_page_token(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    open(&wb, cx, "one");
    let mut initial = reply(&wb, cx, json!({"session":"one","view":table(&[(7,"original")]),"pageToken":FIRST}));
    click(cx, "ozma-check-0");
    let before = wb.update(cx, |wb, _| wb.ozma.as_ref().unwrap().revision);
    event(&wb, cx, FIRST, "patch");
    advance(cx, 400);
    assert_eq!(sent(&mut initial)["realtime"], FIRST);
    let mut idle = reply(&wb, cx, json!({"session":"one","base":FIRST,"unchanged":true,"pageToken":SECOND}));
    wb.update(cx, |wb, _| {
        let view = wb.ozma.as_ref().unwrap();
        assert_eq!(view.revision, before);
        assert!(view.grid.selected.contains(&0));
        assert_eq!(view.model_at(0).unwrap().page_token.as_deref(), Some(SECOND));
        assert_eq!(view.model_at(0).unwrap().value(0, 0), "original");
    });
    event(&wb, cx, FIRST, "patch");
    advance(cx, 2000);
    assert!(idle.try_recv().unwrap().is_none());
    event(&wb, cx, SECOND, "patch");
    advance(cx, 400);
    assert_eq!(sent(&mut idle)["realtime"], SECOND);
}

#[gpui::test]
fn cached_back_preserves_the_grid_until_a_change_to_the_previous_page(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    open(&wb, cx, "one");
    let mut page = table(&(1..=25).map(|i| (i, "north")).collect::<Vec<_>>());
    page["result"]["attributes"]["lazy_load"] = json!({"pagination":{"per_page":25}});
    let mut initial = reply(&wb, cx, json!({"session":"one","view":page,"pageSize":25}));
    click(cx, "ozma-input");
    cx.simulate_input("north");
    cx.simulate_keystrokes("enter");
    cx.run_until_parked();
    assert_eq!(sent(&mut initial)["search"], "north");
    let mut parent = reply(&wb, cx, json!({"session":"one","view":page,"pageToken":FIRST,"cursor":"first"}));
    invoke(&wb, cx, json!({"session":"one","realtime":{"online":true}}));
    click(cx, "ozma-check-0");
    wb.update(cx, |wb, cx| {
        wb.ozma.as_ref().unwrap().grid.list.scroll_to_reveal_item(24);
        cx.notify();
    });
    cx.run_until_parked();
    let visit = |cx: &mut VisualTestContext, pending: &mut Request, token: &str| {
        wb.update_in(cx, |wb, w, cx| wb.ozma_link(json!({"ref":{"name":"other"}}), None, w, cx));
        assert_eq!(sent(pending)["target"]["name"], "other");
        reply(&wb, cx, json!({"session":"one","view":table(&[(7,"other")]),"pageToken":token}))
    };
    let mut other = visit(cx, &mut parent, SECOND);
    click(cx, "ozma-back");
    assert!(other.try_recv().unwrap().is_none(), "clean Back should keep the reply idle");
    let check = |cx: &mut VisualTestContext| wb.read_with(cx, |wb, _| {
        let view = wb.ozma.as_ref().unwrap();
        assert_eq!(view.model_at(0).unwrap().value(0, 0), "north");
        assert_eq!(view.input.input.value, "north");
        assert!(view.grid.selected.contains(&0));
        assert!(view.grid.list.logical_scroll_top().item_ix > 0);
    });
    check(cx);
    click(cx, "ozma-reload");
    let refresh = sent(&mut other);
    assert_eq!(refresh["search"], "north");
    assert_eq!(refresh["limit"], 25);
    assert!(refresh.get("cursor").is_none() && refresh.get("realtime").is_none());
    let mut retry = reply(&wb, cx, json!({"session":"one","error":"Temporarily unavailable"}));
    check(cx);
    click(cx, "ozma-reload");
    assert_eq!(sent(&mut retry)["type"], "load");
    let mut refreshed = reply(&wb, cx, json!({"session":"one","view":page,"pageToken":THIRD,"cursor":"fresh"}));
    check(cx);
    let mut next = visit(cx, &mut refreshed, FOURTH);
    event(&wb, cx, THIRD, "reload");
    advance(cx, 500);
    assert!(next.try_recv().unwrap().is_none(), "the other page did not change");
    click(cx, "ozma-back");
    let read = sent(&mut next);
    assert_eq!(read["search"], "north");
    assert!(read.get("cursor").is_none() && read.get("target").is_none());
}

#[gpui::test]
fn cached_back_invalidation_spares_drafts_and_access_loss_blocks_late_rows(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    open(&wb, cx, "one");
    let mut draft = reply(&wb, cx, json!({"session":"one","view":table(&[(7,"original")])}));
    wb.update(cx, |wb, cx| {
        let view = wb.ozma.as_mut().unwrap();
        view.model.as_mut().unwrap().edit(0, 0, Some("local")).unwrap();
        view.changed(cx);
    });
    open(&wb, cx, "two");
    let mut clean = reply(&wb, cx, json!({"session":"two","view":table(&[(8,"current")])}));
    let invalidate = |cx: &mut VisualTestContext, session: &str, generation: u64, reason: &str| {
        let event = json!({"session":session,"invalidate":{"generation":generation,"reason":reason}});
        assert!(matches!(invoke(&wb, cx, event), Outcome::Ready(Ok(Value::Null))));
    };
    invalidate(cx, "one", 1, "write");
    let first = wb.read_with(cx, |wb, _| wb.ozma.session("one").unwrap());
    wb.read_with(cx, |wb, _| {
        let view = wb.ozma.get(first).unwrap();
        assert!(view.visible() && view.dirty());
        assert_eq!(view.model_at(0).unwrap().value(0, 0), "local");
    });
    click(cx, "ozma-reload");
    assert_eq!(sent(&mut clean)["type"], "load");
    for session in ["one", "two"] {
        invalidate(cx, session, 2, "access");
    }
    let protected = |cx: &mut VisualTestContext| wb.read_with(cx, |wb, _| {
        assert!(wb.ozma.get(first).unwrap().dirty());
        assert!(wb.ozma.iter().all(|v| !v.visible() || v.model.is_none()), "revoked data was visible");
    });
    protected(cx);
    assert!(draft.try_recv().unwrap().is_none());
    let _late = invoke(&wb, cx, json!({"session":"two","generation":1,"view":table(&[(8,"stale")])}));
    protected(cx);
}

#[gpui::test]
fn tab_history_drops_evicted_watches_during_editing_and_after_options(cx: &mut gpui::TestAppContext) {
    for options in [false, true] {
        let (wb, cx) = fixture(cx);
        let (sender, messages) = std::sync::mpsc::channel::<crate::host_sync::HostMessage>();
        wb.update(cx, |wb, _| wb.host = crate::host_sync::HostSync::new(sender));
        let last_watch = || messages.try_iter()
            .filter(|msg| msg.args.first().and_then(Value::as_str) == Some("_isle.ozma.watch"))
            .map(|msg| msg.args[2].clone()).last();
        open(&wb, cx, "one");
        let mut first = reply(&wb, cx, json!({"session":"one","view":table(&[(7,"Parent")]),"pageToken":FIRST}));
        wb.update_in(cx, |wb, w, cx| wb.ozma_link(json!({"name":"other"}), None, w, cx));
        assert_eq!(sent(&mut first)["target"]["name"], "other");
        let other = if options { reference_draft() } else { table(&[(8,"Other")]) };
        let mut next = reply(&wb, cx, json!({"session":"one","view":other,"pageToken":SECOND}));
        let active = last_watch().unwrap();
        let watched = active.as_array().unwrap();
        assert!(watched.contains(&json!(FIRST)) && watched.contains(&json!(SECOND)));
        if options {
            click(cx, "ozma-new");
            click(cx, "ozma-value-0-2");
            assert_eq!(sent(&mut next)["type"], "options");
            advance(cx, 61_000);
            next = reply(&wb, cx, json!({"session":"one","options":[]}));
        } else {
            click(cx, "ozma-value-0-0");
            cx.simulate_input("draft");
            event(&wb, cx, FIRST, "reload");
        }
        assert_eq!(last_watch(), Some(json!([SECOND])));
        assert!(next.try_recv().unwrap().is_none());
    }
}
