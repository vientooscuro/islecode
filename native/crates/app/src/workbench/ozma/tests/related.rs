#[path = "buttons.rs"]
mod buttons;
#[path = "chrome.rs"]
mod chrome;
#[path = "export.rs"]
mod export;
#[path = "expand.rs"]
mod expand;
#[path = "fields.rs"]
mod fields;
#[path = "range.rs"]
mod range;
#[path = "results.rs"]
mod results;

use super::*;
use gpui::{Entity, VisualTestContext};

type Request = oneshot::Receiver<Result<Value, Value>>;

pub(super) fn project(id: i64, name: &str, related: Value) -> Value {
    let mut page = model::records::tests::writable();
    page["result"]["attributes"] = json!({"type":"form","block_sizes":[12]});
    page["result"]["columnAttributes"][2] = if related.is_null() {
        json!({"visible":false})
    } else {
        json!({"control":"user_view","caption":false})
    };
    page["result"]["rows"] = json!([{"mainId":id,"domainId":1,"entityIds":{"1":{"id":id}},"values":[{"value":name},{"value":"new"},{"value":related}]}]);
    page
}

pub(super) fn reply(wb: &Entity<Workbench>, cx: &mut VisualTestContext, data: Value) -> Outcome {
    let result = wb.update_in(cx, |wb, w, cx| wb.execute_command("_isle.ozma.userView", vec![data], w, cx));
    cx.run_until_parked();
    result
}

fn load(wb: &Entity<Workbench>, cx: &mut VisualTestContext, page: Value) -> Request {
    let Outcome::Pending(rx) = reply(wb, cx, json!({"session":"related","view":page})) else {
        panic!("missing request channel")
    };
    rx
}

pub(super) fn open(wb: &Entity<Workbench>, cx: &mut VisualTestContext, page: Value) -> Request {
    reply(wb, cx, json!({"session":"related","open":true,"schema":"crm","title":"Projects"}));
    load(wb, cx, page)
}

fn sent(rx: &mut Request) -> Value {
    rx.try_recv().unwrap().expect("no request sent").unwrap()
}

fn type_in(cx: &mut VisualTestContext, selector: &'static str, value: &str) {
    click(cx, selector);
    cx.simulate_input(value);
    cx.simulate_keystrokes("enter");
    cx.run_until_parked();
}

fn table_page(wb: &Entity<Workbench>, cx: &mut VisualTestContext, ids: &[i64], size: usize, more: bool) -> Request {
    let mut page = project(1, "Account", Value::Null);
    page["result"]["attributes"] = json!({"type":"table","lazy_load":{"pagination":{"per_page":10}}});
    page["result"]["rows"] = Value::Array(ids.iter().map(|id| {
        json!({"mainId":id,"domainId":1,"entityIds":{"1":{"id":id}},"values":[{"value":"Account"},{"value":"new"},{}]})
    }).collect());
    let Outcome::Pending(rx) = reply(wb, cx, json!({"session":"related","view":page,"pageSize":size,"more":more})) else {
        panic!("missing table request")
    };
    rx
}

#[gpui::test]
fn userview_pages_keep_search_size_and_only_unambiguous_selection(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let Outcome::Ready(Ok(first)) = reply(&wb, cx, json!({"session":"related","open":true,"args":{"state":"open"}})) else { panic!() };
    assert_eq!(first["limit"], 50);
    assert_eq!(first["autoPage"], true);
    assert_eq!(first["args"], json!({"state":"open"}));
    let mut next = table_page(&wb, cx, &[1, 2], 10, true);
    click(cx, "ozma-next");
    assert_eq!(sent(&mut next)["offset"], 10);
    let mut resize = table_page(&wb, cx, &[11, 12], 10, true);
    click(cx, "ozma-page-size");
    click(cx, "ozma-page-size-5");
    let op = sent(&mut resize);
    assert_eq!(op["offset"], 0);
    assert_eq!(op["limit"], 5);
    let mut search = table_page(&wb, cx, &[1, 2], 5, true);
    click(cx, "ozma-input");
    cx.simulate_input("need");
    cx.run_until_parked();
    assert!(search.try_recv().unwrap().is_none());
    cx.executor().advance_clock(std::time::Duration::from_secs(1));
    cx.run_until_parked();
    assert_eq!(sent(&mut search)["search"], "need");
    cx.simulate_input("le");
    cx.simulate_keystrokes("enter");
    let mut latest = table_page(&wb, cx, &[99], 5, false);
    let op = sent(&mut latest);
    assert_eq!(op["search"], "needle");
    assert_eq!(op["args"], first["args"]);
    assert_eq!(op["offset"], 0);
    let mut next = table_page(&wb, cx, &[3, 4], 5, true);
    assert!(cx.debug_bounds("ozma-table-row-0").is_some());
    click(cx, "ozma-next");
    let op = sent(&mut next);
    assert_eq!(op["search"], "needle");
    assert_eq!(op["offset"], 5);
    assert_eq!(op["limit"], 5);
    let mut refresh = table_page(&wb, cx, &[15, 16], 5, false);
    click(cx, "ozma-check-1");
    click(cx, "ozma-reload");
    let op = sent(&mut refresh);
    assert_eq!(op["offset"], 5);
    assert_eq!(op["search"], "needle");
    let mut repeat = table_page(&wb, cx, &[16, 15], 5, false);
    wb.update(cx, |wb, _| assert_eq!(wb.ozma.as_ref().unwrap().grid.selected, indexmap::IndexSet::from([0])));
    click(cx, "ozma-reload");
    sent(&mut repeat);
    let mut clear = table_page(&wb, cx, &[16, 16], 5, false);
    wb.update(cx, |wb, _| assert!(wb.ozma.as_ref().unwrap().grid.selected.is_empty()));
    click(cx, "ozma-input");
    cx.simulate_keystrokes("escape");
    cx.run_until_parked();
    let op = sent(&mut clear);
    assert_eq!(op["offset"], 0);
    assert!(op.get("search").is_none());
    let mut idle = table_page(&wb, cx, &[1], 5, true);
    cx.executor().advance_clock(std::time::Duration::from_secs(1));
    cx.run_until_parked();
    assert!(idle.try_recv().unwrap().is_none());
}

#[gpui::test]
fn userview_pages_keep_dirty_search_local_until_save_then_retry_only_the_read(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    reply(&wb, cx, json!({"session":"related","open":true}));
    let mut save = table_page(&wb, cx, &[7, 8], 10, false);
    type_in(cx, "ozma-value-0-0", "Changed");
    type_in(cx, "ozma-input", "changed");
    cx.executor().advance_clock(std::time::Duration::from_secs(1));
    cx.run_until_parked();
    assert!(save.try_recv().unwrap().is_none());
    wb.update(cx, |wb, _| assert_eq!(wb.ozma.as_ref().unwrap().grid.rows, [0]));
    click(cx, "ozma-save");
    assert_eq!(sent(&mut save)["operations"][0]["id"], 7);
    let Outcome::Ready(Ok(load)) = reply(&wb, cx, json!({"session":"related","results":[{"type":"update","id":7}]})) else { panic!() };
    assert_eq!(load["search"], "changed");
    assert_eq!(load["offset"], 0);
    let Outcome::Pending(mut retry) = reply(&wb, cx, json!({"session":"related","error":"Unavailable"})) else { panic!() };
    assert!(cx.debug_bounds("ozma-save").is_none());
    click(cx, "ozma-retry");
    assert_eq!(sent(&mut retry), load);
}

#[gpui::test]
fn userview_pages_route_nested_search_and_ime_to_the_child(cx: &mut gpui::TestAppContext) {
    use gpui::EntityInputHandler;
    let (wb, cx) = fixture(cx);
    let mut child = open(&wb, cx, project(9, "Parent", json!({"ref":{"name":"tasks"},"args":{"state":"open"}})));
    let initial = sent(&mut child);
    assert_eq!(initial["limit"], 20);
    assert_eq!(initial["autoPage"], true);
    let mut search = table_page(&wb, cx, &[8], 10, true);
    click(cx, "ozma-child-1-input");
    wb.update_in(cx, |wb, w, cx| wb.replace_and_mark_text_in_range(None, "あ", Some(1..1), w, cx));
    cx.run_until_parked();
    cx.executor().advance_clock(std::time::Duration::from_secs(1));
    cx.run_until_parked();
    assert!(search.try_recv().unwrap().is_none());
    wb.update_in(cx, |wb, w, cx| wb.replace_text_in_range(None, "愛", w, cx));
    cx.simulate_keystrokes("enter");
    cx.run_until_parked();
    let op = sent(&mut search);
    assert_eq!(op["target"], initial["target"]);
    assert_eq!(op["args"], json!({"state":"open"}));
    assert_eq!(op["search"], "愛");
    let mut more = table_page(&wb, cx, &[8], 10, true);
    click(cx, "ozma-child-1-next");
    let op = sent(&mut more);
    assert_eq!(op["offset"], 10);
    assert_eq!(op["search"], "愛");
    let _pending = table_page(&wb, cx, &[18], 10, false);
    wb.update(cx, |wb, _| {
        let view = wb.ozma.as_ref().unwrap();
        assert_eq!(view.model_at(0).unwrap().main_id(0), Some(9));
        assert_eq!(view.model_at(1).unwrap().main_id(0), Some(18));
    });
}

#[gpui::test]
fn userview_revision_unmark_commits_one_search_without_another_replacement(cx: &mut gpui::TestAppContext) {
    use gpui::EntityInputHandler;
    let (wb, cx) = fixture(cx);
    reply(&wb, cx, json!({"session":"related","open":true}));
    let mut search = table_page(&wb, cx, &[7], 10, false);
    click(cx, "ozma-input");
    wb.update_in(cx, |wb, w, cx| wb.replace_and_mark_text_in_range(None, "京都", Some(2..2), w, cx));
    cx.executor().advance_clock(std::time::Duration::from_secs(1));
    cx.run_until_parked();
    assert!(search.try_recv().unwrap().is_none());
    wb.update_in(cx, |wb, w, cx| wb.unmark_text(w, cx));
    cx.run_until_parked();
    cx.executor().advance_clock(std::time::Duration::from_secs(1));
    cx.run_until_parked();
    assert_eq!(sent(&mut search)["search"], "京都");
    let mut idle = table_page(&wb, cx, &[7], 10, false);
    wb.update_in(cx, |wb, w, cx| wb.unmark_text(w, cx));
    cx.executor().advance_clock(std::time::Duration::from_secs(1));
    cx.run_until_parked();
    assert!(idle.try_recv().unwrap().is_none());
}

#[gpui::test]
fn userview_revision_save_waits_for_committed_search_and_keeps_retry_available(cx: &mut gpui::TestAppContext) {
    use gpui::EntityInputHandler;
    let (wb, cx) = fixture(cx);
    reply(&wb, cx, json!({"session":"related","open":true}));
    let mut save = table_page(&wb, cx, &[7], 10, false);
    type_in(cx, "ozma-value-0-0", "Changed");
    click(cx, "ozma-input");
    wb.update_in(cx, |wb, w, cx| wb.replace_and_mark_text_in_range(None, "京", Some(1..1), w, cx));
    wb.update(cx, |wb, cx| {
        let view = wb.ozma.as_ref().unwrap();
        assert_eq!(view.input.input.value, "京");
        assert_eq!(view.grid.filter, "");
        assert_eq!(wb.save_ozma(cx).try_recv(), Ok(Some(false)));
        wb.ozma_submit(None, cx);
    });
    assert!(save.try_recv().unwrap().is_none());
    wb.update_in(cx, |wb, w, cx| wb.replace_text_in_range(None, "京都", w, cx));
    click(cx, "ozma-save");
    assert_eq!(sent(&mut save)["operations"][0]["id"], 7);
    let Outcome::Ready(Ok(load)) = reply(&wb, cx, json!({"session":"related","results":[{"type":"update","id":7}]})) else { panic!() };
    assert_eq!(load["search"], "京都");
    let Outcome::Pending(mut retry) = reply(&wb, cx, json!({"session":"related","error":"Unavailable"})) else { panic!() };
    click(cx, "ozma-retry");
    assert_eq!(sent(&mut retry), load);
}

#[test]
fn userview_revision_entry_id_alone_cannot_select_a_different_main_record() {
    let model = |ids: &[i64]| {
        let mut page = model::records::tests::writable();
        page["result"]["columnAttributes"][2] = json!({"entry_id":true});
        page["result"]["rows"] = Value::Array(ids.iter().map(|&id| json!({"mainId":id,"values":[{},{},{"value":42}]})).collect());
        Model::parse(&page).unwrap()
    };
    let old = model(&[7]);
    let checked = std::collections::BTreeSet::from([0]);
    assert!(model(&[8]).restored_selection(&old, &checked).is_empty());
    assert!(model(&[7, 7]).restored_selection(&old, &checked).is_empty());
    assert!(old.restored_selection(&model(&[7, 7]), &checked).is_empty());
    assert_eq!(old.restored_selection(&old, &checked), checked);
}

fn sibling_tables(wb: &Entity<Workbench>, cx: &mut VisualTestContext) -> Request {
    let mut page = project(7, "Parent", json!({"ref":{"name":"first"}}));
    page["info"]["columns"].as_array_mut().unwrap().push(json!({"name":"second"}));
    page["result"]["columnAttributes"].as_array_mut().unwrap().push(json!({"control":"user_view","caption":false}));
    page["result"]["rows"][0]["values"].as_array_mut().unwrap().push(json!({"value":{"ref":{"name":"second"}}}));
    let mut first = open(wb, cx, page);
    assert_eq!(sent(&mut first)["target"]["name"], "first");
    let mut second = table_page(wb, cx, &[8], 10, false);
    assert_eq!(sent(&mut second)["target"]["name"], "second");
    table_page(wb, cx, &[9], 10, false)
}

#[gpui::test]
fn userview_pending_search_survives_a_sibling_refresh(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut refresh = sibling_tables(&wb, cx);
    click(cx, "ozma-child-1-input");
    cx.simulate_input("north");
    click(cx, "ozma-child-2-reload");
    let op = sent(&mut refresh);
    assert_eq!(op["target"]["name"], "second");
    assert!(op.get("search").is_none());
    let mut pending = table_page(&wb, cx, &[9], 10, false);
    click(cx, "ozma-child-1-input");
    cx.executor().advance_clock(std::time::Duration::from_secs(1));
    cx.run_until_parked();
    let op = sent(&mut pending);
    assert_eq!(op["target"]["name"], "first");
    assert_eq!(op["search"], "north");
}

#[gpui::test]
fn userview_revision_returning_to_a_child_resumes_its_pending_search(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut pending = sibling_tables(&wb, cx);
    click(cx, "ozma-child-1-input");
    cx.simulate_input("north");
    click(cx, "ozma-child-2-input");
    cx.simulate_input("south");
    click(cx, "ozma-child-1-input");
    assert!(pending.try_recv().unwrap().is_none());
    cx.executor().advance_clock(std::time::Duration::from_secs(1));
    cx.run_until_parked();
    let search = sent(&mut pending);
    assert_eq!(search["target"]["name"], "first");
    assert_eq!(search["search"], "north");
    let mut next = table_page(&wb, cx, &[8], 10, false);
    click(cx, "ozma-child-2-input");
    cx.simulate_keystrokes("enter");
    cx.run_until_parked();
    let search = sent(&mut next);
    assert_eq!(search["target"]["name"], "second");
    assert_eq!(search["search"], "south");
}

#[gpui::test]
fn userview_revision_refresh_reconciles_changed_server_layout_and_page_mode(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    reply(&wb, cx, json!({"session":"related","open":true}));
    let mut search = table_page(&wb, cx, &[7], 10, false);
    type_in(cx, "ozma-input", "account");
    assert_eq!(sent(&mut search)["search"], "account");
    let mut refresh = table_page(&wb, cx, &[7], 10, false);
    click(cx, "ozma-reload");
    assert_eq!(sent(&mut refresh)["search"], "account");
    let board = |cx: &mut VisualTestContext, size| {
        let Outcome::Pending(rx) = reply(&wb, cx, json!({"session":"related","view":board::tests::data(),"pageSize":size})) else { panic!() };
        rx
    };
    let mut reset = board(cx, 10);
    let new_page = sent(&mut reset);
    assert!(new_page.get("search").is_none());
    assert_eq!(new_page["offset"], 0);
    let mut same = board(cx, 5000);
    wb.update(cx, |wb, _| {
        let v = wb.ozma.as_mut().unwrap();
        assert_eq!(v.layout, Layout::Board);
        assert_eq!(v.query_at(0).page_size, 5000);
        assert!(!v.query_at(0).paginated());
        v.layout = Layout::Form;
    });
    click(cx, "ozma-reload");
    assert_eq!(sent(&mut same)["limit"], 5000);
    let mut changed = board(cx, 5000);
    wb.update(cx, |wb, _| assert_eq!(wb.ozma.as_ref().unwrap().layout, Layout::Form));
    click(cx, "ozma-reload");
    sent(&mut changed);
    let mut idle = table_page(&wb, cx, &[8], 5000, false);
    if let Some(reset) = idle.try_recv().unwrap() {
        assert_eq!(reset.unwrap()["offset"], 0);
        idle = table_page(&wb, cx, &[8], 10, false);
    }
    assert!(idle.try_recv().unwrap().is_none());
    assert!(cx.debug_bounds("ozma-page-size").is_some());
    wb.update(cx, |wb, _| {
        let view = wb.ozma.as_ref().unwrap();
        assert_eq!(view.layout, Layout::Table);
        assert_eq!(view.query_at(0).page_size, 10);
    });
}

#[gpui::test]
fn userview_revision_large_dirty_table_does_not_rescan_or_drop_selection_while_typing(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    reply(&wb, cx, json!({"session":"related","open":true}));
    let mut page = model::records::tests::writable();
    page["result"]["attributes"] = json!({"type":"board"});
    page["result"]["columnAttributes"][1]["board_group"] = true.into();
    page["result"]["rows"] = Value::Array((1..=501).map(|id| {
        json!({"mainId":id,"domainId":1,"entityIds":{"1":{"id":id}},"values":[{"value":"Account"},{"value":"new"},{}]})
    }).collect());
    let Outcome::Pending(mut idle) = reply(&wb, cx, json!({"session":"related","view":page,"pageSize":5000})) else { panic!() };
    wb.update(cx, |wb, cx| {
        wb.ozma.as_mut().unwrap().layout = Layout::Table;
        wb.ozma_patch(0, vec![(0, 0, json!("Changed"))], cx);
    });
    click(cx, "ozma-check-all");
    click(cx, "ozma-input");
    cx.simulate_input("missing");
    cx.executor().advance_clock(std::time::Duration::from_secs(1));
    cx.run_until_parked();
    assert!(idle.try_recv().unwrap().is_none());
    wb.update(cx, |wb, _| {
        let grid = &wb.ozma.as_ref().unwrap().grid;
        assert_eq!(grid.rows.len(), 501);
        assert_eq!(grid.selected.len(), 501);
    });
    wb.update(cx, |wb, cx| wb.ozma_patch(0, vec![(0, 0, json!("Account"))], cx));
    cx.executor().advance_clock(std::time::Duration::from_secs(1));
    cx.run_until_parked();
    assert!(cx.debug_bounds("ozma-save").is_none());
    assert_eq!(sent(&mut idle)["search"], "missing");
}

#[gpui::test]
fn userview_pending_search_resumes_after_undoing_the_last_delete(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    reply(&wb, cx, json!({"session":"related","open":true}));
    let mut pending = table_page(&wb, cx, &[7], 10, false);
    click(cx, "ozma-delete-0");
    cx.simulate_keystrokes("enter");
    type_in(cx, "ozma-input", "account");
    assert!(pending.try_recv().unwrap().is_none());
    click(cx, "ozma-restore-0");
    cx.executor().advance_clock(std::time::Duration::from_secs(1));
    cx.run_until_parked();
    assert_eq!(sent(&mut pending)["search"], "account");
}

#[gpui::test]
fn userview_window_failed_search_ignores_a_pending_space_but_allows_explicit_retry(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    reply(&wb, cx, json!({"session":"related","open":true}));
    let mut search = table_page(&wb, cx, &[1], 10, false);
    type_in(cx, "ozma-input", "north");
    assert_eq!(sent(&mut search)["search"], "north");
    cx.simulate_input(" ");
    let Outcome::Pending(mut retry) = reply(&wb, cx, json!({"session":"related","error":"Unavailable"})) else { panic!() };
    cx.executor().advance_clock(std::time::Duration::from_secs(1));
    cx.run_until_parked();
    assert!(retry.try_recv().unwrap().is_none());
    cx.simulate_keystrokes("enter");
    cx.run_until_parked();
    assert_eq!(sent(&mut retry)["search"], "north");
}

#[gpui::test]
fn userview_window_only_next_and_previous_send_the_last_cursor(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    reply(&wb, cx, json!({"session":"related","open":true}));
    let mut page = project(1, "Account", Value::Null);
    page["result"]["attributes"] = json!({"type":"table","lazy_load":{"pagination":{"per_page":10}}});
    let show = |cx: &mut VisualTestContext, cursor: &str| {
        let Outcome::Pending(rx) = reply(&wb, cx, json!({"session":"related","view":page,"pageSize":10,"more":true,"cursor":cursor})) else { panic!() };
        rx
    };
    let mut first = show(cx, "one");
    click(cx, "ozma-next");
    let next = sent(&mut first);
    assert_eq!(next["pageMode"], "pages");
    assert_eq!(next["scope"], 0);
    assert_eq!(next["cursor"], "one");
    assert_eq!(next["offset"], 10);
    let mut second = show(cx, "two");
    click(cx, "ozma-prev");
    let prev = sent(&mut second);
    assert_eq!(prev["cursor"], "two");
    assert_eq!(prev["offset"], 0);
    let mut fresh = show(cx, "three");
    click(cx, "ozma-reload");
    assert!(sent(&mut fresh).get("cursor").is_none());
    let mut search = show(cx, "four");
    type_in(cx, "ozma-input", "account");
    assert!(sent(&mut search).get("cursor").is_none());
}

fn infinite_rows(ids: impl IntoIterator<Item = i64>, size: usize, boundary: Option<&str>, offset: Option<usize>) -> Value {
    let mut view = model::records::tests::writable();
    view["result"]["rows"] = Value::Array(ids.into_iter().map(|id| {
        json!({"mainId":id,"domainId":1,"entityIds":{"1":{"id":id}},"values":[{"value":format!("Entry {id:04}")},{"value":"new"},{}]})
    }).collect());
    let mut data = json!({"session":"related","view":view,"pageSize":size,"more":boundary.is_some(),"boundary":boundary});
    if let Some(offset) = offset {
        data["append"] = (offset != 0).into();
        data["offset"] = offset.into();
    }
    data
}

#[gpui::test]
fn userview_window_scroll_appends_once_preserving_position_selection_and_joined_bindings(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    reply(&wb, cx, json!({"session":"related","open":true}));
    let Outcome::Pending(mut more) = reply(&wb, cx, infinite_rows(1..=50, 50, Some("tail"), None)) else { panic!() };
    click(cx, "ozma-check-0");
    wb.update(cx, |wb, cx| {
        wb.ozma.as_ref().unwrap().grid.list.scroll_to_reveal_item(49);
        cx.notify();
    });
    cx.run_until_parked();
    let position = wb.update(cx, |wb, _| wb.ozma.as_ref().unwrap().grid.list.viewport_bounds().center());
    cx.simulate_event(gpui::ScrollEvent {
        position,
        delta: gpui::ScrollDelta::Pixels(gpui::point(gpui::px(0.), gpui::px(-80.))),
        modifiers: Default::default(),
        touch_phase: gpui::TouchPhase::Moved,
        source: gpui::ScrollSource::Pointer,
    });
    cx.run_until_parked();
    let op = sent(&mut more);
    assert_eq!(op["append"], true);
    assert_eq!(op["boundary"], "tail");
    assert_eq!(op["pageMode"], "infinite");
    assert_eq!(op["offset"], 50);
    assert_eq!(op["limit"], 50);
    let top = wb.update(cx, |wb, _| wb.ozma.as_ref().unwrap().grid.list.logical_scroll_top().item_ix);
    assert!(top > 0);
    let Outcome::Pending(mut idle) = reply(&wb, cx, infinite_rows(50..=66, 50, None, Some(50))) else { panic!() };
    wb.update(cx, |wb, cx| {
        let view = wb.ozma.as_ref().unwrap();
        assert_eq!(view.grid.rows.len(), 67);
        assert_eq!(view.grid.list.logical_scroll_top().item_ix, top);
        assert!(view.grid.selected.contains(&0));
        assert_eq!(view.model_at(0).unwrap().main_id(66), Some(66));
        wb.ozma_patch(0, vec![(50, 0, json!("Edited"))], cx);
        assert_eq!(wb.ozma.as_ref().unwrap().model_at(0).unwrap().value(49, 0), "Edited");
        wb.discard_ozma(cx);
        assert_eq!(wb.ozma.as_ref().unwrap().model_at(0).unwrap().value(50, 0), "Entry 0050");
    });
    assert!(idle.try_recv().unwrap().is_none());
    assert!(cx.debug_bounds("ozma-load-more").is_none());
}

#[gpui::test]
fn userview_window_nested_retry_replaces_the_prefix_without_losing_sort_or_parent_draft(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut child = open(&wb, cx, project(7, "Parent", json!({"ref":{"name":"tasks"}})));
    sent(&mut child);
    let Outcome::Pending(mut more) = reply(&wb, cx, infinite_rows([8, 9], 20, Some("short"), None)) else { panic!() };
    type_in(cx, "ozma-value-0-0", "Pending parent");
    click(cx, "ozma-child-1-column-0");
    click(cx, "ozma-child-1-check-0");
    click(cx, "ozma-child-1-load-more");
    let op = sent(&mut more);
    assert_eq!(op["scope"], 1);
    assert_eq!(op["append"], true);
    assert_eq!(op["offset"], 2);
    assert_eq!(op["limit"], 20);
    let Outcome::Pending(mut retry) = reply(&wb, cx, json!({"session":"related","error":"Unavailable"})) else { panic!() };
    assert!(retry.try_recv().unwrap().is_none());
    click(cx, "ozma-related-0-2-load");
    let again = sent(&mut retry);
    assert_eq!(again["type"], "load");
    assert_eq!(again["append"], true);
    let Outcome::Pending(mut idle) = reply(&wb, cx, infinite_rows([10, 8, 9], 20, Some("next"), Some(0))) else { panic!() };
    wb.update(cx, |wb, cx| {
        let view = wb.ozma.as_ref().unwrap();
        assert_eq!(view.model_at(0).unwrap().value(0, 0), "Pending parent");
        assert_eq!(view.grid_at(1).rows, [1, 2, 0]);
        assert_eq!(view.grid_at(1).selected, indexmap::IndexSet::from([1]));
        wb.ozma_patch(1, vec![(0, 0, json!("Pending child"))], cx);
    });
    cx.run_until_parked();
    assert!(cx.debug_bounds("ozma-child-1-load-more").is_none());
    assert!(idle.try_recv().unwrap().is_none());
}

#[gpui::test]
fn userview_window_search_supersedes_append_and_schema_changes_require_a_clean_reload(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    reply(&wb, cx, json!({"session":"related","open":true}));
    let Outcome::Pending(mut more) = reply(&wb, cx, infinite_rows([1], 50, Some("tail"), None)) else { panic!() };
    click(cx, "ozma-load-more");
    assert_eq!(sent(&mut more)["offset"], 1);
    type_in(cx, "ozma-input", "north");
    let Outcome::Pending(mut search) = reply(&wb, cx, infinite_rows([2], 50, None, Some(1))) else { panic!() };
    let op = sent(&mut search);
    assert_eq!(op["search"], "north");
    assert_eq!(op["offset"], 0);
    assert!(op.get("append").is_none() && op.get("boundary").is_none());
    let Outcome::Pending(mut clear) = reply(&wb, cx, infinite_rows([3], 50, None, None)) else { panic!() };
    cx.simulate_keystrokes("escape");
    cx.run_until_parked();
    assert!(sent(&mut clear).get("search").is_none());
    let Outcome::Pending(mut append) = reply(&wb, cx, infinite_rows([4], 50, Some("new"), None)) else { panic!() };
    click(cx, "ozma-load-more");
    sent(&mut append);
    let Outcome::Pending(mut retry) = reply(&wb, cx, json!({"session":"related","reload":true,"error":"Schema changed"})) else { panic!() };
    assert!(cx.debug_bounds("ozma-load-more").is_none());
    click(cx, "ozma-retry");
    let op = sent(&mut retry);
    assert_eq!(op["offset"], 0);
    assert_eq!(op["autoPage"], true);
    assert!(op.get("boundary").is_none());
}

fn continuation(wb: &Entity<Workbench>, cx: &mut VisualTestContext, data: Value) -> Request {
    let Outcome::Pending(rx) = reply(wb, cx, data) else { panic!("expected a request channel") };
    rx
}

#[gpui::test]
fn userview_continuation_revocation_beats_a_queued_search_clear(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    reply(&wb, cx, json!({"session":"related","open":true}));
    let mut search = table_page(&wb, cx, &[7], 10, false);
    type_in(cx, "ozma-input", "north");
    sent(&mut search);
    let mut page = project(7, "Account", Value::Null);
    page["result"]["attributes"] = json!({"type":"table","lazy_load":{"pagination":{"per_page":10}}});
    let mut turn = continuation(&wb, cx, json!({"session":"related","view":page,"pageSize":10,"more":true,"cursor":"filtered"}));
    click(cx, "ozma-next");
    let op = sent(&mut turn);
    click(cx, "ozma-input");
    cx.simulate_keystrokes("escape");
    let mut retry = continuation(&wb, cx, json!({"session":"related","reload":true,"error":"Access denied"}));
    cx.executor().advance_clock(std::time::Duration::from_secs(1));
    cx.run_until_parked();
    wb.update(cx, |wb, _| assert!(wb.ozma.as_ref().unwrap().model.is_none()));
    assert!(retry.try_recv().unwrap().is_none());
    assert_eq!(op["cursor"], "filtered");
    assert_eq!(op["search"], "north");
    click(cx, "ozma-retry");
    assert_eq!(sent(&mut retry)["autoPage"], true);
}

fn assert_prefix(op: &Value, depth: usize, step: usize) {
    assert_eq!(op["prefix"], depth);
    assert_eq!(op["limit"], step);
    assert_eq!(op["offset"], 0);
    assert!(op.get("cursor").is_none() && op.get("boundary").is_none() && op.get("append").is_none());
}

#[gpui::test]
fn userview_continuation_refresh_and_save_keep_depth_selection_and_scroll_until_search(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    reply(&wb, cx, json!({"session":"related","open":true}));
    let mut more = continuation(&wb, cx, infinite_rows(1..=50, 50, Some("tail"), None));
    click(cx, "ozma-load-more");
    sent(&mut more);
    let mut refresh = continuation(&wb, cx, infinite_rows(51..=67, 50, None, Some(50)));
    wb.update(cx, |wb, cx| {
        wb.ozma.as_ref().unwrap().grid.list.scroll_to_reveal_item(66);
        cx.notify();
    });
    click(cx, "ozma-check-66");
    click(cx, "ozma-reload");
    assert_prefix(&sent(&mut refresh), 67, 50);
    let mut data = infinite_rows(1..=67, 50, None, None);
    let mut save = continuation(&wb, cx, data.clone());
    let check = |wb: &Workbench| {
        let view = wb.ozma.as_ref().unwrap();
        assert_eq!(view.grid.rows.len(), 67);
        assert!(view.grid.selected.contains(&66));
        assert!(view.grid.list.logical_scroll_top().item_ix > 0);
    };
    wb.update(cx, |wb, cx| {
        check(wb);
        wb.ozma_patch(0, vec![(66, 0, json!("Changed"))], cx);
    });
    click(cx, "ozma-save");
    assert_eq!(sent(&mut save)["operations"][0]["id"], 67);
    let Outcome::Ready(Ok(op)) = reply(&wb, cx, json!({"session":"related","results":[{"type":"update","id":67}]})) else { panic!() };
    assert_prefix(&op, 67, 50);
    data["view"]["result"]["rows"][66]["values"][0]["value"] = json!("Changed");
    let mut search = continuation(&wb, cx, data);
    wb.update(cx, |wb, _| check(wb));
    type_in(cx, "ozma-input", "north");
    assert!(sent(&mut search).get("prefix").is_none());
}

#[gpui::test]
fn userview_continuation_back_reopens_only_an_unambiguous_joined_detail(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    reply(&wb, cx, json!({"session":"related","open":true,"schema":"crm"}));
    let joined = |start: usize, end: usize| {
        let ids = (start..end).map(|i| if i == 0 || i == 66 { 7 } else { i as i64 + 100 });
        let mut data = infinite_rows(ids, 50, (end == 50).then_some("tail"), (start > 0).then_some(start));
        data["view"]["result"]["columnAttributes"][2] = json!({"entry_id":true});
        for i in start..end {
            data["view"]["result"]["rows"][i - start]["values"][2]["value"] = json!(i);
        }
        data
    };
    let mut more = continuation(&wb, cx, joined(0, 50));
    click(cx, "ozma-load-more");
    sent(&mut more);
    let mut link = continuation(&wb, cx, joined(50, 67));
    for ambiguous in [false, true] {
        wb.update_in(cx, |wb, w, cx| {
            wb.ozma.as_mut().unwrap().set_detail(0, Some(66));
            wb.ozma_link(json!({"ref":{"name":"account"}}), None, w, cx);
        });
        sent(&mut link);
        let mut back = table_page(&wb, cx, &[9], 10, false);
        cx.executor().advance_clock(std::time::Duration::from_secs(61));
        leave(cx);
        let op = sent(&mut back);
        let mut data = joined(0, 67);
        if ambiguous {
            data["view"]["result"]["rows"][0]["values"][2]["value"] = json!(66);
        }
        link = continuation(&wb, cx, data);
        wb.update(cx, |wb, _| assert_eq!(wb.ozma.as_ref().unwrap().detail, (!ambiguous).then_some(66)));
        assert_prefix(&op, 67, 50);
    }
}

#[gpui::test]
fn userview_continuation_reloads_the_nested_prefix_under_the_same_parent(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let parent = project(100, "Parent", json!({"ref":{"name":"tasks"}}));
    let mut child = open(&wb, cx, parent.clone());
    sent(&mut child);
    let mut more = continuation(&wb, cx, infinite_rows(1..=20, 20, Some("tail"), None));
    click(cx, "ozma-child-1-load-more");
    sent(&mut more);
    let mut refresh = continuation(&wb, cx, infinite_rows(21..=27, 20, None, Some(20)));
    click(cx, "ozma-child-1-check-0");
    click(cx, "ozma-reload");
    assert!(sent(&mut refresh).get("prefix").is_none());
    let mut child = load(&wb, cx, parent);
    assert_prefix(&sent(&mut child), 27, 20);
    let _idle = continuation(&wb, cx, infinite_rows(1..=27, 20, None, None));
    wb.update(cx, |wb, _| {
        let grid = wb.ozma.as_ref().unwrap().grid_at(1);
        assert_eq!(grid.rows.len(), 27);
        assert!(grid.selected.contains(&0));
    });
}

#[gpui::test]
fn userview_edge_filtered_infinite_turn_forwards_the_cursor(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    reply(&wb, cx, json!({"session":"related","open":true}));
    let mut search = continuation(&wb, cx, infinite_rows([7], 50, None, None));
    type_in(cx, "ozma-input", "north");
    sent(&mut search);
    let mut data = infinite_rows(1..=50, 50, None, None);
    data["more"] = true.into();
    data["cursor"] = json!("north-page");
    let mut turn = continuation(&wb, cx, data);
    assert!(cx.debug_bounds("ozma-load-more").is_none());
    click(cx, "ozma-next");
    let op = sent(&mut turn);
    assert_eq!(op["cursor"], "north-page");
    assert_eq!(op["search"], "north");
    assert_eq!(op["offset"], 50);
    assert!(op.get("boundary").is_none());
}

fn restore_scrolled_detail(wb: &Entity<Workbench>, cx: &mut VisualTestContext, related: &Value, height: Option<u32>, nested: Option<&Value>) -> gpui::Pixels {
    use gpui::{ScrollDelta, ScrollEvent, point, px};
    let mut parent = project(7, "Parent", json!({"ref":{"name":"tasks"}}));
    parent["result"]["attributes"]["type"] = json!("table");
    if let Some(height) = height {
        parent["result"]["columnAttributes"][2]["control_height"] = json!(height);
    }
    parent["result"]["rows"][0]["entityIds"]["1"]["id"] = json!(101);
    parent["info"]["domains"]["1"]["caption"]["ref"]["entity"]["name"] = json!("contacts");
    parent["permissions"]["crm.contacts"] = parent["permissions"]["crm.deals"].clone();
    let other = project(9, "Other", json!({"ref":{"name":"tasks"}}));
    parent["result"]["rows"].as_array_mut().unwrap().push(other["result"]["rows"][0].clone());
    let mut child = open(wb, cx, parent.clone());
    click(cx, "ozma-open-0");
    assert_eq!(sent(&mut child)["target"]["name"], "tasks");
    let mut link = load(wb, cx, related.clone());
    if let Some(nested) = nested {
        assert_eq!(sent(&mut link)["target"]["name"], "events");
        link = load(wb, cx, nested.clone());
    }
    let initial = cx.debug_bounds("ozma-entry-0").unwrap();
    cx.simulate_event(ScrollEvent {
        position: initial.origin + point(px(15.), px(20.)),
        delta: ScrollDelta::Pixels(point(px(0.), px(-300.))),
        ..Default::default()
    });
    cx.run_until_parked();
    let top = cx.debug_bounds("ozma-entry-0").unwrap().top();
    assert!(top < initial.top() - px(100.), "the detail did not scroll from {initial:?} to {top:?}");
    wb.update_in(cx, |wb, window, cx| wb.ozma_link(json!({"ref":{"name":"account"},"target":"root"}), None, window, cx));
    sent(&mut link);
    let mut back = table_page(wb, cx, &[9], 10, false);
    leave(cx);
    assert!(back.try_recv().unwrap().is_none());
    assert_eq!(cx.debug_bounds("ozma-entry-0").unwrap().top(), top);
    wb.update_in(cx, |wb, window, cx| wb.ozma_link(json!({"ref":{"name":"account"},"target":"root"}), None, window, cx));
    sent(&mut back);
    let mut back = table_page(wb, cx, &[9], 10, false);
    cx.executor().advance_clock(std::time::Duration::from_secs(61));
    leave(cx);
    sent(&mut back);
    let mut child = load(wb, cx, parent);
    assert_eq!(sent(&mut child)["target"]["name"], "tasks");
    // The loading status moves the whole viewport, so compare the inset until it disappears.
    let viewport = wb.read_with(cx, |wb, _| wb.ozma.as_ref().unwrap().grid.detail_scroll.bounds());
    let loading = cx.debug_bounds("ozma-entry-0").unwrap().top() - viewport.top();
    assert_eq!(loading, top - initial.top());
    top
}

#[gpui::test]
fn detail_scroll_survives_the_frame_before_a_related_form_loads_on_back(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let related = project(8, "Child", Value::Null);
    let top = restore_scrolled_detail(&wb, cx, &related, Some(1000), None);
    let _idle = load(&wb, cx, related);
    assert_eq!(cx.debug_bounds("ozma-entry-0").unwrap().top(), top);
}

fn tall_project() -> Value {
    let mut related = project(8, "Child", Value::Null);
    for i in 0..28 {
        related["info"]["columns"].as_array_mut().unwrap().push(json!({"name":format!("field_{i}"), "valueType":{"type":"string"}}));
        related["result"]["columnAttributes"].as_array_mut().unwrap().push(json!({"caption":format!("Field {i}")}));
        related["result"]["rows"][0]["values"].as_array_mut().unwrap().push(json!({"value":format!("Row {i}")}));
    }
    related
}

fn check_anonymous_child(cx: &mut gpui::TestAppContext, fixed: bool) {
    let (wb, cx) = fixture(cx);
    let mut computed = json!({
        "info":{"columns":[{"name":"panel","valueType":{"type":"json"}}]},
        "result":{"attributes":{"type":"form","block_sizes":[12]},"columnAttributes":[{"control":"user_view","caption":false}],
            "rows":[{"values":[{"value":{"ref":{"name":"events"}}}]}]}
    });
    let content = if fixed {
        computed["result"]["columnAttributes"][0]["control_height"] = json!(1000);
        project(10, "Events", Value::Null)
    } else {
        tall_project()
    };
    let top = restore_scrolled_detail(&wb, cx, &computed, None, Some(&content));
    let offset = |cx: &mut VisualTestContext| wb.read_with(cx, |wb, _| wb.ozma.as_ref().unwrap().grid.detail_scroll.offset());
    let initial = offset(cx);
    let mut nested = load(&wb, cx, computed);
    assert_eq!(sent(&mut nested)["target"]["name"], "events");
    let waiting = offset(cx);
    let _idle = load(&wb, cx, content);
    assert_eq!((waiting, cx.debug_bounds("ozma-entry-0").unwrap().top()), (initial, top));
}

#[gpui::test]
fn detail_scroll_waits_for_a_fixed_panel_inside_an_anonymous_form(cx: &mut gpui::TestAppContext) {
    check_anonymous_child(cx, true);
}

#[gpui::test]
fn detail_scroll_waits_for_a_growing_panel_inside_an_anonymous_form(cx: &mut gpui::TestAppContext) {
    check_anonymous_child(cx, false);
}

/// `Div` adds a vertical wheel to x when it scrolls along x alone, so the columns slid while the page moved.
#[gpui::test]
fn a_vertical_wheel_over_a_related_table_scrolls_the_page_and_never_the_columns(cx: &mut gpui::TestAppContext) {
    use gpui::{ScrollDelta, ScrollEvent, point, px};
    let (wb, cx) = fixture(cx);
    cx.simulate_resize(gpui::size(px(1000.), px(600.)));
    let mut parent = project(7, "Parent", json!({"ref":{"name":"tasks"}}));
    parent["result"]["columnAttributes"][2]["control_height"] = json!(1000);
    let mut child = open(&wb, cx, parent);
    assert_eq!(sent(&mut child)["target"]["name"], "tasks");
    let mut related = tall_project();
    related["result"]["attributes"] = json!({"type":"table"});
    let _idle = load(&wb, cx, related);
    let table = |cx: &mut VisualTestContext| {
        wb.read_with(cx, |wb, _| {
            let scroll = &wb.ozma.as_ref().unwrap().grid_at(1).scroll;
            (scroll.bounds(), scroll.offset().x, scroll.max_offset().x)
        })
    };
    let (start, x, max) = table(cx);
    assert!(x == px(0.) && max > px(200.), "{x:?} {max:?}");
    let position = start.origin + point(px(200.), px(60.));
    let wheel = |cx: &mut VisualTestContext, dx, dy| {
        cx.simulate_event(ScrollEvent { position, delta: ScrollDelta::Pixels(point(px(dx), px(dy))), ..Default::default() });
        cx.run_until_parked();
        table(cx)
    };
    let (bounds, x, _) = wheel(cx, 0., -40.);
    assert_eq!((bounds.top(), x), (start.top() - px(40.), px(0.)));
    // A finger that drifts sideways on the way is still a vertical scroll.
    let (bounds, x, _) = wheel(cx, -6., -40.);
    assert_eq!((bounds.top(), x), (start.top() - px(80.), px(0.)));
    let (bounds, x, _) = wheel(cx, -120., 0.);
    assert_eq!((bounds.top(), x), (start.top() - px(80.), px(-120.)));
}

#[gpui::test]
fn detail_scroll_for_auto_height_respects_a_new_scroll_and_a_new_record(cx: &mut gpui::TestAppContext) {
    use gpui::{ScrollDelta, ScrollEvent, point, px};
    let (wb, cx) = fixture(cx);
    let related = tall_project();
    let top = restore_scrolled_detail(&wb, cx, &related, None, None);
    let viewport = wb.read_with(cx, |wb, _| wb.ozma.as_ref().unwrap().grid.detail_scroll.bounds());
    let before = cx.debug_bounds("ozma-entry-0").unwrap().top();
    cx.simulate_event(ScrollEvent {
        position: viewport.center(),
        delta: ScrollDelta::Pixels(point(px(0.), px(90.))),
        ..Default::default()
    });
    cx.run_until_parked();
    let moved = cx.debug_bounds("ozma-entry-0").unwrap().top() - before;
    assert!(moved > px(60.));
    let mut next = load(&wb, cx, related);
    assert_eq!(cx.debug_bounds("ozma-entry-0").unwrap().top(), top + moved);
    close_record(cx);
    click(cx, "ozma-open-1");
    assert_eq!(sent(&mut next)["target"]["name"], "tasks");
    let fresh = cx.debug_bounds("ozma-entry-1").unwrap();
    assert!(fresh.size.height < viewport.size.height);
    // A shorter record has a shorter window, and starts at its top.
    let viewport = wb.read_with(cx, |wb, _| wb.ozma.as_ref().unwrap().grid.detail_scroll.bounds());
    assert_eq!(fresh.top(), viewport.top());
}

#[gpui::test]
fn userview_edge_back_closes_detail_when_the_writable_join_target_changed(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    reply(&wb, cx, json!({"session":"related","open":true,"schema":"crm"}));
    let linked = |id: i64| {
        let mut data = infinite_rows([7], 50, None, None);
        let view = &mut data["view"];
        view["result"]["rows"][0]["entityIds"]["1"]["id"] = json!(id);
        view["info"]["domains"]["1"]["caption"]["ref"]["entity"]["name"] = json!("contacts");
        let permission = view["permissions"]["crm.deals"].clone();
        view["permissions"]["crm.contacts"] = permission;
        data
    };
    let mut link = continuation(&wb, cx, linked(101));
    for id in [101, 202] {
        wb.update_in(cx, |wb, w, cx| {
            let view = wb.ozma.as_mut().unwrap();
            assert!(view.model_at(0).unwrap().rows[0][0].editable);
            view.set_detail(0, Some(0));
            wb.ozma_link(json!({"ref":{"name":"account"}}), None, w, cx);
        });
        sent(&mut link);
        let mut back = table_page(&wb, cx, &[9], 10, false);
        cx.executor().advance_clock(std::time::Duration::from_secs(61));
        leave(cx);
        sent(&mut back);
        link = continuation(&wb, cx, linked(id));
        wb.update(cx, |wb, _| assert_eq!(wb.ozma.as_ref().unwrap().detail, (id == 101).then_some(0)));
    }
}

pub(super) fn preview_theme(wb: &mut Workbench, theme: &str, cx: &mut gpui::Context<Workbench>) {
    if theme == "Default High Contrast" {
        let defaults = exthost::scan::scan_extension(&wb.app_root.join("extensions/theme-defaults"), true).unwrap();
        wb.color_themes.extend(crate::theme::color_themes(&[defaults]).unwrap());
    }
    wb.set_color_theme(theme, crate::workbench::themes::SettingTarget::Preview, cx);
    assert_eq!(wb.theme.settings_id, theme);
}

#[gpui::test]
fn form_section_colors_tint_headings_in_both_islands_themes_and_respect_high_contrast(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut page = project(7, "Title", Value::Null);
    page["result"]["attributes"]["sub_block_titles"] = json!([["Summary","Progress"]]);
    page["result"]["attributes"]["sub_block_colors"] = json!([["rgba(99,120,200,0.09)","rgba(245,156,25,0.09)"]]);
    page["result"]["columnAttributes"][0] = json!({"form_sub_block":0});
    page["result"]["columnAttributes"][1] = json!({"form_sub_block":1});
    let _pending = open(&wb, cx, page);
    for theme in ["Islands Dark", "Islands Light", "Default High Contrast"] {
        let (p, [blue, amber]) = wb.update(cx, |wb, cx| {
            preview_theme(wb, theme, cx);
            let view = wb.ozma.as_ref().unwrap();
            let sections = &view.form_layout(view.model.as_ref().unwrap(), 0)[0].sections;
            let p = wb.ozma_palette();
            let fills = [0, 1].map(|index| p.section_fill(&sections[index], view.design, wb.theme.kind.is_high_contrast()).unwrap());
            (p, fills)
        });
        cx.run_until_parked();
        let entry = cx.debug_bounds("ozma-entry-0").unwrap();
        let [first, second] = ["ozma-section-0-0-0", "ozma-section-0-0-1"].map(|id| cx.debug_bounds(id).unwrap());
        assert!(entry.contains(&first.center()) && entry.contains(&second.center()) && first.bottom() <= second.top());
        if theme == "Default High Contrast" {
            assert_eq!([blue, amber], [p.header; 2]);
        } else {
            assert!(blue.b > amber.b && blue.r < amber.r, "{theme}: {blue:?} {amber:?}");
        }
        for fill in [blue, amber] {
            assert!(crate::theme::contrast_ratio(p.text, fill) >= 4.5, "{theme}: {fill:?}");
        }
    }
}

#[gpui::test]
fn ozma_cell_colors_keep_statuses_and_reference_links_readable(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut page = project(7, "Title", Value::Null);
    page["result"]["attributes"]["type"] = "table".into();
    page["info"]["columns"][2] = json!({"name":"owner","valueType":{"type":"reference"}});
    page["result"]["columnAttributes"][2] = json!({"link":{"ref":{"name":"person"}}});
    page["result"]["rows"][0]["values"][2] = json!({"value":12,"pun":"Owner"});
    let mut model = Model::parse(&page).unwrap();
    wb.update(cx, |wb, cx| {
        for theme in ["Islands Dark", "Islands Light"] {
            preview_theme(wb, theme, cx);
            let p = wb.ozma_palette();
            for css in ["#EAF7EE", "#FDEBEC", "#DDEBD6", "#ffc107", "#3b82f6", "#22282c", "rgba(99,120,200,0.09)"] {
                for (col, fallback) in [(0, p.text), (2, p.link)] {
                    model.column_attrs[col]["cell_color"] = css.into();
                    let (bg, fg) = wb.ozma_cell_colors(&model, 0, col, &p);
                    let fill = bg.expect("status color");
                    let ink = fg.unwrap_or(fallback);
                    assert!(crate::theme::contrast_ratio(fill, ink) >= 4.5, "{theme}: {css} on column {col}, {ink:?} over {fill:?}");
                    assert_eq!(crate::theme::is_lighter(fill), wb.theme.kind.is_light());
                    assert_ne!(fill, p.surface);
                }
            }
        }
        preview_theme(wb, "Default High Contrast", cx);
        assert_eq!(wb.ozma_cell_colors(&model, 0, 2, &wb.ozma_palette()), (None, None));
    });
}

#[gpui::test]
fn native_special_board_centers_counts_without_changing_card_heights(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut page = board::tests::data();
    page["result"]["rows"][2]["values"][1]["attributes"] = json!({"visible":true});
    let _request = open(&wb, cx, page);
    let header = cx.debug_bounds("ozma-board-header-0").unwrap();
    let count = cx.debug_bounds("ozma-board-count-0").unwrap();
    assert!((header.center().y - count.center().y).abs() <= gpui::px(1.), "{header:?} {count:?}");
    assert_eq!(cx.debug_bounds("ozma-board-card-0").unwrap().size.height, gpui::px(48.));
    assert_eq!(cx.debug_bounds("ozma-board-card-2").unwrap().size.height, gpui::px(80.));
}

#[gpui::test]
fn native_special_embedded_history_wraps_long_comments_under_a_compact_read_only_status(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let window = cx.update(|window, _| window.window_handle());
    cx.simulate_window_resize(window, gpui::size(gpui::px(510.), gpui::px(720.)));
    let mut parent = project(7, "Parent", json!({"ref":{"name":"history"}}));
    parent["result"]["columnAttributes"][2]["control_height"] = 210.into();
    let mut request = open(&wb, cx, parent);
    assert_eq!(sent(&mut request)["scope"], 1);
    let _request = load(
        &wb,
        cx,
        json!({
            "info":{"columns":[{"name":"body","valueType":{"type":"string"}},{"name":"created","valueType":{"type":"datetime"}},{"name":"author"}]},
            "result":{"attributes":{"type":"timeline"},
                "columnAttributes":[{"timeline_message":true},{"timeline_datetime":true},{"timeline_username":true}],
                "rows":[{"values":[{"value":"Long message with more than one line. ".repeat(10)},{"value":"2026-01-02T10:00:00Z"},{"value":"User"}]}]}
        }),
    );
    let status = cx.debug_bounds("ozma-child-1-compose-readonly").unwrap();
    let message = cx.debug_bounds("ozma-event-cell-1-0-0").unwrap();
    assert!(status.size.height <= gpui::px(24.), "{status:?}");
    assert!(message.size.height > gpui::px(60.), "{message:?}");
    assert!(
        message.right() <= status.right() && message.left() - status.left() <= gpui::px(40.),
        "{status:?} {message:?}"
    );
}

#[gpui::test]
fn centered_menu_keeps_both_ends_reachable_and_centers_short_content(cx: &mut gpui::TestAppContext) {
    use gpui::{ScrollDelta, ScrollEvent, point, px};
    for count in [1, 11] {
        let (wb, cx) = fixture(cx);
        let groups: Vec<_> = (0..count).map(|i| json!({
            "name":format!("Group {i}"),
            "content":[{"name":"Open","ref":{"name":"open"}},{"name":"History","ref":{"name":"history"}}]
        })).collect();
        // The web design keeps the web page's centering.
        wb.update(cx, |wb, _| wb.profile_storage.lock().unwrap().set("islecode.ozma.userViewDesign", "ozmacrm".into()));
        let mut request = open(&wb, cx, json!({
            "info":{"columns":[{"name":"menu","valueType":{"type":"json"}}]},
            "result":{"attributes":{"type":"menu","menu_centered":true},"rows":[{"values":[{"value":groups}]}]}
        }));
        let viewport = cx.debug_bounds("ozma-menu").unwrap();
        let first = cx.debug_bounds("ozma-menu-entry-0").unwrap();
        assert!(first.top() >= viewport.top(), "first group starts above the scroll area: {first:?} {viewport:?}");
        if count == 1 {
            assert!(first.contains(&viewport.center()));
            continue;
        }
        let scroll = |cx: &mut VisualTestContext, dy| {
            cx.simulate_event(ScrollEvent { position: viewport.center(), delta: ScrollDelta::Pixels(point(px(0.), px(dy))), ..Default::default() });
            cx.run_until_parked();
        };
        scroll(cx, -5000.);
        assert!(viewport.contains(&cx.debug_bounds("ozma-menu-entry-32").unwrap().center()));
        scroll(cx, 5000.);
        assert_eq!(cx.debug_bounds("ozma-menu-entry-0"), Some(first));
        click(cx, "ozma-menu-entry-1");
        assert_eq!(sent(&mut request)["target"]["name"], "open");
    }
}

fn long_board() -> Value {
    let mut page = board::tests::data();
    page["result"]["attributes"]["board_column_width"] = json!(840);
    page["result"]["rows"] = Value::Array((0..20).map(|i| json!({
        "domainId":0,"entityIds":{"0":{"id":i+1}},"mainId":i+1,
        "values":[{"value":"new"},{"value":i},{"value":format!("Deal {i}")}]
    })).collect());
    page
}

fn scroll_board(cx: &mut VisualTestContext) -> gpui::Point<gpui::Pixels> {
    use gpui::{ScrollDelta, ScrollEvent, point, px};
    let lane = cx.debug_bounds("ozma-board-column-0").unwrap();
    let start = cx.debug_bounds("ozma-board-card-4").unwrap().origin;
    for (y, dx, dy) in [(100., 0., -105.), (14., -128., 0.)] {
        cx.simulate_event(ScrollEvent {
            position: lane.origin + point(px(80.), px(y)),
            delta: ScrollDelta::Pixels(point(px(dx), px(dy))),
            ..Default::default()
        });
        cx.run_until_parked();
    }
    let moved = cx.debug_bounds("ozma-board-card-4").unwrap().origin;
    assert!(moved.x < start.x - px(80.) && moved.y < start.y - px(80.), "{start:?} -> {moved:?}");
    moved
}

#[gpui::test]
fn board_scroll_stays_with_the_top_card_when_a_rank_patch_moves_another_ahead(cx: &mut gpui::TestAppContext) {
    check_rank_patch(cx, false);
}

#[gpui::test]
fn board_scroll_when_a_patch_renames_the_top_card_and_moves_another_ahead(cx: &mut gpui::TestAppContext) {
    check_rank_patch(cx, true);
}

fn check_rank_patch(cx: &mut gpui::TestAppContext, rename: bool) {
    use gpui::{ScrollDelta, ScrollEvent, point, px};
    let (wb, cx) = fixture(cx);
    cx.simulate_resize(gpui::size(px(1280.), px(700.)));
    let mut page = long_board();
    let _pending = open(&wb, cx, page.clone());
    let first = cx.debug_bounds("ozma-board-card-0").unwrap();
    for _ in 0..3 {
        cx.simulate_event(ScrollEvent {
            position: first.center(),
            delta: ScrollDelta::Pixels(point(px(0.), px(-100.))),
            ..Default::default()
        });
        cx.run_until_parked();
    }
    let top = cx.debug_bounds("ozma-board-card-5").unwrap();
    assert!(top.top() < first.top() && top.bottom() > first.top(), "{first:?} {top:?}");
    let mut last = page["result"]["rows"].as_array_mut().unwrap().pop().unwrap();
    last["values"][1]["value"] = json!(-1);
    let indices = if rename {
        let mut first = page["result"]["rows"][5].take();
        first["values"][2]["value"] = json!("Renamed");
        page["result"]["rows"] = json!([first, last]);
        vec![5, 19]
    } else {
        page["result"]["rows"] = json!([last]);
        vec![19]
    };
    wb.update(cx, |wb, cx| {
        let view = wb.ozma.as_mut().unwrap();
        view.load();
        let Phase::Loading(request) = std::mem::replace(&mut view.phase, Phase::Idle) else { panic!() };
        let delta = json!({"base":"a","length":20,"indices":indices,"moves":[]});
        let patch = super::super::realtime::Patch::parse(delta, "a", 20, 20, indices.len()).unwrap();
        view.accept_live(*request, Model::parse(&page).unwrap(), Some(patch), None, false, cx);
        assert_eq!(view.model_at(0).unwrap().value(19, 1), -1);
        if rename {
            assert_eq!(view.model_at(0).unwrap().value(5, 2), "Renamed");
        }
        cx.notify();
    });
    cx.run_until_parked();
    assert_eq!(cx.debug_bounds("ozma-board-card-5").unwrap().origin, top.origin);
}

#[gpui::test]
fn board_scroll_survives_another_native_tab_and_a_shorter_lane_starts_at_the_top(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut page = long_board();
    let mut pending = open(&wb, cx, page.clone());
    let first = cx.debug_bounds("ozma-board-card-0").unwrap().top();
    let position = scroll_board(cx);
    reply(&wb, cx, json!({"session":"other","open":true,"schema":"crm","title":"Other"}));
    let _other = reply(&wb, cx, json!({"session":"other","view":project(1, "Other", Value::Null)}));
    assert!(cx.debug_bounds("ozma-board-card-4").is_none());
    click(cx, "tab-name-0");
    assert_eq!(cx.debug_bounds("ozma-board-card-4").unwrap().origin, position);
    click(cx, "ozma-reload");
    sent(&mut pending);
    page["result"]["rows"].as_array_mut().unwrap().truncate(1);
    let _idle = load(&wb, cx, page);
    let only = cx.debug_bounds("ozma-board-card-0").unwrap();
    assert_eq!(only.top(), first);
    assert_eq!(only.left(), position.x);
}

#[gpui::test]
fn board_scroll_in_a_child_follows_the_lane_key_on_back(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let parent = project(7, "Parent", json!({"ref":{"name":"tasks"}}));
    let mut page = long_board();
    let mut child = open(&wb, cx, parent.clone());
    assert_eq!(sent(&mut child)["scope"], 1);
    let mut pending = load(&wb, cx, page.clone());
    click(cx, "ozma-child-1-expand");
    let position = scroll_board(cx);
    click(cx, "ozma-board-card-4");
    assert_eq!(sent(&mut pending)["target"]["name"], "deal_form");
    let mut back = load(&wb, cx, page.clone());
    let fresh = cx.debug_bounds("ozma-board-card-4").unwrap().origin;
    assert!(fresh.x > position.x && fresh.y > position.y);
    leave(cx);
    assert!(back.try_recv().unwrap().is_none());
    assert_eq!(cx.debug_bounds("ozma-board-card-4").unwrap().origin, position);
    click(cx, "ozma-board-card-4");
    assert_eq!(sent(&mut back)["target"]["name"], "deal_form");
    let mut back = load(&wb, cx, page.clone());
    cx.executor().advance_clock(std::time::Duration::from_secs(61));
    leave(cx);
    sent(&mut back);
    let mut restored = load(&wb, cx, parent);
    assert_eq!(sent(&mut restored)["scope"], 1);
    // Leave enough content after the moved lane to restore its full inset.
    page["result"]["attributes"]["board_column_width"] = json!(1120);
    page["result"]["attributes"]["board_columns"] = json!(["doing","new","done"]);
    page["result"]["rows"].as_array_mut().unwrap().remove(0);
    let _idle = load(&wb, cx, page);
    click(cx, "ozma-child-1-expand");
    assert_eq!(cx.debug_bounds("ozma-board-card-3").unwrap().origin, position);
}

#[gpui::test]
fn board_empty_cards_keep_their_links_and_editable_fields_without_blank_lines(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut page = model::records::tests::writable();
    page["result"]["attributes"] = json!({"type":"board","board_columns":["new"]});
    page["result"]["columnAttributes"][0] = json!({"row_link":{"ref":{"name":"deal"}}});
    page["result"]["columnAttributes"][1] = json!({"board_group":true,"visible":false});
    page["result"]["rows"] = Value::Array((1..=4).map(|id| json!({
        "mainId":id,"domainId":1,"entityIds":{"1":{"id":id}},
        "values":[
            {"value":if id == 1 { Some("Renewal") } else { None }, "attributes":{"soft_disabled":id == 4}},
            {"value":"new"},
            {"value":if id == 1 { "Owner" } else { " " }}
        ]
    })).collect());
    let mut request = open(&wb, cx, page);
    let drawn = cx.all_debug_bounds();
    let count = |prefix: &str| drawn.iter().filter(|(name, _)| name.starts_with(prefix)).count();
    assert_eq!(count("ozma-board-card-"), 4);
    assert_eq!(count("ozma-board-cell-"), 2);
    assert_eq!(count("ozma-board-edit-"), 3);
    assert!(cx.debug_bounds("ozma-board-edit-3").is_none());
    click(cx, "ozma-board-edit-1");
    assert!(request.try_recv().unwrap().is_none());
    type_in(cx, "ozma-value-1-0", "Selected");
    close_record(cx);
    assert!(cx.debug_bounds("ozma-board-cell-1-0").is_some());
    wb.update(cx, |wb, _| {
        let model = wb.ozma.as_ref().unwrap().model.as_ref().unwrap();
        assert_eq!(model.value(1, 0), "Selected");
        assert_eq!(model.operations()[0]["id"], 2);
    });
    click(cx, "ozma-discard");
    click(cx, "ozma-board-card-2");
    assert_eq!(sent(&mut request)["target"]["args"]["id"], 3);
}

#[gpui::test]
fn board_empty_cards_share_their_public_title_and_never_use_hidden_ids(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    cx.simulate_accessibility_activation();
    let mut page = board::tests::data();
    page["userStrings"] = json!({"crm":{"meeting":"Project Meeting"}});
    for (index, row) in page["result"]["rows"].as_array_mut().unwrap().iter_mut().enumerate() {
        let id = 581700 + index;
        row["mainId"] = id.into();
        row["entityIds"]["0"]["id"] = id.into();
        row["values"][2]["value"] = Value::Null;
    }
    page["result"]["rows"][0]["attributes"] = json!({"title":{"strings":{"en":"Proposal"}},"label":"Not needed"});
    page["result"]["rows"][1]["attributes"] = json!({"title":"  ","label":{"schema":"crm","message":"meeting"}});
    page["result"]["rows"][2]["attributes"] = json!({"title":{"visible":false,"name":"Ignored"}});
    let mut request = open(&wb, cx, page);
    let bounds = cx.all_debug_bounds();
    assert_eq!(bounds.iter().filter(|(name, _)| name.starts_with("ozma-board-fallback-")).count(), 3);
    assert!(!bounds.iter().any(|(name, _)| name.starts_with("ozma-board-cell-")));
    let tree = cx.update(|window, _| window.debug_a11y_tree_json()).unwrap();
    assert!(tree.contains("Proposal") && tree.contains("Project Meeting") && tree.contains("Record 3"));
    assert!(!tree.contains("581702") && !tree.contains("Ignored") && !tree.contains("Not needed"));
    let last = cx.debug_bounds("ozma-board-card-0").unwrap();
    assert!(last.size.height >= gpui::px(48.) && last.bottom() <= cx.debug_bounds("ozma-board-column-0").unwrap().bottom());
    drag_board_card(cx, "ozma-board-card-2", "ozma-board-column-2");
    wb.update(cx, |wb, cx| {
        assert_eq!(wb.ozma.as_ref().unwrap().model_at(0).unwrap().value(2, 0), "done");
        wb.discard_ozma(cx);
        wb.ozma.as_mut().unwrap().route.query.offset = 10;
        cx.notify();
    });
    cx.run_until_parked();
    let tree = cx.update(|window, _| window.debug_a11y_tree_json()).unwrap();
    assert!(tree.contains("Record 13") && !tree.contains("581702"));
    assert!(request.try_recv().unwrap().is_none());
}

#[gpui::test]
fn board_empty_card_details_close_before_the_expanded_board(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut board = open(&wb, cx, project(7, "Parent", json!({"ref":{"name":"tasks"}})));
    sent(&mut board);
    let mut page = project(13, "", Value::Null);
    page["result"]["attributes"] = json!({"type":"board","board_columns":["new"]});
    page["result"]["columnAttributes"][1]["board_group"] = true.into();
    let mut request = load(&wb, cx, page);
    click(cx, "ozma-child-1-expand");
    click(cx, "ozma-child-1-board-edit-0");
    assert!(cx.debug_bounds("ozma-child-1-close-detail").is_some());
    cx.simulate_keystrokes("escape");
    cx.run_until_parked();
    assert!(cx.debug_bounds("ozma-child-1-close-detail").is_none());
    assert!(cx.debug_bounds("ozma-child-1-collapse").is_some());
    assert!(request.try_recv().unwrap().is_none());
}

#[gpui::test]
fn board_guard_edit_card_keeps_the_displayed_rank_read_only(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut page = board::tests::data();
    page["result"]["columnAttributes"][0]["visible"] = true.into();
    page["result"]["columnAttributes"][1] = json!({"board_order":true,"visible":true,"read_only":true});
    let mut request = open(&wb, cx, page);
    click(cx, "ozma-board-edit-0");
    click(cx, "ozma-value-0-1");
    wb.update(cx, |wb, _| {
        let view = wb.ozma.as_mut().unwrap();
        assert!(view.text_edit.is_none());
        let model = view.model.as_mut().unwrap();
        assert!(model.rows[0][0].editable);
        assert!(!model.rows[0][1].editable);
        assert!(model.edit(0, 1, Some("42")).is_err());
        assert!(!model.dirty());
    });
    assert!(request.try_recv().unwrap().is_none());
}

fn board_record() -> Value {
    let mut page = project(7, "Title", Value::Null);
    page["result"]["attributes"] = json!({"type":"board","board_columns":["new"]});
    page["result"]["columnAttributes"][1]["board_group"] = true.into();
    page["permissions"]["crm.deals"]["columnFields"]["title"]["access"]["update"] = false.into();
    page
}

#[gpui::test]
fn board_guard_records_without_update_or_link_can_still_be_opened(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut request = open(&wb, cx, board_record());
    assert!(cx.debug_bounds("ozma-board-edit-0").is_none());
    assert!(cx.debug_bounds("ozma-delete-0").is_some());
    click(cx, "ozma-open-0");
    assert!(cx.debug_bounds("ozma-value-0-0").is_some());
    close_record(cx);
    assert!(cx.debug_bounds("ozma-board-card-0").is_some());
    assert!(request.try_recv().unwrap().is_none());
}

#[gpui::test]
fn board_guard_row_link_keeps_the_record_id_before_a_computed_column(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut page = board_record();
    page["result"]["rows"][0]["attributes"] = json!({"row_link":{"ref":{"name":"deal"}}});
    page["result"]["columnAttributes"][2] = json!({});
    page["result"]["rows"][0]["values"][2]["value"] = "Computed".into();
    let mut request = open(&wb, cx, page);
    click(cx, "ozma-board-card-0");
    assert_eq!(sent(&mut request)["target"]["args"]["id"], 7);
}

#[gpui::test]
fn board_guard_disabled_row_blocks_moves_deletion_and_actions_only_for_itself(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut page = board::tests::data();
    page["permissions"]["crm.deal"]["access"]["delete"] = true.into();
    for row in 0usize..2 {
        page["result"]["rows"][row]["attributes"] = json!({
            "soft_disabled":row == 0,
            "buttons":[{"caption":"Archive","action":{"schema":"crm","name":"archive"},"args":{"id":row + 1}}]
        });
    }
    let mut request = open(&wb, cx, page);
    assert!(cx.debug_bounds("ozma-action-Some(0)-0").is_none());
    assert!(cx.debug_bounds("ozma-delete-0").is_none());
    assert!(cx.debug_bounds("ozma-delete-1").is_some());
    drag_board_card(cx, "ozma-board-card-0", "ozma-board-column-2");
    wb.update(cx, |wb, _| {
        let model = wb.ozma.as_mut().unwrap().model.as_mut().unwrap();
        assert!(model.row_actions[0].is_empty());
        assert!(model.delete(0).is_err());
        assert_eq!(model.value(0, 0), "new");
        assert!(!model.dirty());
    });
    assert!(request.try_recv().unwrap().is_none());
    click(cx, "ozma-action-Some(1)-0");
    cx.simulate_keystrokes("enter");
    cx.run_until_parked();
    let action = sent(&mut request);
    assert_eq!(action["name"], "archive");
    assert_eq!(action["args"], json!({"id":2}));
}

#[gpui::test]
fn board_position_drop_before_a_disabled_card_updates_only_the_source(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut page = board::tests::data();
    page["result"]["rows"][0]["attributes"] = json!({"soft_disabled":true});
    let mut request = open(&wb, cx, page);
    drag_board_card(cx, "ozma-board-card-1", "ozma-board-card-0");
    click(cx, "ozma-save");
    assert_eq!(sent(&mut request)["operations"], json!([{
        "type":"update","entity":{"schema":"crm","name":"deal"},"id":2,"fields":{"stage":"new","rank":3}
    }]));
}

#[gpui::test]
fn board_position_add_uses_only_authorized_lane_defaults_for_read_only_fields(cx: &mut gpui::TestAppContext) {
    let mut page = board::tests::data();
    page["result"]["attributes"].as_object_mut().unwrap().remove("card_create_view");
    page["info"]["mainEntity"]["forInsert"] = true.into();
    page["permissions"]["crm.deal"]["isAbstract"] = false.into();
    page["permissions"]["crm.deal"]["access"]["insert"] = true.into();
    for (col, name) in ["stage", "rank"].into_iter().enumerate() {
        page["permissions"]["crm.deal"]["columnFields"][name]["access"]["insert"] = true.into();
        page["info"]["columns"][col]["mainField"]["field"]["access"]["insert"] = true.into();
        page["result"]["columnAttributes"][col]["read_only"] = true.into();
    }
    let title = json!({"fieldType":{"type":"string"},"access":{"insert":true}});
    page["permissions"]["crm.deal"]["columnFields"]["title"] = title.clone();
    page["info"]["columns"][2]["mainField"] = json!({"name":"title","field":title});
    page["result"]["columnAttributes"][2]["default_value"] = "Draft".into();
    for (insert_rank, valid_stage) in [(false, true), (true, false), (true, true)] {
        let (wb, cx) = fixture(cx);
        let mut data = page.clone();
        let fields = &mut data["permissions"]["crm.deal"]["columnFields"];
        fields["rank"]["access"]["insert"] = insert_rank.into();
        if !valid_stage {
            fields["stage"]["fieldType"]["values"] = json!(["doing","done"]);
        }
        let mut request = open(&wb, cx, data);
        click(cx, "ozma-card-add-0");
        assert!(request.try_recv().unwrap().is_none());
        if !insert_rank || !valid_stage {
            wb.update(cx, |wb, _| {
                let view = wb.ozma.as_ref().unwrap();
                assert!(view.detail.is_none() && !view.dirty());
                assert_eq!(view.model_at(0).unwrap().rows.len(), 3);
            });
            continue;
        }
        wb.update(cx, |wb, _| {
            let view = wb.ozma.as_mut().unwrap();
            assert_eq!(view.detail, Some(3));
            let model = view.model.as_mut().unwrap();
            assert!(!model.rows[3][0].editable && !model.rows[3][1].editable);
            assert!(model.patch(vec![(3, 1, json!(42))]).is_err());
            assert!(model.insert(&Value::Null, vec![(0, json!("done"))]).is_err());
        });
        click(cx, "ozma-save");
        assert_eq!(sent(&mut request)["operations"], json!([{
            "type":"insert","entity":{"schema":"crm","name":"deal"},"fields":{"stage":"new","rank":5,"title":"Draft"}
        }]));
    }
}

#[gpui::test]
fn cell_links_use_the_value_and_preserve_explicit_query_arguments(cx: &mut gpui::TestAppContext) {
    for (layout, value, link, args) in [
        ("table", json!(42), json!({"ref":{"name":"card"},"args":{"tab":"notes"}}), json!({"id":42,"tab":"notes"})),
        ("form", json!("Open"), json!({"ref":{"name":"card"}}), json!({})),
        ("table", json!("   "), json!({"ref":{"name":"card"}}), json!({"id":0})),
        ("table", json!(" 0x2a "), json!({"ref":{"name":"card"}}), json!({"id":42})),
        ("table", json!(42), json!({"ref":{"name":"card"},"args":{"id":81}}), json!({"id":81})),
        ("form", json!(42), json!({"ref":{"name":"card"},"new":true}), json!({})),
    ] {
        let (wb, cx) = fixture(cx);
        let mut page = project(7, "Parent", Value::Null);
        page["result"]["attributes"]["type"] = layout.into();
        page["info"]["columns"][0] = json!({"name":"target","valueType":{"type":if value.is_number() { "int" } else { "string" }}});
        page["result"]["rows"][0]["values"][0] = json!({"value":value,"attributes":{"link":link}});
        let mut request = open(&wb, cx, page);
        click(cx, "ozma-value-0-0");
        let target = &sent(&mut request)["target"];
        assert_eq!(target["name"], "card");
        assert_eq!(target["args"], args);
        assert_eq!(target["new"], link["new"]);
    }
}

#[gpui::test]
fn cell_links_run_actions_with_the_current_value_after_saving(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut page = project(7, "42", Value::Null);
    page["result"]["columnAttributes"][0]["link"] = json!({"action":{"schema":"crm","name":"review"},"args":{"mode":"preview"}});
    page["result"]["rows"][0]["attributes"] = json!({"buttons":[{"action":{"schema":"crm","name":"archive"}}]});
    let mut request = open(&wb, cx, page);
    wb.update(cx, |wb, _| {
        let model = wb.ozma.as_ref().unwrap().model_at(0).unwrap();
        assert_eq!(model.row_actions[0].len(), 1);
        assert_eq!(model.row_button(0, 0).unwrap().raw["action"]["name"], "archive");
    });
    type_in(cx, "ozma-value-0-0", " 53 ");
    click(cx, "ozma-link-0-0");
    cx.simulate_keystrokes("enter");
    cx.run_until_parked();
    assert_eq!(sent(&mut request)["operations"][0]["id"], 7);
    let Outcome::Ready(Ok(action)) = reply(&wb, cx, json!({"session":"related","results":[{"type":"update","id":7}]})) else {
        panic!("missing action after save")
    };
    assert_eq!(action["name"], "review");
    assert_eq!(action["args"], json!({"id":53,"mode":"preview"}));
}

#[gpui::test]
fn cell_links_hide_the_open_button_for_empty_table_text(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut page = project(7, "", Value::Null);
    page["result"]["attributes"]["type"] = "table".into();
    page["result"]["columnAttributes"][0]["link"] = json!({"ref":{"name":"card"}});
    let _pending = open(&wb, cx, page);
    assert!(cx.debug_bounds("ozma-value-0-0").is_some());
    assert!(cx.debug_bounds("ozma-link-0-0").is_none());
}

#[gpui::test]
fn cell_links_run_actions_from_editable_rich_previews(cx: &mut gpui::TestAppContext) {
    for (kind, value) in [("markdown", "42"), ("codeeditor", "0o52"), ("wysiwyg", "0B101010")] {
        let (wb, cx) = fixture(cx);
        let mut page = project(7, value, Value::Null);
        page["result"]["columnAttributes"][0] = json!({"text_type":kind,"link":{"action":{"schema":"crm","name":"review"}}});
        let mut request = open(&wb, cx, page);
        click(cx, "ozma-link-0-0");
        cx.simulate_keystrokes("enter");
        cx.run_until_parked();
        let action = sent(&mut request);
        assert_eq!(action["name"], "review");
        assert_eq!(action["args"], json!({"id":42}));
    }
}

#[gpui::test]
fn form_loads_every_visible_panel_once_and_bounds_recursive_queries(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let panels = |id, name| {
        let mut page = project(id, "Overview", Value::Null);
        for i in 0..12 {
            page["info"]["columns"].as_array_mut().unwrap().push(json!({"name":format!("panel_{i}")}));
            page["result"]["columnAttributes"].as_array_mut().unwrap().push(json!({"control":"user_view"}));
            page["result"]["rows"][0]["values"]
                .as_array_mut()
                .unwrap()
                .push(json!({"value":{"ref":{"name":name},"args":{"id":i}},"attributes":{"visible":i != 4}}));
        }
        page
    };
    let mut request = open(&wb, cx, panels(7, "direct"));
    for index in (0..12).filter(|&i| i != 4) {
        assert_eq!(sent(&mut request)["target"], json!({"name":"direct","schema":"crm","args":{"id":index}}));
        let child = if index == 0 { panels(20, "descendant") } else { project(20 + index, "Child", Value::Null) };
        request = load(&wb, cx, child);
    }
    for i in 0..6 {
        assert_eq!(sent(&mut request)["target"]["name"], "descendant");
        request = load(&wb, cx, project(40 + i, "Descendant", Value::Null));
    }
    assert!(request.try_recv().unwrap().is_none());
    wb.update(cx, |wb, cx| {
        wb.ozma_patch(1, vec![(0, 0, json!("Draft"))], cx);
        let view = wb.ozma.as_mut().unwrap();
        view.load_visible(0);
        assert_eq!(view.model_at(1).unwrap().value(0, 0), "Draft");
        assert_eq!(view.models().count(), 18);
    });
    assert!(request.try_recv().unwrap().is_none());
}

#[gpui::test]
fn form_list_only_loads_panels_in_visible_expanded_records(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut page = project(1, "First", json!({"name":"child"}));
    page["result"]["attributes"]["sub_block_titles"] = json!({"0":{"0":"Details"}});
    page["result"]["attributes"]["form_sub_block_collapsible"] = json!({"0":{"0":true}});
    page["result"]["columnAttributes"][2]["form_sub_block"] = 0.into();
    let rows: Vec<_> = (0..30)
        .map(|i| json!({"mainId":i+1,"values":[{"value":"Record"},{"value":"new"},
            {"value":{"name":"child","args":{"id":i+1}},"attributes":{"visible":i == 1 || i == 29}}
        ]}))
        .collect();
    page["result"]["rows"] = Value::Array(rows);
    let mut second = open(&wb, cx, page);
    assert!(cx.debug_bounds("ozma-entry-1").is_some());
    assert_eq!(sent(&mut second)["target"]["args"], json!({"id":2}));
    let mut last = load(&wb, cx, project(42, "Second child", Value::Null));
    assert!(last.try_recv().unwrap().is_none());
    wb.update(cx, |wb, cx| {
        let grid = &mut wb.ozma.as_mut().unwrap().grid;
        grid.collapsed.insert((29, 0, 1));
        grid.forms.scroll_to_end();
        cx.notify();
    });
    cx.run_until_parked();
    assert!(cx.debug_bounds("ozma-entry-29").is_some());
    assert!(last.try_recv().unwrap().is_none());
    wb.update(cx, |wb, cx| {
        let view = wb.ozma.as_mut().unwrap();
        view.grid.collapsed.remove(&(29, 0, 1));
        view.grid.forms.remeasure_items(29..30);
        view.load_visible(0);
        cx.notify();
    });
    cx.run_until_parked();
    assert_eq!(sent(&mut last)["target"]["args"], json!({"id":30}));
    let mut next = load(&wb, cx, project(43, "Last child", Value::Null));
    wb.update(cx, |wb, cx| {
        wb.ozma.as_ref().unwrap().grid.forms.scroll_to(Default::default());
        cx.notify();
    });
    cx.run_until_parked();
    assert!(cx.debug_bounds("ozma-entry-1").is_some());
    assert!(next.try_recv().unwrap().is_none());
}

#[gpui::test]
fn form_computed_panel_keeps_only_its_own_arguments_when_loaded_and_opened(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut request = open(&wb, cx, project(7, "Parent", json!({"ref":{"name":"tasks"},"args":{"state":"due"}})));
    let target = json!({"schema":"crm","name":"tasks","args":{"state":"due"}});
    assert_eq!(sent(&mut request)["target"], target);
    let mut next = load(&wb, cx, project(19, "Child", Value::Null));
    click(cx, "ozma-related-0-2-open");
    assert_eq!(sent(&mut next)["target"], target);
}

#[gpui::test]
fn form_selection_views_inherit_the_joined_field_id_unless_explicit(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut page = reference_draft();
    page["result"]["attributes"]["type"] = "form".into();
    page["permissions"]["crm.deals"]["columnFields"]["owner"]["access"]["update"] = true.into();
    page["info"]["domains"]["1"]["manager"] = json!({
        "idColumn":2, "ref":{"entity":{"schema":"crm","name":"deals"},"name":"owner"},
        "field":page["permissions"]["crm.deals"]["columnFields"]["owner"]
    });
    page["result"]["rows"] = json!([{"domainId":1,"mainId":7,"entityIds":{"1":{"id":7},"2":{"id":42}},"values":[{"value":"Deal"},{"value":"new"},{}]}]);
    page["result"]["columnAttributes"][2] = json!({
        "select_view":{"ref":{"name":"all_people"}},
        "extra_select_views":[{"name":"Staff","ref":{"name":"staff"},"args":{"active":true}},{"name":"Owner","ref":{"name":"owner"},"args":{"id":81}}]
    });
    let mut request = open(&wb, cx, page);
    click(cx, "ozma-select-0-2");
    assert_eq!(sent(&mut request)["target"]["args"], json!({"id":42}));
    let mut staff = load(&wb, cx, reference_draft());
    click(cx, "ozma-select-tab-1");
    assert_eq!(sent(&mut staff)["target"]["args"], json!({"id":42,"active":true}));
    let mut owner = load(&wb, cx, reference_draft());
    click(cx, "ozma-select-tab-2");
    assert_eq!(sent(&mut owner)["target"]["args"], json!({"id":81}));
}

#[gpui::test]
fn form_panel_prefers_the_field_then_child_title_or_source_even_after_a_load_error(cx: &mut gpui::TestAppContext) {
    for (caption, child_title, title) in [
        (json!(false), json!("Task List"), "Task List"),
        (json!("Due Tasks"), json!("Task List"), "Due Tasks"),
        (json!(false), Value::Null, "tasks"),
        (Value::Null, json!("Task List"), "Project Tasks"),
    ] {
        let (wb, cx) = fixture(cx);
        cx.simulate_accessibility_activation();
        let link = json!({"ref":{"name":"tasks"},"caption":{"schema":"crm","message":"tasks_label"}});
        let mut page = project(7, "Parent", link.clone());
        page["userStrings"] = json!({"crm":{"tasks_label":"Linked Tasks"}});
        page["result"]["rows"][0]["values"][2]["attributes"] = json!({"caption":"Cell Caption"});
        if caption.is_null() {
            page["result"]["columnAttributes"][2] = json!({"control":"user_view"});
            page["result"]["attributes"]["caption"] = "Project Tasks".into();
        } else {
            page["result"]["columnAttributes"][2]["caption"] = caption;
        }
        let mut request = open(&wb, cx, page);
        sent(&mut request);
        if child_title.is_null() {
            let Outcome::Pending(mut retry) = reply(&wb, cx, json!({"session":"related","error":"Unavailable"})) else { panic!() };
            let tree = cx.update(|window, _| window.debug_a11y_tree_json()).unwrap();
            assert!(tree.contains("tasks") && !tree.contains("Linked Tasks"));
            click(cx, "ozma-related-0-2-load");
            sent(&mut retry);
        }
        let mut child = project(11, "Child", Value::Null);
        child["result"]["attributes"]["title"] = child_title;
        let _pending = load(&wb, cx, child);
        let tree = cx.update(|window, _| window.debug_a11y_tree_json()).unwrap();
        assert!(tree.contains(title));
        assert!(!tree.contains("Cell Caption"));
        assert!(!tree.contains("Linked Tasks"));
        assert!(!tree.contains("tasks_label"));
        assert!(cx.debug_bounds("ozma-related-0-2-open").is_some());
        wb.update(cx, |wb, _| assert_eq!(wb.ozma.as_ref().unwrap().model_at(0).unwrap().value(0, 2), &link));
    }
}

#[gpui::test]
fn form_panel_preview_links_work_for_read_only_but_not_soft_disabled_children(cx: &mut gpui::TestAppContext) {
    for disabled in [true, false] {
        let (wb, cx) = fixture(cx);
        wb.read_with(cx, |wb, _| wb.application_storage.lock().unwrap().set(crate::trusted_domains::STORAGE_KEY, json!(["https://example.com"]).to_string()));
        let mut page = project(7, "Parent", json!({"name":"tasks"}));
        page["result"]["columnAttributes"][2] = json!({"control":"user_view","read_only":true,"soft_disabled":disabled});
        let mut request = open(&wb, cx, page);
        sent(&mut request);
        let mut child = project(11, "[Open Tasks](https://example.com/tasks)", Value::Null);
        child["result"]["columnAttributes"][0]["text_type"] = "wysiwyg".into();
        let _pending = load(&wb, cx, child);
        assert!(cx.debug_bounds("ozma-child-1-note-0-0-bold").is_none());
        let bounds = cx.debug_bounds("ozma-child-1-value-0-0").unwrap();
        cx.simulate_click(gpui::point(bounds.left() + gpui::px(20.), bounds.center().y), gpui::Modifiers::none());
        cx.run_until_parked();
        assert_eq!(cx.opened_url().as_deref(), (!disabled).then_some("https://example.com/tasks"));
    }
}

#[gpui::test]
fn form_panel_with_null_value_names_the_column_and_explains_when_data_loads(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    cx.simulate_accessibility_activation();
    let mut page = project(7, "Parent", Value::Null);
    page["info"]["columns"][2]["name"] = "Related Tasks".into();
    page["result"]["columnAttributes"][2] = json!({"control":"user_view"});
    let mut request = open(&wb, cx, page);
    assert!(request.try_recv().unwrap().is_none());
    let tree = cx.update(|window, _| window.debug_a11y_tree_json()).unwrap();
    assert!(tree.contains("Related Tasks") && tree.contains("Data will load after save"));
    assert!(cx.debug_bounds("ozma-related-0-2-open").is_none());
}

#[gpui::test]
fn form_panel_soft_disabled_allows_retry_and_viewing_but_no_edits_or_actions(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut page = project(7, "Parent", json!({"name":"tasks"}));
    page["result"]["columnAttributes"][2]["soft_disabled"] = true.into();
    let mut first = open(&wb, cx, page);
    let target = sent(&mut first)["target"].clone();
    assert_eq!(target["name"], "tasks");
    let Outcome::Pending(mut retry) = reply(&wb, cx, json!({"session":"related","error":"Unavailable"})) else { panic!() };
    click(cx, "ozma-related-0-2-load");
    assert_eq!(sent(&mut retry)["target"], target);
    let mut child = project(10, "Task", json!({"name":"notes"}));
    let buttons = json!([{"action":{"schema":"crm","name":"finish"},"caption":"Finish"}]);
    child["result"]["attributes"]["buttons"] = buttons.clone();
    let mut descendant = load(&wb, cx, child);
    assert_eq!(sent(&mut descendant)["target"]["name"], "notes");
    let mut table = project(21, "Note", buttons.clone());
    table["result"]["attributes"]["type"] = "table".into();
    table["result"]["columnAttributes"][2] = json!({"control":"buttons"});
    table["result"]["rows"][0]["attributes"] = json!({"buttons":buttons});
    let mut next = load(&wb, cx, table);
    assert!(cx.debug_bounds("ozma-child-1-value-0-0").is_some());
    for selector in [
        "ozma-related-0-2-open", "ozma-related-0-2-actions-0", "ozma-child-1-new",
        "ozma-child-1-related-0-2-open", "ozma-child-2-value-0-2-0", "ozma-action-Some(0)-0",
    ] {
        assert!(cx.debug_bounds(selector).is_none(), "{selector}");
    }
    wb.update_in(cx, |wb, window, cx| {
        for scope in [1, 2] {
            assert!(!wb.ozma.as_ref().unwrap().can_edit_at(scope));
            wb.ozma_patch(scope, vec![(0, 0, json!("Blocked"))], cx);
            wb.ozma_link_at(scope, json!({"name":"blocked"}), None, window, cx);
        }
        assert!(!wb.ozma.as_ref().unwrap().dirty());
    });
    assert!(next.try_recv().unwrap().is_none());
}

#[test]
fn table_ignores_form_mode_overrides_that_would_enable_updates() {
    let mut page = project(7, "Parent", Value::Null);
    page["info"]["arguments"] = json!([{"name":"mode","argType":{"type":"string"},"defaultValue":"review"}]);
    page["result"]["attributes"] = json!({"type":"table","soft_disabled":true,"form_mode_argument":"mode","form_mode_overrides":{"review":{"soft_disabled":false}}});
    page["result"]["columnAttributes"][0]["form_mode_overrides"] = json!({"review":{"caption":"Review"}});
    let mut model = Model::parse(&page).unwrap();
    assert!(model.edit(0, 0, Some("Blocked")).is_err());
    assert_ne!(model.columns[0], "Review");
}

#[test]
fn table_cell_cannot_override_soft_disabled_on_its_row_or_view() {
    let mut page = project(7, "Parent", Value::Null);
    page["result"]["attributes"]["type"] = "table".into();
    page["result"]["rows"][0]["values"][0]["attributes"] = json!({"soft_disabled":false});
    for (view, row) in [(false, true), (true, false)] {
        page["result"]["attributes"]["soft_disabled"] = view.into();
        page["result"]["rows"][0]["attributes"] = json!({"soft_disabled":row});
        let mut model = Model::parse(&page).unwrap();
        assert!(model.edit(0, 0, Some("Blocked")).is_err());
        assert!(!model.dirty());
    }
}

#[test]
fn form_cell_can_override_soft_disabled_but_not_permissions_or_read_only() {
    let mut page = project(7, "Parent", Value::Null);
    page["result"]["attributes"]["soft_disabled"] = true.into();
    page["result"]["rows"][0]["attributes"] = json!({"soft_disabled":true});
    assert!(Model::parse(&page).unwrap().edit(0, 0, Some("Blocked")).is_err());
    page["result"]["rows"][0]["values"][0]["attributes"] = json!({"soft_disabled":false});
    let mut model = Model::parse(&page).unwrap();
    model.edit(0, 0, Some("Allowed")).unwrap();
    assert_eq!(model.operations()[0]["fields"], json!({"title":"Allowed"}));
    assert!(!model.can_insert() && !model.can_delete(0));
    page["result"]["attributes"]["read_only"] = true.into();
    assert!(Model::parse(&page).unwrap().edit(0, 0, Some("Blocked")).is_err());
    page["result"]["attributes"]["read_only"] = false.into();
    page["permissions"]["crm.deals"]["columnFields"]["title"]["access"]["update"] = false.into();
    assert!(Model::parse(&page).unwrap().edit(0, 0, Some("Blocked")).is_err());
}

#[gpui::test]
fn form_default_argument_controls_permissions_layout_and_panel_visibility(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut page = project(7, "Parent", json!({"ref":{"name":"tasks"}}));
    page["info"]["arguments"] = json!([{"name":"mode","argType":{"type":"enum","values":["review","edit"]},"defaultValue":"review"}]);
    page["result"]["attributes"]["form_mode_argument"] = "mode".into();
    page["result"]["attributes"]["form_mode_overrides"] = json!({"review":{"read_only":true,"block_sizes":[8,4]}});
    page["result"]["columnAttributes"][0]["form_mode_overrides"] = json!({"review":{"control":"static_text","form_block":1}});
    page["result"]["columnAttributes"][2]["form_mode_scope"] = "edit".into();
    let editing = Model::parse_with_args(&page, &json!({"mode":"edit"})).unwrap();
    assert!(editing.rows[0][0].editable);
    let mut request = open(&wb, cx, page);
    assert!(request.try_recv().unwrap().is_none());
    wb.update(cx, |wb, _| {
        let view = wb.ozma.as_ref().unwrap();
        let model = view.model_at(0).unwrap();
        assert!(!model.rows[0][0].editable && !model.can_insert() && !model.can_delete(0));
        assert_eq!(model.control(0, 0), "static_text");
        let blocks = view.form_layout(model, 0);
        assert_eq!(blocks.len(), 1);
        assert_eq!(blocks[0].span, 4);
    });
}

#[gpui::test]
fn child_table_edits_share_save_failure_and_discard_with_parent(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut request = open(&wb, cx, project(7, "Parent", json!({"ref":{"name":"tasks"},"args":{"id":7}})));
    assert_eq!(sent(&mut request)["target"], json!({"schema":"crm","name":"tasks","args":{"id":7}}));
    let mut child = project(11, "Child", Value::Null);
    child["result"]["attributes"]["type"] = "table".into();
    let mut save = load(&wb, cx, child);
    type_in(cx, "ozma-child-1-value-0-0", "Revised child");
    wb.update(cx, |wb, _| {
        let v = wb.ozma.as_ref().unwrap();
        assert_eq!(v.model_at(1).unwrap().value(0, 0), "Revised child");
        assert_eq!(v.model_at(0).unwrap().value(0, 0), "Parent");
        assert!(v.dirty());
    });
    type_in(cx, "ozma-value-0-0", "Revised parent");
    click(cx, "ozma-save");
    let ops = sent(&mut save);
    assert_eq!(
        ops["operations"],
        json!([
            {"type":"update","entity":{"schema":"crm","name":"deals"},"id":7,"fields":{"title":"Revised parent"}},
            {"type":"update","entity":{"schema":"crm","name":"deals"},"id":11,"fields":{"title":"Revised child"}}
        ])
    );
    let Outcome::Pending(mut retry) = reply(&wb, cx, json!({"session":"related","error":"denied"})) else {
        panic!()
    };
    wb.update(cx, |wb, cx| {
        let v = wb.ozma.as_ref().unwrap();
        assert!(v.models().all(Model::dirty));
        assert_eq!(v.model_at(1).unwrap().value(0, 0), "Revised child");
        wb.discard_ozma(cx);
        let v = wb.ozma.as_ref().unwrap();
        assert!(!v.dirty());
        assert_eq!(v.model_at(0).unwrap().value(0, 0), "Parent");
        assert_eq!(v.model_at(1).unwrap().value(0, 0), "Child");
    });
    assert!(retry.try_recv().unwrap().is_none());
}

#[gpui::test]
fn aliases_across_forms_share_a_single_update_and_parent_action(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut page = project(7, "Parent", json!({"ref":{"name":"card"},"args":{"id":7}}));
    page["result"]["attributes"]["buttons"] = json!([{"action":{"schema":"crm","name":"finish"}}]);
    let mut request = open(&wb, cx, page);
    assert_eq!(sent(&mut request)["target"]["args"]["id"], 7);
    let mut save = load(&wb, cx, project(7, "Parent", Value::Null));
    type_in(cx, "ozma-child-1-value-0-0", "Latest");
    wb.update(cx, |wb, _| {
        let v = wb.ozma.as_mut().unwrap();
        assert_eq!(v.model_at(0).unwrap().value(0, 0), "Latest");
        v.submit(Some(AfterSave::Action(v.model_at(0).unwrap().first_action())));
    });
    assert_eq!(
        sent(&mut save)["operations"],
        json!([{"type":"update","entity":{"schema":"crm","name":"deals"},"id":7,"fields":{"title":"Latest"}}])
    );
    let Outcome::Ready(Ok(op)) = reply(&wb, cx, json!({"session":"related","results":[{"type":"update","id":7}]})) else {
        panic!()
    };
    assert_eq!(op["type"], "action");
    assert_eq!(op["name"], "finish");
    wb.update(cx, |wb, _| assert!(!wb.ozma.as_ref().unwrap().dirty()));
}

#[gpui::test]
fn creation_starts_clean_and_siblings_keep_independent_defaults(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut page = project(7, "Parent", json!({"ref":{"name":"task"},"new":true,"defaultValues":{"stage":"done"}}));
    page["info"]["columns"].as_array_mut().unwrap().push(json!({"name":"second"}));
    page["result"]["columnAttributes"].as_array_mut().unwrap().push(json!({"control":"user_view"}));
    page["result"]["rows"][0]["values"]
        .as_array_mut()
        .unwrap()
        .push(json!({"value":{"ref":{"name":"task"},"new":true,"default_values":{"title":"Second"}}}));
    let mut request = open(&wb, cx, page);
    let creation = json!({"schema":"crm","name":"task","args":{},"new":true});
    assert_eq!(sent(&mut request)["target"], creation);
    let child = model::records::tests::writable();
    let mut sibling = load(&wb, cx, child.clone());
    assert_eq!(sent(&mut sibling)["target"], creation);
    let mut save = load(&wb, cx, child);
    wb.update(cx, |wb, cx| {
        let v = wb.ozma.as_ref().unwrap();
        assert!(!v.dirty());
        assert_eq!(v.model_at(1).unwrap().value(0, 1), "done");
        assert_eq!(v.model_at(2).unwrap().value(0, 0), "Second");
        wb.ozma_insert_at(1, vec![], cx);
        wb.ozma_submit(None, cx);
        assert!(wb.ozma.as_ref().unwrap().status.contains("required"));
    });
    assert!(save.try_recv().unwrap().is_none());
    type_in(cx, "ozma-child-1-value-0-0", "First");
    wb.update(cx, |wb, cx| wb.ozma_insert_at(2, vec![], cx));
    click(cx, "ozma-save");
    assert_eq!(
        sent(&mut save)["operations"],
        json!([
            {"type":"insert","entity":{"schema":"crm","name":"deals"},"fields":{"title":"First","stage":"done"}},
            {"type":"insert","entity":{"schema":"crm","name":"deals"},"fields":{"title":"Second","stage":"new"}}
        ])
    );
}

#[gpui::test]
fn descendant_query_uses_origin_schema_and_explicit_id_then_stops_at_limit(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut page = project(7, "Parent", json!({"ref":{"schema":"support","name":"card"}}));
    page["info"]["domains"]["1"]["computed"] = json!({"idColumn":2,"ref":{"entity":{"schema":"crm","name":"related"}}});
    page["result"]["rows"][0]["entityIds"]["2"] = json!({"id":49});
    let mut request = open(&wb, cx, page);
    assert_eq!(sent(&mut request)["target"]["args"]["id"], 49);
    for id in [50, 51] {
        let mut next = load(&wb, cx, project(7, "Child", json!({"ref":{"name":"card"},"args":{"id":id}})));
        assert_eq!(sent(&mut next)["target"], json!({"schema":"support","name":"card","args":{"id":id}}));
    }
    let mut end = load(&wb, cx, project(52, "Last", json!({"ref":{"name":"card"}})));
    assert!(end.try_recv().unwrap().is_none());
    wb.update(cx, |wb, _| assert_eq!(wb.ozma.as_ref().unwrap().models().count(), 4));
}

#[gpui::test]
fn child_delete_undo_and_paging_keep_parent_dirty(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut request = open(&wb, cx, project(9, "Parent", json!({"name":"child"})));
    sent(&mut request);
    let page = project(42, "Child", Value::Null);
    let Outcome::Pending(mut paging) = reply(&wb, cx, json!({"session":"related","view":page,"more":true})) else {
        panic!()
    };
    type_in(cx, "ozma-value-0-0", "Pending");
    click(cx, "ozma-child-1-delete-0");
    cx.simulate_keystrokes("enter");
    cx.run_until_parked();
    assert!(cx.debug_bounds("ozma-child-1-next").is_none());
    click(cx, "ozma-child-1-restore-0");
    click(cx, "ozma-child-1-next");
    let op = sent(&mut paging);
    assert_eq!(op["offset"], op["limit"]);
    let mut save = load(&wb, cx, project(43, "Another child", Value::Null));
    click(cx, "ozma-save");
    let ops = sent(&mut save);
    assert_eq!(
        ops["operations"],
        json!([{"type":"update","entity":{"schema":"crm","name":"deals"},"id":9,"fields":{"title":"Pending"}}])
    );
}

#[test]
fn embedded_values_require_a_writable_binding_and_preserve_named_markup() {
    let mut page = project(72, "First", Value::Null);
    page["result"]["columnAttributes"][0] = json!({"control":"iframe","iframe_markup_name":"field"});
    page["result"]["columnAttributes"][2] = json!({"control":"iframe","iframe_srcdoc":"<p>Read only</p>"});
    let mut model = Model::parse(&page).unwrap();
    let doc = "<script>Ozma.updateValue('Updated')</script>";
    let markup = markup::Markup::pending(&mut model).pop().unwrap();
    markup.apply(&mut model, &json!({"view":{"result":{"rows":[{"values":[{"value":doc}]}]}}}));
    assert_eq!(markup::document(&model, 0, 2), Some("<p>Read only</p>"));
    assert!(model.patch_embedded(0, 2, json!("Forbidden")).is_err());
    assert!(model.patch_embedded(0, 0, Value::Null).is_err());
    assert!(model.patch_embedded(0, 0, json!({"bad":"data"})).is_err());
    assert!(!model.dirty());
    assert!(model.patch_embedded(0, 0, json!("Updated")).unwrap());
    assert!(!model.patch_embedded(0, 0, json!("Updated")).unwrap());
    assert_eq!(markup::document(&model, 0, 0), Some(doc));
    assert_eq!(model.operations()[0]["fields"], json!({"title":"Updated"}));
    page["permissions"]["crm.deals"]["columnFields"]["title"]["access"]["update"] = false.into();
    let mut restricted = Model::parse(&page).unwrap();
    assert!(restricted.patch_embedded(0, 0, json!("Forbidden")).is_err());
    assert!(!restricted.dirty());
}

#[gpui::test]
fn empty_markdown_form_starts_in_source_mode_and_can_show_the_preview_before_typing(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut page = project(7, "", Value::Null);
    page["result"]["rows"][0]["values"][0]["value"] = Value::Null;
    page["result"]["columnAttributes"][0] = json!({"text_type":"markdown","control_height":250});
    let _pending = open(&wb, cx, page);
    assert_eq!(cx.debug_bounds("ozma-value-0-0").unwrap().size.height, gpui::px(250.));
    assert!(cx.debug_bounds("ozma-note-0-0-bold").is_some());
    click(cx, "ozma-value-0-0");
    assert!(cx.debug_bounds("ozma-note-preview").is_some());
    cx.simulate_keystrokes("escape");
    cx.run_until_parked();
    click(cx, "ozma-note-0-0-preview");
    assert!(cx.debug_bounds("ozma-live-preview").is_some());
    wb.update(cx, |wb, _| assert!(!wb.ozma.as_ref().unwrap().dirty()));
    click(cx, "ozma-note-preview");
    cx.simulate_input("**Review**");
    click(cx, "ozma-note-visual");
    wb.update(cx, |wb, _| assert_eq!(wb.ozma.as_ref().unwrap().input.input.value, "Review"));
}

#[gpui::test]
fn empty_form_text_areas_use_the_declared_or_default_height_and_accept_input(cx: &mut gpui::TestAppContext) {
    for (kind, height, expected) in [
        ("multiline", json!(70), 70.),
        ("multiline", json!("250"), 250.),
        ("multiline", Value::Null, 80.),
        ("codeeditor", json!(120), 120.),
        ("codeeditor", json!("210"), 210.),
        ("codeeditor", Value::Null, 160.),
    ] {
        let (wb, cx) = fixture(cx);
        let mut page = project(7, "", Value::Null);
        page["result"]["rows"][0]["values"][0]["value"] = Value::Null;
        page["result"]["columnAttributes"][0] = json!({"text_type":kind,"control_height":height});
        let _pending = open(&wb, cx, page);
        assert_eq!(cx.debug_bounds("ozma-value-0-0").unwrap().size.height, gpui::px(expected), "{kind}");
        click(cx, "ozma-value-0-0");
        cx.simulate_input("Draft");
        wb.update(cx, |wb, _| assert_eq!(wb.ozma.as_ref().unwrap().input.input.value, "Draft"));
    }
}

#[gpui::test]
fn form_note_keeps_its_height_and_blocks_editing_while_loading_a_related_panel(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut page = project(7, "", json!({"name":"tasks"}));
    page["result"]["rows"][0]["values"][0]["value"] = Value::Null;
    page["result"]["columnAttributes"][0] = json!({"text_type":"wysiwyg","control_height":250});
    let mut request = open(&wb, cx, page);
    assert_eq!(sent(&mut request)["target"]["name"], "tasks");
    assert_eq!(cx.debug_bounds("ozma-value-0-0").unwrap().size.height, gpui::px(250.));
    click(cx, "ozma-value-0-0");
    click(cx, "ozma-note-0-0-bold");
    wb.update(cx, |wb, _| assert!(wb.ozma.as_ref().unwrap().text_edit.is_none()));
    let _pending = load(&wb, cx, project(11, "Task", Value::Null));
    assert_eq!(cx.debug_bounds("ozma-value-0-0").unwrap().size.height, gpui::px(250.));
    click(cx, "ozma-note-0-0-bold");
    wb.update(cx, |wb, _| assert!(wb.ozma.as_ref().unwrap().inline_note()));
}

#[gpui::test]
fn empty_wysiwyg_form_keeps_its_height_and_null_until_the_first_formatted_input(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut page = project(7, "", Value::Null);
    page["result"]["rows"][0]["values"][0]["value"] = Value::Null;
    page["permissions"]["crm.deals"]["columnFields"]["title"]["isNullable"] = true.into();
    page["result"]["columnAttributes"][0] = json!({"text_type":"wysiwyg","control_height":250});
    let mut request = open(&wb, cx, page);
    assert_eq!(cx.debug_bounds("ozma-value-0-0").unwrap().size.height, gpui::px(250.));
    assert!(cx.debug_bounds("ozma-note-0-0-bold").is_some());
    wb.update(cx, |wb, _| assert!(wb.ozma.as_ref().unwrap().text_edit.is_none()));
    click(cx, "ozma-value-0-0");
    assert!(cx.debug_bounds("ozma-format-bold").is_some());
    cx.simulate_keystrokes("escape");
    cx.run_until_parked();
    wb.update(cx, |wb, _| {
        let view = wb.ozma.as_ref().unwrap();
        assert!(!view.dirty());
        assert!(view.model_at(0).unwrap().value(0, 0).is_null());
    });
    click(cx, "ozma-note-0-0-bold");
    cx.simulate_input("Islands");
    cx.run_until_parked();
    click(cx, "ozma-apply");
    click(cx, "ozma-save");
    assert_eq!(sent(&mut request)["operations"][0]["fields"]["title"], "**Islands**");
}

#[gpui::test]
fn child_wysiwyg_form_shows_the_preview_and_switches_to_source_before_focus(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut request = open(&wb, cx, project(7, "Parent", json!({"name":"notes"})));
    sent(&mut request);
    let mut child = project(11, "**Review**", Value::Null);
    child["result"]["columnAttributes"][0] = json!({"text_type":"wysiwyg","control_height":250});
    let _pending = load(&wb, cx, child);
    assert!(cx.debug_bounds("ozma-child-1-note-0-0-bold").is_some());
    click(cx, "ozma-child-1-note-0-0-markdown");
    wb.update(cx, |wb, _| assert_eq!(wb.ozma.as_ref().unwrap().input.input.value, "**Review**"));
    click(cx, "ozma-note-visual");
    wb.update(cx, |wb, _| {
        let view = wb.ozma.as_ref().unwrap();
        assert_eq!(view.input.input.value, "Review");
        assert!(!view.dirty());
    });
}

#[gpui::test]
fn visual_child_note_undo_redo_and_save_all_target_only_the_child(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut related = open(&wb, cx, project(9, "Parent", json!({"name":"child"})));
    sent(&mut related);
    let mut page = project(35, "## Review\n\nReady", Value::Null);
    page["result"]["columnAttributes"][0]["text_type"] = "wysiwyg".into();
    let mut pending = load(&wb, cx, page);
    click(cx, "ozma-child-1-value-0-0");
    wb.update(cx, |wb, cx| {
        let v = wb.ozma.as_ref().unwrap();
        assert_eq!(v.input.input.value, "Review\n\nReady");
        assert!(!v.dirty());
        wb.edit_ozma_input(|input| input.select(8, 13), cx);
    });
    click(cx, "ozma-note-expand");
    wb.update(cx, |wb, _| {
        let v = wb.ozma.as_ref().unwrap();
        assert!(v.expanded_note());
        assert_eq!(v.input.input.selected_range(), 8..13);
    });
    click(cx, "ozma-format-bold");
    cx.simulate_keystrokes("escape");
    cx.run_until_parked();
    wb.update(cx, |wb, _| assert!(wb.ozma.as_ref().unwrap().inline_note()));
    wb.update(cx, |wb, _| assert!(wb.ozma.as_ref().unwrap().dirty()));
    click(cx, "ozma-note-undo");
    wb.update(cx, |wb, _| assert!(!wb.ozma.as_ref().unwrap().dirty()));
    click(cx, "ozma-note-redo");
    let mut saved = wb.update(cx, |wb, cx| wb.save_ozma(cx));
    let op = sent(&mut pending);
    assert_eq!(
        op["operations"],
        json!([{"type":"update","entity":{"schema":"crm","name":"deals"},"id":35,"fields":{"title":"## Review\n\n**Ready**"}}])
    );
    reply(&wb, cx, json!({"session":"related","results":[{"type":"update","id":35}]}));
    assert_eq!(saved.try_recv(), Ok(Some(true)));
}

#[gpui::test]
fn retry_after_a_failed_child_page_cannot_replace_later_edits(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    cx.simulate_accessibility_activation();
    let mut request = open(&wb, cx, project(9, "Parent", json!({"ref":{"name":"child_tasks"}})));
    sent(&mut request);
    let mut page = project(22, "A", Value::Null);
    page["result"]["attributes"]["title"] = "Old Caption".into();
    let Outcome::Pending(mut more) = reply(&wb, cx, json!({"session":"related","view":page,"more":true})) else {
        panic!()
    };
    click(cx, "ozma-child-1-next");
    assert_eq!(sent(&mut more)["target"]["name"], "child_tasks");
    let Outcome::Pending(mut retry) = reply(&wb, cx, json!({"session":"related","error":"Page unavailable"})) else {
        panic!()
    };
    let tree = cx.update(|window, _| window.debug_a11y_tree_json()).unwrap();
    assert!(tree.contains("child_tasks") && !tree.contains("Old Caption"));
    assert!(cx.debug_bounds("ozma-related-0-2-load").is_some());
    type_in(cx, "ozma-child-1-value-0-0", "Updated");
    assert!(cx.debug_bounds("ozma-related-0-2-load").is_none());
    click(cx, "ozma-save");
    let op = sent(&mut retry);
    assert_eq!(op["operations"][0]["id"], 22);
    assert_eq!(op["operations"][0]["fields"]["title"], "Updated");
}

#[gpui::test]
fn removing_a_creation_draft_restores_empty_form_with_defaults(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut request = open(
        &wb,
        cx,
        project(9, "Parent", json!({"ref":{"name":"contact"},"new":true,"default_values":{"title":"Default"}})),
    );
    sent(&mut request);
    let mut save = load(&wb, cx, model::records::tests::writable());
    type_in(cx, "ozma-child-1-value-0-0", "Discard me");
    click(cx, "ozma-child-1-delete-0");
    wb.update(cx, |wb, _| {
        let v = wb.ozma.as_ref().unwrap();
        assert!(!v.dirty());
        assert_eq!(v.model_at(1).unwrap().value(0, 0), "Default");
    });
    type_in(cx, "ozma-child-1-value-0-0", "Keep me");
    click(cx, "ozma-save");
    assert_eq!(sent(&mut save)["operations"][0]["fields"]["title"], "Keep me");
}

#[gpui::test]
fn joined_parent_cannot_hide_an_edited_child_by_deleting_an_alias(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut parent = project(7, "First", json!({"name":"child"}));
    let mut second = parent["result"]["rows"][0].clone();
    second["values"][2]["attributes"] = json!({"visible":false});
    parent["result"]["rows"].as_array_mut().unwrap().push(second);
    let mut request = open(&wb, cx, parent);
    sent(&mut request);
    let mut save = load(&wb, cx, project(24, "Child", Value::Null));
    type_in(cx, "ozma-child-1-value-0-0", "Important change");
    wb.update_in(cx, |wb, w, cx| wb.ozma_delete_at(0, vec![1], w, cx));
    cx.run_until_parked();
    cx.simulate_keystrokes("enter");
    cx.run_until_parked();
    wb.update(cx, |wb, _| {
        let v = wb.ozma.as_ref().unwrap();
        assert!(!v.model_at(0).unwrap().deleted(0));
        assert!(v.status.contains("related changes"));
    });
    click(cx, "ozma-save");
    assert_eq!(
        sent(&mut save)["operations"],
        json!([{"type":"update","entity":{"schema":"crm","name":"deals"},"id":24,"fields":{"title":"Important change"}}])
    );
}

#[gpui::test]
fn editing_the_relation_json_invalidates_only_a_clean_branch(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let target = json!({"name":"child","args":{"id":44}});
    let mut parent = project(18, "Parent", target.clone());
    let entity = json!({"schema":"crm","name":"deals"});
    let column = json!({"access":{"update":true},"fieldType":{"type":"json"}});
    let spec = json!({"idColumn":1,"field":column,"ref":{"entity":entity,"name":"configuration"}});
    parent["info"]["domains"]["1"]["computed"] = spec.clone();
    parent["info"]["domains"]["1"]["config"] = spec;
    parent["info"]["columns"].as_array_mut().unwrap().push(json!({"name":"config"}));
    parent["permissions"]["crm.deals"]["columnFields"]["configuration"] = column;
    parent["result"]["rows"][0]["values"].as_array_mut().unwrap().push(json!({"value":target}));
    let mut request = open(&wb, cx, parent);
    assert_eq!(sent(&mut request)["target"]["args"]["id"], 44);
    let mut pending = load(&wb, cx, project(44, "Old", Value::Null));
    let next = json!({"name":"child","args":{"id":55}});
    type_in(cx, "ozma-child-1-value-0-0", "Keep this");
    wb.update(cx, |wb, cx| {
        wb.ozma_patch(0, vec![(0, 3, next.clone())], cx);
        let v = wb.ozma.as_ref().unwrap();
        assert_eq!(v.model_at(0).unwrap().value(0, 2), &target);
        assert_eq!(v.model_at(1).unwrap().value(0, 0), "Keep this");
        wb.discard_ozma(cx);
        wb.ozma_patch(0, vec![(0, 3, next)], cx);
        let v = wb.ozma.as_ref().unwrap();
        assert!(v.model_at(1).is_none());
    });
    click(cx, "ozma-related-0-2-load");
    assert_eq!(sent(&mut pending)["target"]["args"]["id"], 55);
}

#[test]
fn selected_form_mode_is_resolved_before_mapping_permissions_and_controls() {
    let mut page = project(31, "Read only", Value::Null);
    page["info"]["arguments"] = json!([{"name":"mode","argType":{"type":"string"},"defaultValue":"edit"}]);
    page["result"]["attributes"]["form_mode_argument"] = "mode".into();
    page["result"]["attributes"]["form_mode_overrides"] = json!({"review":{"read_only":true}});
    page["result"]["columnAttributes"][0]["form_mode_overrides"] = json!({"review":{"control":"static_text"}});
    let model = Model::parse_with_args(&page, &json!({"mode":"review"})).unwrap();
    assert_eq!(model.control(0, 0), "static_text");
    assert!(!model.rows[0][0].editable && !model.can_insert() && !model.can_delete(0));
}

#[gpui::test]
fn composition_in_nested_note_keeps_utf16_selection_and_a_single_undo(cx: &mut gpui::TestAppContext) {
    use gpui::EntityInputHandler;
    let (wb, cx) = fixture(cx);
    let mut request = open(&wb, cx, project(9, "Parent", json!({"name":"child"})));
    sent(&mut request);
    let mut page = project(35, "**A📎B**", Value::Null);
    page["result"]["columnAttributes"][0]["text_type"] = "wysiwyg".into();
    let _pending = load(&wb, cx, page);
    click(cx, "ozma-child-1-value-0-0");
    wb.update_in(cx, |wb, w, cx| {
        wb.edit_ozma_input(|i| i.select(2, 2), cx);
        wb.replace_and_mark_text_in_range(None, "📐あ", Some(2..2), w, cx);
        assert_eq!(wb.marked_text_range(w, cx), Some(3..6));
        assert_eq!(wb.input_selected_range(wb.ozma.as_ref().unwrap().input_id()).unwrap().range, 5..5);
        wb.replace_and_mark_text_in_range(None, "📐あい", Some(2..4), w, cx);
        assert_eq!(wb.input_selected_range(wb.ozma.as_ref().unwrap().input_id()).unwrap().range, 5..7);
        wb.replace_text_in_range(None, "📐愛", w, cx);
        assert_eq!(wb.ozma.as_ref().unwrap().input.input.value, "A📎📐愛B");
        assert_eq!(wb.marked_text_range(w, cx), None);
    });
    click(cx, "ozma-note-undo");
    wb.update(cx, |wb, _| {
        let v = wb.ozma.as_ref().unwrap();
        assert_eq!(v.input.input.value, "A📎B");
        assert!(!v.dirty());
    });
}

#[gpui::test]
fn note_structure_tab_appends_a_table_row_and_column_undo_survives_theme_switch(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut page = project(35, "| A | B |\n| :--- | ---: |\n| c | d |", Value::Null);
    page["result"]["columnAttributes"][0]["text_type"] = "wysiwyg".into();
    let mut save = open(&wb, cx, page);
    click(cx, "ozma-value-0-0");
    wb.update(cx, |wb, cx| wb.edit_ozma_input(|i| i.select(7, 6), cx));
    cx.simulate_keystrokes("tab");
    cx.run_until_parked();
    wb.update(cx, |wb, _| {
        let input = &wb.ozma.as_ref().unwrap().input.input;
        assert_eq!(input.value, "A\tB\nc\td\n\t");
        assert_eq!(input.selection, (8, 8));
    });
    cx.simulate_input("New row");
    click(cx, "ozma-format-table");
    click(cx, "ozma-note-column-after");
    wb.update(cx, |wb, cx| {
        let input = &wb.ozma.as_ref().unwrap().input.input;
        assert_eq!(input.value, "A\t\tB\nc\t\td\nNew row\t\t");
        wb.set_color_theme("Islands Light", crate::workbench::themes::SettingTarget::Preview, cx);
    });
    click(cx, "ozma-note-undo");
    click(cx, "ozma-apply");
    click(cx, "ozma-save");
    assert_eq!(sent(&mut save)["operations"][0]["fields"]["title"], "| A | B |\n| :--- | ---: |\n| c | d |\n| New row |  |");
}

#[gpui::test]
fn note_toolbar_heading_and_code_block_keep_visible_text(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut page = project(29, "Summary\n\nlet x = 1", Value::Null);
    page["result"]["columnAttributes"][0]["text_type"] = "wysiwyg".into();
    let mut save = open(&wb, cx, page);
    click(cx, "ozma-value-0-0");
    click(cx, "ozma-headings");
    click(cx, "ozma-format-heading-4");
    wb.update(cx, |wb, cx| wb.edit_ozma_input(|i| i.select(9, 18), cx));
    click(cx, "ozma-format-file-code");
    wb.update(cx, |wb, _| {
        let input = &wb.ozma.as_ref().unwrap().input.input;
        assert_eq!(input.value, "Summary\n\nlet x = 1");
    });
    click(cx, "ozma-apply");
    click(cx, "ozma-save");
    assert_eq!(sent(&mut save)["operations"][0]["fields"]["title"], "#### Summary\n\n```\nlet x = 1\n```");
}

#[gpui::test]
fn pasted_picture_stays_in_the_child_and_the_caret_skips_the_preview(cx: &mut gpui::TestAppContext) {
    use base64::{Engine, engine::general_purpose::STANDARD};
    let (wb, cx) = fixture(cx);
    let mut request = open(&wb, cx, project(8, "Parent", json!({"name":"child"})));
    sent(&mut request);
    let mut page = project(21, "Sketch\nNext", Value::Null);
    page["result"]["columnAttributes"][0]["text_type"] = "wysiwyg".into();
    let mut pending = load(&wb, cx, page);
    click(cx, "ozma-child-1-value-0-0");
    click(cx, "ozma-note-expand");
    let mut png = std::io::Cursor::new(Vec::new());
    image::RgbaImage::from_pixel(64, 32, image::Rgba([252, 123, 6, 255]))
        .write_to(&mut png, image::ImageFormat::Png)
        .unwrap();
    let png = png.into_inner();
    let expected = format!("![Image](data:image/png;base64,{})\nNext", STANDARD.encode(&png));
    let image = gpui::Image::from_bytes(gpui::ImageFormat::Png, png);
    wb.update_in(cx, |wb, window, cx| {
        wb.edit_ozma_input(|i| i.select(0, 6), cx);
        cx.write_to_clipboard(gpui::ClipboardItem::new_image(&image));
        assert!(wb.input_text_command("editor.action.clipboardPasteAction", window, cx).is_some());
    });
    cx.run_until_parked();
    wb.update(cx, |wb, cx| {
        assert_eq!(wb.ozma.as_ref().unwrap().input.input.value, "Image\nNext");
        wb.edit_ozma_input(|i| i.select(0, 0), cx);
    });
    cx.run_until_parked();
    let first = wb.update(cx, |wb, _| {
        let id = wb.ozma.as_ref().unwrap().input_id();
        assert_eq!(wb.input_vertical_target(id, true), Some((6, None)));
        wb.input_drawn_rows(id).2
    });
    cx.simulate_keystrokes("down");
    cx.run_until_parked();
    let next = wb.update(cx, |wb, _| {
        let view = wb.ozma.as_ref().unwrap();
        assert_eq!(view.input.input.selection, (6, 6));
        wb.input_drawn_rows(view.input_id()).2
    });
    assert!(next.y > first.y + gpui::px(100.));
    cx.simulate_click(next, gpui::Modifiers::none());
    cx.run_until_parked();
    wb.update(cx, |wb, _| assert_eq!(wb.ozma.as_ref().unwrap().input.input.selection, (6, 6)));
    click(cx, "ozma-note-undo");
    wb.update(cx, |wb, _| assert!(!wb.ozma.as_ref().unwrap().dirty()));
    click(cx, "ozma-note-redo");
    let _save = wb.update(cx, |wb, cx| wb.save_ozma(cx));
    assert_eq!(
        sent(&mut pending)["operations"],
        json!([{"type":"update","entity":{"schema":"crm","name":"deals"},"id":21,"fields":{"title":expected}}])
    );
}

#[gpui::test]
fn tab_history_disabled_rows_cannot_open_another_view(cx: &mut gpui::TestAppContext) {
    for on_row in [true, false] {
        let (wb, cx) = fixture(cx);
        let mut page = project(7, "Parent", Value::Null);
        page["result"]["attributes"] = json!({"type":"table","soft_disabled":!on_row});
        page["result"]["rows"][0]["attributes"] = json!({"soft_disabled":on_row});
        page["result"]["columnAttributes"][0]["row_link"] = json!({"ref":{"name":"tasks"}});
        let mut pending = open(&wb, cx, page);
        assert!(cx.debug_bounds("ozma-row-link-0").is_none());
        assert!(cx.debug_bounds("ozma-open-0").is_none());
        assert!(pending.try_recv().unwrap().is_none());
    }
}

#[gpui::test]
fn tab_history_revocation_beats_a_delayed_action_and_its_write_notification(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut page = model::tests::response();
    page["result"]["attributes"]["buttons"] = json!([{"action":{"schema":"crm","name":"submit"}}]);
    let mut pending = open(&wb, cx, page);
    wb.update(cx, |wb, _| {
        let view = wb.ozma.as_mut().unwrap();
        let action = view.model.as_ref().unwrap().first_action();
        view.submit(Some(AfterSave::Action(action)));
    });
    assert_eq!(sent(&mut pending)["type"], "action");
    for (generation, reason) in [(3, "access"), (4, "write")] {
        reply(&wb, cx, json!({"session":"related","invalidate":{"reason":reason,"generation":generation}}));
    }
    let outcome = reply(&wb, cx, json!({"session":"related","generation":1,"action":{"result":"stale example"}}));
    wb.read_with(cx, |wb, _| assert!(!wb.ozma.as_ref().unwrap().status.contains("stale example")));
    let Outcome::Pending(mut retry) = outcome else { panic!("automatic read after revoked action") };
    click(cx, "ozma-retry");
    assert_eq!(sent(&mut retry)["type"], "load");
}

#[gpui::test]
fn tab_history_retry_interrupted_child_while_editing_parent(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut first = open(&wb, cx, project(7, "Parent", json!({"name":"tasks"})));
    let target = sent(&mut first)["target"].clone();
    assert_eq!(target["name"], "tasks");
    reply(&wb, cx, json!({"session":"related","invalidate":{"reason":"write","generation":3}}));
    let Outcome::Pending(mut next) = reply(&wb, cx, json!({"session":"related","generation":1,"reload":true,"error":"Refresh"})) else { panic!() };
    type_in(cx, "ozma-value-0-0", "draft");
    click(cx, "ozma-related-0-2-load");
    assert_eq!(sent(&mut next)["target"], target);

    // A second change arrives after delivery but before parsing has completed.
    let mut next = wb.update_in(cx, |wb, w, cx| {
        let view = project(9, "Old", Value::Null);
        let data = json!({"session":"related","generation":3,"view":view});
        let Outcome::Pending(rx) = wb.execute_command("_isle.ozma.userView", vec![data], w, cx) else { panic!() };
        let event = json!({"session":"related","invalidate":{"reason":"write","generation":4}});
        wb.execute_command("_isle.ozma.userView", vec![event], w, cx);
        rx
    });
    click(cx, "ozma-related-0-2-load");
    assert_eq!(sent(&mut next)["target"], target);
    wb.read_with(cx, |wb, _| assert!(wb.ozma.as_ref().unwrap().dirty()));
}

#[gpui::test]
fn tab_history_interrupted_reference_search_keeps_checked_values_and_query(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut page = model::records::tests::writable();
    let field = json!({"fieldType":{"type":"array","subtype":{"type":"reference","entity":{"schema":"crm","name":"people"}}},"access":{"insert":true},"isNullable":true});
    page["info"]["columns"][2] = json!({"name":"people","mainField":{"name":"team","field":field}});
    page["permissions"]["crm.deals"]["columnFields"]["team"] = field;
    let mut first = open(&wb, cx, page);
    click(cx, "ozma-new");
    click(cx, "ozma-value-0-2");
    assert_eq!(sent(&mut first)["type"], "options");
    let Outcome::Pending(mut next) = reply(&wb, cx, json!({"session":"related","options":[{"id":7,"label":"Sales"}],"more":true})) else { panic!() };
    click(cx, "ozma-option-0");
    cx.simulate_input("support");
    click(cx, "ozma-option-search");
    assert_eq!(sent(&mut next)["search"], "support");
    reply(&wb, cx, json!({"session":"related","invalidate":{"reason":"auth","generation":2}}));
    let stale = json!({"session":"related","generation":1,"options":[{"id":42,"label":"Old support"}]});
    let Outcome::Pending(mut retry) = reply(&wb, cx, stale) else { panic!() };
    assert!(cx.debug_bounds("ozma-option-1").is_none());
    click(cx, "ozma-option-search");
    let request = sent(&mut retry);
    assert_eq!(request["search"], "support");
    assert_eq!(request["offset"], 0);
    let _pending = reply(&wb, cx, json!({"session":"related","generation":2,"options":[{"id":5,"label":"Support"}]}));
    click(cx, "ozma-option-1");
    click(cx, "ozma-option-apply");
    wb.read_with(cx, |wb, _| assert_eq!(wb.ozma.as_ref().unwrap().model_at(0).unwrap().value(0, 2), &json!([7, 5])));
}

fn submit_linked_record(wb: &Entity<Workbench>, cx: &mut VisualTestContext) {
    let mut parent = reference_draft();
    parent["result"]["columnAttributes"][2] = json!({"select_view":{"ref":{"name":"add_person"},"new":true,"default_values":{"title":"New"}}});
    let mut first = open(wb, cx, parent);
    click(cx, "ozma-new");
    type_in(cx, "ozma-value-0-0", "Renewal");
    click(cx, "ozma-select-0-2");
    assert_eq!(sent(&mut first)["target"]["new"], true);
    let mut child = model::records::tests::writable();
    child["info"]["mainEntity"]["entity"] = json!({"schema":"crm","name":"people"});
    child["permissions"]["crm.people"] = child["permissions"]["crm.deals"].take();
    let mut save = load(wb, cx, child);
    click(cx, "ozma-save-linked");
    assert_eq!(sent(&mut save)["type"], "save");
}

#[gpui::test]
fn tab_history_interrupted_link_remembers_the_created_record(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    submit_linked_record(&wb, cx);
    let Outcome::Ready(Ok(lookup)) = reply(&wb, cx, json!({"session":"related","results":[{"type":"insert","id":77}]})) else { panic!() };
    assert_eq!(lookup["ids"], json!([77]));
    reply(&wb, cx, json!({"session":"related","invalidate":{"reason":"write","generation":2}}));
    let _pending = reply(&wb, cx, json!({"session":"related","generation":1,"options":[{"id":77,"label":"Old"}]}));
    wb.read_with(cx, |wb, _| {
        let view = wb.ozma.as_ref().unwrap();
        assert!(view.status.contains("#77") && view.status.contains("saved"), "{}", view.status);
        assert_eq!(view.model_at(0).unwrap().value(0, 0), "Renewal");
        assert!(view.model_at(0).unwrap().value(0, 2).is_null());
    });
}

#[gpui::test]
fn tab_history_standalone_creation_stays_on_metadata_without_a_unique_id(cx: &mut gpui::TestAppContext) {
    for committed in [true, false] {
        let (wb, cx) = fixture(cx);
        let target = json!({"schema":"crm","name":"entry","args":{},"new":true});
        let data = json!({"open":true,"session":"related","schema":"crm","target":target,"args":{},"defaults":{"title":"Example"}});
        let Outcome::Ready(Ok(request)) = reply(&wb, cx, data) else { panic!() };
        assert_eq!(request["target"], target);
        let mut page = model::records::tests::writable();
        page["result"]["attributes"] = json!({"type":"form","create_link":{"ref":{"name":"more"}}});
        let mut save = load(&wb, cx, page.clone());
        let results = if committed {
            close_record(cx);
            click(cx, "ozma-new");
            json!([{"type":"insert","id":41},{"type":"insert","id":42}])
        } else {
            json!([{"type":"insert","id":null}])
        };
        click(cx, "ozma-save");
        assert_eq!(sent(&mut save)["operations"].as_array().unwrap().len(), results.as_array().unwrap().len());
        let Outcome::Ready(Ok(read)) = reply(&wb, cx, json!({"session":"related","results":results})) else { panic!() };
        assert_eq!(read["target"], target, "this form requires an ID for entries");
        let mut refresh = load(&wb, cx, page.clone());
        wb.read_with(cx, |wb, _| {
            let view = wb.ozma.as_ref().unwrap();
            assert!(!view.dirty() && view.model_at(0).unwrap().rows.is_empty());
            assert!(view.status.contains(if committed { "committed" } else { "cancelled" }));
        });
        click(cx, "ozma-reload");
        assert_eq!(sent(&mut refresh)["target"], target);
        let mut other = load(&wb, cx, page.clone());
        wb.update_in(cx, |wb, w, cx| wb.ozma_link(json!({"name":"other"}), None, w, cx));
        assert_eq!(sent(&mut other)["target"]["name"], "other");
        let mut back = load(&wb, cx, project(8, "Other", Value::Null));
        if !committed {
            reply(&wb, cx, json!({"session":"related","invalidate":{"reason":"write","generation":2}}));
        }
        leave(cx);
        let mut manual = if committed {
            assert!(back.try_recv().unwrap().is_none(), "clean metadata can be restored from history");
            back
        } else {
            assert_eq!(sent(&mut back)["target"], target);
            load(&wb, cx, page)
        };
        wb.read_with(cx, |wb, _| assert!(!wb.ozma.as_ref().unwrap().dirty()));
        click(cx, "ozma-new");
        click(cx, "ozma-save");
        assert_eq!(sent(&mut manual)["operations"][0]["fields"]["title"], "Example");
        let Outcome::Ready(Ok(open_saved)) = reply(&wb, cx, json!({"session":"related","results":[{"type":"insert","id":43}]})) else { panic!() };
        assert_eq!(open_saved["target"]["args"], json!({"id":43}));
        assert_ne!(open_saved["target"]["new"], true);
    }
}

#[gpui::test]
fn tab_history_revoked_link_reports_a_confirmed_insert_without_loading_its_label(cx: &mut gpui::TestAppContext) {
    for revoked_before_save_reply in [false, true] {
        let (wb, cx) = fixture(cx);
        submit_linked_record(&wb, cx);
        let confirmation = json!({"session":"related","generation":1,"results":[{"type":"insert","id":77}]});
        if !revoked_before_save_reply {
            let Outcome::Ready(Ok(lookup)) = reply(&wb, cx, confirmation.clone()) else { panic!() };
            assert_eq!(lookup["ids"], json!([77]));
        }
        for (generation, reason) in [(2, "access"), (3, "write")] {
            reply(&wb, cx, json!({"session":"related","invalidate":{"reason":reason,"generation":generation}}));
        }
        let late = if revoked_before_save_reply {
            confirmation
        } else {
            json!({"session":"related","generation":1,"options":[{"id":77,"label":"Old label"}]})
        };
        let Outcome::Pending(mut pending) = reply(&wb, cx, late) else { panic!("new request after access loss") };
        wb.read_with(cx, |wb, _| {
            let view = wb.ozma.as_ref().unwrap();
            assert!(!view.visible() && view.dirty());
            assert!(view.status.contains("Access") && view.status.contains("saved"), "{}", view.status);
            assert!(!view.status.contains("Old label"));
            assert_eq!(view.status.contains("#77"), !revoked_before_save_reply);
        });
        assert!(pending.try_recv().unwrap().is_none());
    }
}

#[gpui::test]
fn tab_history_form_field_override_allows_links_in_place_and_in_new_tabs(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut page = project(7, "Parent", Value::Null);
    page["result"]["attributes"]["soft_disabled"] = true.into();
    page["result"]["rows"][0]["attributes"] = json!({"soft_disabled":true});
    page["result"]["rows"][0]["values"][0]["attributes"] = json!({"soft_disabled":false,"link":{"ref":{"name":"tasks"}}});
    let mut pending = open(&wb, cx, page);
    let modifier = if cfg!(target_os = "macos") { gpui::Modifiers::command() } else { gpui::Modifiers::control() };
    for menu in [false, true] {
        let center = cx.debug_bounds("ozma-link-0-0").unwrap().center();
        if menu {
            cx.simulate_mouse_down(center, gpui::MouseButton::Right, gpui::Modifiers::none());
            cx.run_until_parked();
            wb.update_in(cx, |wb, w, cx| {
                assert!(wb.context_menu.as_ref().unwrap().item_runs.contains_key("ozma.openInNewTab"));
                wb.run_context_menu_item(0, 0, false, w, cx);
            });
        } else {
            cx.simulate_click(center, modifier);
        }
        cx.run_until_parked();
        let operation = sent(&mut pending);
        assert_eq!(operation["type"], "openTab");
        assert_eq!(operation["target"], json!({"name":"tasks","schema":"crm","args":{}}));
        let Outcome::Pending(next) = reply(&wb, cx, json!({"session":"related","resume":true})) else { panic!() };
        pending = next;
    }
    click(cx, "ozma-link-0-0");
    let operation = sent(&mut pending);
    assert_eq!(operation["type"], "load");
    assert_eq!(operation["target"], json!({"name":"tasks","schema":"crm","args":{}}));
}

fn frame_reply(wb: &Entity<Workbench>, cx: &mut VisualTestContext, markup: &str) -> Request {
    load(wb, cx, json!({"result":{"rows":[{"values":[{"value":markup}]}]}}))
}

#[gpui::test]
fn named_frame_retry_updates_matching_controls_without_activating_or_sharing_values(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    cx.simulate_accessibility_activation();
    let mut page = project(7, "Original", Value::Null);
    page["result"]["columnAttributes"][1] = json!({"control":"iframe","iframe_markup_name":"badge"});
    page["result"]["columnAttributes"][2] = json!({"control":"iframe","iframe_markup":{"schema":"user","name":"badge"}});
    page["result"]["rows"][0]["values"][2]["value"] = "Field value".into();
    page["info"]["columns"].as_array_mut().unwrap().push(json!({"name":"custom"}));
    page["result"]["columnAttributes"].as_array_mut().unwrap().push(json!({"control":"iframe","iframe_markup":{"schema":"crm","name":"badge"}}));
    page["result"]["rows"][0]["values"].as_array_mut().unwrap().push(json!({}));
    let mut first = open(&wb, cx, page);
    assert_eq!(sent(&mut first)["target"]["args"]["schema"], "crm");
    let mut second = frame_reply(&wb, cx, "<script>initialize()</script>");
    let request = sent(&mut second);
    assert_eq!(request["target"]["args"], json!({"schema":"user","name":"badge"}));
    let mut retry = load(&wb, cx, json!({"result":{"rows":[]}}));
    let tree = cx.update(|w, _| w.debug_a11y_tree_json()).unwrap();
    assert!(tree.contains("Markup not found"));
    assert!(cx.debug_bounds("ozma-frame-retry-0-1").is_some() && cx.debug_bounds("ozma-frame-retry-0-2").is_some());
    assert!(cx.debug_bounds("ozma-frame-open-0-3").is_some() && cx.debug_bounds("ozma-frame-retry-0-3").is_none());
    type_in(cx, "ozma-value-0-0", "Draft");
    click(cx, "ozma-frame-retry-0-2");
    assert_eq!(sent(&mut retry), request);
    let Outcome::Pending(mut pending) = reply(&wb, cx, json!({"session":"related","error":"Private backend detail"})) else { panic!() };
    cx.executor().advance_clock(std::time::Duration::from_secs(1));
    cx.run_until_parked();
    assert!(pending.try_recv().unwrap().is_none());
    let tree = cx.update(|w, _| w.debug_a11y_tree_json()).unwrap();
    assert!(tree.contains("Could not load markup") && !tree.contains("Private backend detail"));
    click(cx, "ozma-frame-retry-0-1");
    assert_eq!(sent(&mut pending), request);
    let mut idle = frame_reply(&wb, cx, "<p>Preview</p><script>initialize()</script>");
    for id in ["ozma-frame-preview-0-1", "ozma-frame-preview-0-2", "ozma-frame-open-0-1", "ozma-frame-open-0-2"] {
        assert!(cx.debug_bounds(id).is_some(), "{id}");
    }
    assert!(cx.debug_bounds("ozma-frame-retry-0-2").is_none() && cx.debug_bounds("ozma-frame-preview-0-3").is_none());
    wb.update(cx, |wb, _| {
        let view = wb.ozma.as_ref().unwrap();
        let model = view.model_at(0).unwrap();
        assert!(view.idle() && view.status.is_empty() && view.dirty());
        assert_eq!(model.value(0, 0), "Draft");
        assert_eq!(model.value(0, 2), "Field value");
        assert_eq!(markup::document(model, 0, 3), Some("<script>initialize()</script>"));
        assert!((1..=3).all(|col| !view.frames.active(0, 0, col)));
    });
    assert!(idle.try_recv().unwrap().is_none());
}

#[gpui::test]
fn named_frame_retry_in_a_child_leaves_parent_and_child_drafts_intact(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut child = open(&wb, cx, project(7, "Parent", json!({"ref":{"name":"child"}})));
    sent(&mut child);
    let mut page = project(11, "Child", Value::Null);
    page["result"]["columnAttributes"][2] = json!({"control":"iframe","iframe_markup_name":"badge"});
    let mut preview = load(&wb, cx, page);
    let request = sent(&mut preview);
    let mut retry = frame_reply(&wb, cx, "  \n  ");
    type_in(cx, "ozma-value-0-0", "Parent draft");
    click(cx, "ozma-child-1-expand");
    type_in(cx, "ozma-child-1-value-0-0", "Child draft");
    let sizes = |cx: &mut VisualTestContext| wb.read_with(cx, |wb, _| {
        let view = wb.ozma.as_ref().unwrap();
        [0, 1].map(|scope| view.model_at(scope).unwrap().cache_bytes)
    });
    let [parent_bytes, child_bytes] = sizes(cx);
    click(cx, "ozma-child-1-frame-retry-0-2");
    assert_eq!(sent(&mut retry), request);
    let mut save = frame_reply(&wb, cx, "<script>initialize()</script>");
    let [parent_after, child_after] = sizes(cx);
    assert_eq!(parent_after, parent_bytes);
    assert!(child_after > child_bytes, "the deferred document was not charged to the child page");
    assert!(cx.debug_bounds("ozma-child-1-frame-retry-0-2").is_none());
    assert!(cx.debug_bounds("ozma-child-1-frame-open-0-2").is_some());
    wb.update(cx, |wb, _| {
        let view = wb.ozma.as_ref().unwrap();
        assert!(view.idle() && view.status.is_empty() && !view.frames.active(1, 0, 2));
        assert_eq!(view.expanded_scope(), Some(1));
    });
    assert!(save.try_recv().unwrap().is_none());
    click(cx, "ozma-save");
    let op = sent(&mut save);
    assert_eq!(op["operations"][0]["fields"], json!({"title":"Parent draft"}));
    assert_eq!(op["operations"][1]["fields"], json!({"title":"Child draft"}));
}

#[gpui::test]
fn named_frame_append_reuses_a_missing_reference_until_explicit_retry(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    reply(&wb, cx, json!({"session":"related","open":true}));
    let page = |id, boundary, offset| {
        let mut page = infinite_rows([id], 50, boundary, offset);
        page["view"]["result"]["attributes"]["type"] = "form".into();
        page["view"]["result"]["columnAttributes"][2] = json!({"control":"iframe","iframe_markup_name":"badge"});
        page
    };
    let Outcome::Pending(mut preview) = reply(&wb, cx, page(7, Some("tail"), None)) else { panic!() };
    let request = sent(&mut preview);
    let mut more = frame_reply(&wb, cx, "");
    click(cx, "ozma-load-more");
    assert_eq!(sent(&mut more)["append"], true);
    let Outcome::Pending(mut retry) = reply(&wb, cx, page(8, None, Some(1))) else { panic!() };
    assert!(retry.try_recv().unwrap().is_none());
    click(cx, "ozma-frame-retry-1-2");
    assert_eq!(sent(&mut retry), request);
    let mut idle = frame_reply(&wb, cx, "<b>Unified</b>");
    assert!(cx.debug_bounds("ozma-frame-preview-0-2").is_some());
    assert!(cx.debug_bounds("ozma-frame-preview-1-2").is_some());
    assert!(idle.try_recv().unwrap().is_none());
}

#[gpui::test]
fn named_frame_disabled_alias_does_not_inherit_a_retried_preview(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut page = project(7, "Record", Value::Null);
    page["result"]["columnAttributes"][1] = json!({"control":"iframe","iframe_markup_name":"badge"});
    page["result"]["columnAttributes"][2] = json!({"control":"iframe","iframe_markup_name":"badge","soft_disabled":true});
    let mut load = open(&wb, cx, page);
    let request = sent(&mut load);
    let mut retry = frame_reply(&wb, cx, "");
    assert!(cx.debug_bounds("ozma-frame-retry-0-2").is_none());
    click(cx, "ozma-frame-retry-0-1");
    assert_eq!(sent(&mut retry), request);
    let mut idle = frame_reply(&wb, cx, "<p>Enabled only</p>");
    assert!(cx.debug_bounds("ozma-frame-preview-0-1").is_some());
    assert!(cx.debug_bounds("ozma-frame-preview-0-2").is_none());
    assert!(cx.debug_bounds("ozma-frame-open-0-2").is_none());
    assert!(idle.try_recv().unwrap().is_none());
}
