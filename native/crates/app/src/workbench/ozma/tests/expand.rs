//! Expanding a loaded panel changes only the presentation of its existing scope.
use super::*;

fn escape(cx: &mut VisualTestContext) {
    cx.simulate_keystrokes("escape");
    cx.run_until_parked();
}

fn parent() -> Value {
    let mut parent = project(7, "Parent", json!({"ref":{"name":"tasks"},"args":{"id":7}}));
    parent["result"]["columnAttributes"][2]["caption"] = "Related Tasks".into();
    parent["result"]["columnAttributes"][2]["control_height"] = 130.into();
    parent
}

#[gpui::test]
fn a_dirty_child_uses_one_grid_and_saves_with_the_parent(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut child = open(&wb, cx, parent());
    assert_eq!(sent(&mut child)["target"]["name"], "tasks");
    let mut request = table_page(&wb, cx, &[11, 12], 10, false);
    type_in(cx, "ozma-value-0-0", "Revised parent");
    type_in(cx, "ozma-child-1-value-0-0", "Revised child");
    click(cx, "ozma-child-1-check-0");
    type_in(cx, "ozma-child-1-input", "Revised");
    let embedded_height = wb.update(cx, |wb, _| wb.ozma.as_ref().unwrap().grid_at(1).list.viewport_bounds().size.height);
    let form_position = cx.debug_bounds("ozma-value-0-0").unwrap().origin;
    assert!(cx.debug_bounds("ozma-related-0-2-open").is_some());
    click(cx, "ozma-child-1-expand");
    assert!(cx.debug_bounds("ozma-value-0-0").is_none());
    assert!(cx.debug_bounds("ozma-child-1-collapse").is_some());
    assert!(cx.debug_bounds("ozma-child-1-expand").is_none());
    assert!(cx.debug_bounds("ozma-save").is_some() && cx.debug_bounds("ozma-discard").is_some());
    assert!(cx.debug_bounds("ozma-new").is_none());
    wb.update(cx, |wb, _| {
        let view = wb.ozma.as_ref().unwrap();
        let grid = view.grid_at(1);
        assert!(grid.list.viewport_bounds().size.height > embedded_height + gpui::px(70.));
        assert_eq!(grid.filter, "Revised");
        assert!(grid.selected.contains(&0));
        assert_eq!(view.model_at(1).unwrap().value(0, 0), "Revised child");
    });
    click(cx, "ozma-child-1-value-0-0");
    cx.simulate_input("Do not commit");
    escape(cx);
    assert!(cx.debug_bounds("ozma-child-1-collapse").is_some());
    click(cx, "ozma-child-1-open-0");
    assert!(cx.debug_bounds("ozma-child-1-close-detail").is_some());
    wb.update_in(cx, |wb, window, cx| assert!(wb.ozma.as_ref().unwrap().focus.contains_focused(window, cx)));
    escape(cx);
    assert!(cx.debug_bounds("ozma-child-1-table-row-0").is_some());
    escape(cx);
    assert_eq!(cx.debug_bounds("ozma-value-0-0").unwrap().origin, form_position);
    cx.simulate_keystrokes("alt-enter");
    cx.run_until_parked();
    assert!(cx.debug_bounds("ozma-child-1-collapse").is_some());
    assert!(request.try_recv().unwrap().is_none());
    click(cx, "ozma-save");
    let transaction = sent(&mut request);
    assert_eq!(transaction["operations"].as_array().unwrap().len(), 2);
    assert_eq!(transaction["operations"][0]["fields"]["title"], "Revised parent");
    assert_eq!(transaction["operations"][1]["fields"]["title"], "Revised child");
}

#[gpui::test]
fn expanding_a_read_only_child_preserves_paging_and_honors_revocation(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut page = parent();
    page["result"]["columnAttributes"][2]["read_only"] = true.into();
    let mut child = open(&wb, cx, page);
    sent(&mut child);
    let mut request = table_page(&wb, cx, &[11], 10, true);
    click(cx, "ozma-child-1-expand");
    assert!(cx.debug_bounds("ozma-child-1-new").is_none());
    assert!(cx.debug_bounds("ozma-reload").is_none());
    assert!(cx.debug_bounds("ozma-child-1-reload").is_some());
    click(cx, "ozma-child-1-value-0-0");
    wb.update(cx, |wb, _| {
        let view = wb.ozma.as_ref().unwrap();
        assert!(!view.dirty() && view.text_edit.is_none());
    });
    assert!(request.try_recv().unwrap().is_none());
    click(cx, "ozma-child-1-next");
    assert_eq!(sent(&mut request)["offset"], 10);
    let mut request = table_page(&wb, cx, &[12], 10, false);
    assert!(cx.debug_bounds("ozma-child-1-collapse").is_some());
    click(cx, "ozma-child-1-collapse");
    assert!(cx.debug_bounds("ozma-child-1-prev").is_some());
    click(cx, "ozma-child-1-expand");
    wb.update(cx, |wb, cx| {
        wb.ozma.as_mut().unwrap().require_reload(1, "Permission changed".into(), cx);
        cx.notify();
    });
    cx.run_until_parked();
    assert!(cx.debug_bounds("ozma-child-1-collapse").is_none());
    assert!(cx.debug_bounds("ozma-value-0-0").is_some());
    assert!(request.try_recv().unwrap().is_none());
}

#[gpui::test]
fn a_disabled_sibling_stays_inert_and_nested_forms_return_one_level_at_a_time(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut page = parent();
    page["result"]["columnAttributes"][2].as_object_mut().unwrap().remove("control_height");
    page["info"]["columns"].as_array_mut().unwrap().push(json!({"name":"other"}));
    page["result"]["columnAttributes"].as_array_mut().unwrap().push(json!({"control":"user_view","soft_disabled":true}));
    page["result"]["rows"][0]["values"].as_array_mut().unwrap().push(json!({"value":{"ref":{"name":"other"}}}));
    let mut child = open(&wb, cx, page);
    assert_eq!(sent(&mut child)["target"]["name"], "tasks");
    let mut other = load(&wb, cx, project(11, "Child", json!({"ref":{"name":"comments"}})));
    assert_eq!(sent(&mut other)["target"]["name"], "other");
    let mut comments = load(&wb, cx, project(12, "Disabled", Value::Null));
    assert_eq!(sent(&mut comments)["target"]["name"], "comments");
    let mut request = load(&wb, cx, project(13, "Grandchild", Value::Null));
    assert!(cx.debug_bounds("ozma-child-2-expand").is_none());
    click(cx, "ozma-child-1-expand");
    click(cx, "ozma-child-3-expand");
    assert!(cx.debug_bounds("ozma-child-1-value-0-0").is_none());
    assert!(cx.debug_bounds("ozma-child-3-value-0-0").is_some());
    escape(cx);
    assert!(cx.debug_bounds("ozma-child-1-collapse").is_some());
    escape(cx);
    assert!(cx.debug_bounds("ozma-value-0-0").is_some());
    assert!(request.try_recv().unwrap().is_none());
}

#[gpui::test]
fn a_scrolled_panel_keeps_both_anchors_and_closes_the_picker_before_collapsing(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let window = cx.update(|window, _| window.window_handle());
    cx.simulate_window_resize(window, gpui::size(gpui::px(1060.), gpui::px(630.)));
    let mut page = parent();
    page["result"]["columnAttributes"][2]["control_height"] = 860.into();
    let mut child = open(&wb, cx, page);
    sent(&mut child);
    let mut page = project(11, "A", Value::Null);
    page["result"]["attributes"] = json!({"type":"table"});
    page["permissions"]["crm.deals"]["columnFields"]["title"]["fieldType"] = json!({"type":"enum","values":["A","B"]});
    page["result"]["rows"] = Value::Array((11..81).map(|id| json!({
        "mainId":id,"domainId":1,"entityIds":{"1":{"id":id}},"values":[{"value":"A"},{"value":"new"},{}]
    })).collect());
    let Outcome::Pending(mut request) = reply(&wb, cx, json!({"session":"related","view":page,"pageSize":100})) else {
        panic!("missing child request");
    };
    wb.update(cx, |wb, cx| {
        let view = wb.ozma.as_ref().unwrap();
        assert_eq!(view.grid_at(1).list.item_count(), 70);
        view.grid.forms.scroll_to(gpui::ListOffset { item_ix: 0, offset_in_item: gpui::px(46.) });
        view.grid_at(1).list.scroll_to(gpui::ListOffset { item_ix: 14, offset_in_item: gpui::px(0.) });
        cx.notify();
    });
    cx.run_until_parked();
    let anchors = |cx: &mut VisualTestContext| wb.update(cx, |wb, _| {
        let view = wb.ozma.as_ref().unwrap();
        (view.grid.forms.logical_scroll_top(), view.grid_at(1).list.logical_scroll_top())
    });
    let before = anchors(cx);
    assert!(before.0.offset_in_item > gpui::px(0.) && before.1.item_ix == 14, "{before:?}");
    click(cx, "ozma-child-1-expand");
    assert_eq!(anchors(cx), before);
    click(cx, "ozma-child-1-value-14-0");
    assert!(cx.debug_bounds("ozma-options").is_some());
    escape(cx);
    assert!(cx.debug_bounds("ozma-options").is_none());
    assert!(cx.debug_bounds("ozma-child-1-collapse").is_some());
    cx.simulate_keystrokes("/");
    cx.run_until_parked();
    wb.update_in(cx, |wb, window, _| {
        let view = wb.ozma.as_ref().unwrap();
        assert!(view.search.scope == 1 && view.input.focus.is_focused(window));
    });
    escape(cx);
    assert!(cx.debug_bounds("ozma-child-1-collapse").is_some());
    escape(cx);
    assert!(cx.debug_bounds("ozma-child-1-expand").is_some());
    assert_eq!(anchors(cx), before);
    assert!(request.try_recv().unwrap().is_none());
}

#[gpui::test]
fn panel_deleting_a_parent_alias_keeps_the_transaction_reachable(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut child = open(&wb, cx, parent());
    sent(&mut child);
    let mut request = load(&wb, cx, project(7, "Parent", Value::Null));
    click(cx, "ozma-child-1-expand");
    click(cx, "ozma-child-1-delete-0");
    cx.simulate_keystrokes("enter");
    cx.run_until_parked();
    wb.update(cx, |wb, _| {
        let view = wb.ozma.as_ref().unwrap();
        assert!(view.model_at(0).unwrap().deleted(0));
        assert_eq!(view.expanded_scope(), None);
    });
    assert!(cx.debug_bounds("ozma-save").is_some() && cx.debug_bounds("ozma-discard").is_some());
    click(cx, "ozma-discard");
    assert!(cx.debug_bounds("ozma-child-1-expand").is_some());
    assert!(request.try_recv().unwrap().is_none());
}

fn delete_expanded_grandchild(wb: &Entity<Workbench>, cx: &mut VisualTestContext, id: i64) -> Request {
    let mut child = open(wb, cx, parent());
    sent(&mut child);
    let mut grandchild = load(wb, cx, project(11, "Child", json!({"ref":{"name":"comments"}})));
    sent(&mut grandchild);
    let request = load(wb, cx, project(id, "Alias", Value::Null));
    click(cx, "ozma-child-1-expand");
    click(cx, "ozma-child-2-expand");
    click(cx, "ozma-child-2-delete-0");
    cx.simulate_keystrokes("enter");
    cx.run_until_parked();
    request
}

#[gpui::test]
fn panel_deleting_a_nested_alias_keeps_only_reachable_ancestors(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut request = delete_expanded_grandchild(&wb, cx, 11);
    wb.update(cx, |wb, _| assert_eq!(wb.ozma.as_ref().unwrap().expanded_scope(), Some(1)));
    assert!(cx.debug_bounds("ozma-child-1-collapse").is_some());
    click(cx, "ozma-save");
    assert_eq!(sent(&mut request)["operations"], json!([{"type":"delete","entity":{"schema":"crm","name":"deals"},"id":11}]));
}

#[gpui::test]
fn panel_deleting_a_root_alias_in_a_grandchild_returns_to_the_root(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut request = delete_expanded_grandchild(&wb, cx, 7);
    wb.update(cx, |wb, _| assert_eq!(wb.ozma.as_ref().unwrap().expanded_scope(), None));
    assert!(cx.debug_bounds("ozma-save").is_some() && cx.debug_bounds("ozma-discard").is_some());
    assert!(request.try_recv().unwrap().is_none());
}

#[gpui::test]
fn panel_commands_preserve_detail_and_page_sizes_while_escape_dismisses_them(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut child = open(&wb, cx, parent());
    sent(&mut child);
    let mut request = table_page(&wb, cx, &[11], 10, false);
    click(cx, "ozma-child-1-open-0");
    click(cx, "ozma-child-1-expand");
    click(cx, "ozma-child-1-collapse");
    assert!(cx.debug_bounds("ozma-child-1-expand").is_some());
    assert!(cx.debug_bounds("ozma-child-1-close-detail").is_some());
    click(cx, "ozma-child-1-expand");
    escape(cx);
    assert!(cx.debug_bounds("ozma-child-1-table-row-0").is_some());
    click(cx, "ozma-child-1-page-size");
    click(cx, "ozma-child-1-collapse");
    assert!(cx.debug_bounds("ozma-child-1-expand").is_some());
    assert!(cx.debug_bounds("ozma-child-1-page-size-5").is_some());
    click(cx, "ozma-child-1-expand");
    cx.simulate_keystrokes("alt-enter");
    cx.run_until_parked();
    assert!(cx.debug_bounds("ozma-child-1-expand").is_some());
    assert!(cx.debug_bounds("ozma-child-1-page-size-5").is_some());
    click(cx, "ozma-child-1-expand");
    escape(cx);
    assert!(cx.debug_bounds("ozma-child-1-collapse").is_some());
    assert!(cx.debug_bounds("ozma-child-1-page-size-5").is_none());
    escape(cx);
    assert!(cx.debug_bounds("ozma-child-1-expand").is_some());
    assert!(request.try_recv().unwrap().is_none());
}

#[gpui::test]
fn panel_escape_cancels_debounced_search_and_clears_local_drafts(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut child = open(&wb, cx, parent());
    sent(&mut child);
    let mut request = table_page(&wb, cx, &[11], 10, false);
    click(cx, "ozma-child-1-expand");
    for dirty in [false, true] {
        if dirty {
            type_in(cx, "ozma-child-1-value-0-0", "Draft");
        }
        click(cx, "ozma-child-1-input");
        cx.simulate_input("unmatched");
        cx.run_until_parked();
        assert!(cx.debug_bounds("ozma-child-1-table-row-0").is_none());
        escape(cx);
        cx.executor().advance_clock(std::time::Duration::from_secs(1));
        cx.run_until_parked();
        assert!(request.try_recv().unwrap().is_none());
        assert!(cx.debug_bounds("ozma-child-1-collapse").is_some());
        assert!(cx.debug_bounds("ozma-child-1-table-row-0").is_some());
        wb.update(cx, |wb, _| {
            let view = wb.ozma.as_ref().unwrap();
            assert!(view.grid_at(1).filter.is_empty() && view.input.input.value.is_empty());
            assert_eq!(view.model_at(1).unwrap().value(0, 0), if dirty { "Draft" } else { "Account" });
        });
    }
}

#[gpui::test]
fn panel_live_patch_hides_the_expanded_form_field_and_drops_its_page(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    wb.update_in(cx, |_, window, _| window.activate_window());
    cx.run_until_parked();
    let token = "01234567-89ab-4cde-8fab-000000000001";
    let mut data = parent();
    reply(&wb, cx, json!({"session":"related","open":true,"schema":"crm","routingKey":"01234567-89ab-4cde-8fab-000000000003"}));
    let Outcome::Pending(mut first) = reply(&wb, cx, json!({"session":"related","view":data,"pageToken":token})) else { panic!("missing reply") };
    assert_eq!(sent(&mut first)["target"]["name"], "tasks");
    let mut request = load(&wb, cx, project(10, "Child", Value::Null));
    click(cx, "ozma-child-1-expand");
    assert!(cx.debug_bounds("ozma-child-1-collapse").is_some());
    reply(&wb, cx, json!({"session":"related","realtime":{"online":true,"pages":[{"token":token,"kind":"patch"}]}}));
    cx.executor().advance_clock(std::time::Duration::from_millis(17));
    cx.run_until_parked();
    assert_eq!(sent(&mut request)["realtime"], token);
    data["result"]["rows"][0]["values"][2]["attributes"] = json!({"visible":0});
    let Outcome::Pending(mut next) = reply(&wb, cx, json!({
        "session":"related","view":data,"pageToken":"01234567-89ab-4cde-8fab-000000000002",
        "rowPatch":{"length":1,"base":token,"moves":[],"indices":[0]}
    })) else { panic!("missing next reply") };
    wb.update(cx, |wb, _| {
        let view = wb.ozma.as_ref().unwrap();
        assert!(view.expanded_scope().is_none() && view.model_at(1).is_none());
    });
    assert!(cx.debug_bounds("ozma-value-0-0").is_some());
    assert!(cx.debug_bounds("ozma-child-1-collapse").is_none());
    assert!(next.try_recv().unwrap().is_none());
}
