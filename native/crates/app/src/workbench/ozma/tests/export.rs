//! The destination and file bytes stay in the extension. A successful save is never repeated.
use super::*;

fn choose_export(cx: &mut VisualTestContext) {
    click(cx, "ozma-actions");
    cx.simulate_keystrokes("down enter");
    cx.run_until_parked();
}

fn file_allowed(wb: &Entity<Workbench>, cx: &mut VisualTestContext) -> bool {
    matches!(reply(wb, cx, json!({"session":"related","checkFile":true})), Outcome::Ready(Ok(Value::Bool(true))))
}

#[gpui::test]
fn export_keeps_the_current_query_and_stable_join_identity_until_the_tab_closes(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut page = project(7, "Deal", Value::Null);
    page["result"]["attributes"] = json!({"type":"table","export_to_csv":true,"title":"Orders"});
    page["result"]["columnAttributes"][2] = json!({"entry_id":true});
    page["result"]["rows"][0]["values"][2] = json!({"value":"first"});
    let mut second = page["result"]["rows"][0].clone();
    second["values"][2]["value"] = json!("second");
    page["result"]["rows"].as_array_mut().unwrap().push(second);
    let target = json!({"schema":"crm","name":"list","args":{"open":true}});
    reply(&wb, cx, json!({"session":"related","open":true,"schema":"crm","args":target["args"],"target":target}));
    let mut request = load(&wb, cx, page);
    assert!(!file_allowed(&wb, cx));
    choose_export(cx);
    let op = sent(&mut request);
    assert_eq!(op["type"], "export");
    assert_eq!(op["format"], "csv");
    assert_eq!(op["args"], target["args"]);
    assert_eq!(op["target"], target);
    assert_eq!(op["filename"], "Orders.csv");
    assert!(op.get("selection").is_none());
    assert!(file_allowed(&wb, cx));
    let Outcome::Pending(mut request) = reply(&wb, cx, json!({"session":"related","exported":false})) else { panic!() };
    assert!(!file_allowed(&wb, cx));
    click(cx, "ozma-check-1");
    choose_export(cx);
    let op = sent(&mut request);
    assert_eq!(op["selection"], json!({"main":{"schema":"crm","name":"deals"},"entry":"computed","rows":[[7,"second"]]}));
    assert!(file_allowed(&wb, cx));
    wb.update(cx, |wb, cx| {
        wb.editors.close(0);
        wb.editors_changed(cx);
    });
    assert!(!file_allowed(&wb, cx));
}

fn document_form() -> Value {
    let mut page = project(7, "Deal", Value::Null);
    page["result"]["attributes"]["buttons"] = json!([{
        "display":"desktop","name":"Invoice","document_template":{"schema":"crm","name":"invoice"},
        "filename":"Report.odt","args":{"id":7}
    }]);
    page
}

#[gpui::test]
fn a_document_waits_for_a_confirmed_commit_and_cancel_still_reloads_once(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut request = open(&wb, cx, document_form());
    type_in(cx, "ozma-value-0-0", "Updated");
    click(cx, "ozma-panel-0");
    assert_eq!(sent(&mut request)["type"], "save");
    assert!(!file_allowed(&wb, cx));
    let Outcome::Pending(mut retry) = reply(&wb, cx, json!({"session":"related","error":"Check the title."})) else { panic!() };
    assert!(retry.try_recv().unwrap().is_none());
    assert!(wb.read_with(cx, |wb, _| wb.ozma.as_ref().unwrap().dirty()));
    click(cx, "ozma-panel-0");
    assert_eq!(sent(&mut retry)["type"], "save");
    let Outcome::Ready(Ok(export)) = reply(&wb, cx, json!({"session":"related","results":[{"type":"update","id":7}]})) else { panic!() };
    assert_eq!(export, json!({"type":"export","format":"document","document_template":{"schema":"crm","name":"invoice"},
        "args":{"id":7},"filename":"Report.odt"}));
    assert!(file_allowed(&wb, cx));
    let Outcome::Ready(Ok(op)) = reply(&wb, cx, json!({"session":"related","exported":false})) else { panic!() };
    assert_eq!(op["type"], "load");
    assert!(!file_allowed(&wb, cx));
    let mut next = load(&wb, cx, document_form());
    assert!(next.try_recv().unwrap().is_none());
}

#[gpui::test]
fn a_clean_document_needs_an_explicit_click_and_revocation_cancels_its_file(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let page = document_form();
    let mut request = open(&wb, cx, page.clone());
    let link = page["result"]["attributes"]["buttons"][0].clone();
    wb.update_in(cx, |wb, w, cx| wb.ozma_link_at(0, link, None, w, cx));
    assert!(request.try_recv().unwrap().is_none());
    assert!(!file_allowed(&wb, cx));
    click(cx, "ozma-panel-0");
    assert_eq!(sent(&mut request)["format"], "document");
    assert!(file_allowed(&wb, cx));
    reply(&wb, cx, json!({"session":"related","invalidate":{"generation":1,"reason":"access"}}));
    assert!(!file_allowed(&wb, cx));
    let Outcome::Pending(mut next) = reply(&wb, cx, json!({"session":"related","exported":true})) else { panic!() };
    assert!(next.try_recv().unwrap().is_none());
    wb.update(cx, |wb, _| {
        let view = wb.ozma.as_ref().unwrap();
        assert!(view.model.is_none());
        assert_eq!(view.status, "Access changed. Reload to check permissions.");
    });
}

#[gpui::test]
fn a_live_patch_queued_during_the_save_dialog_keeps_its_receipt(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    wb.update_in(cx, |_, w, _| w.activate_window());
    cx.run_until_parked();
    let token = "01234567-89ab-4cde-8fab-000000000001";
    let routing_key = "01234567-89ab-4cde-8fab-000000000002";
    reply(&wb, cx, json!({"session":"related","open":true,"schema":"crm","routingKey":routing_key}));
    let mut page = project(7, "Original", Value::Null);
    page["result"]["attributes"] = json!({"type":"table","export_to_csv":true});
    let Outcome::Pending(mut request) = reply(&wb, cx, json!({"session":"related","view":page,"pageToken":token})) else { panic!() };
    choose_export(cx);
    assert_eq!(sent(&mut request)["format"], "csv");
    reply(&wb, cx, json!({"session":"related","realtime":{"online":true,"pages":[{"token":token,"kind":"patch"}]}}));
    assert!(file_allowed(&wb, cx));
    let Outcome::Pending(mut next) = reply(&wb, cx, json!({"session":"related","exported":false})) else { panic!() };
    cx.executor().advance_clock(std::time::Duration::from_millis(400));
    cx.run_until_parked();
    assert_eq!(sent(&mut next)["realtime"], token);
}

#[gpui::test]
fn csv_preserves_check_order_and_select_all_uses_sorted_rows(cx: &mut gpui::TestAppContext) {
    let scenarios: &[&[&str]] = &[
        &["ozma-check-1", "ozma-check-0"],
        &["ozma-check-1", "ozma-check-all"],
        &["ozma-column-0", "ozma-column-0", "ozma-check-all"],
    ];
    for &checks in scenarios {
        let (wb, cx) = fixture(cx);
        let mut page = project(7, "A", Value::Null);
        page["result"]["attributes"] = json!({"type":"table","export_to_csv":true});
        page["result"]["rows"].as_array_mut().unwrap().push(project(9, "B", Value::Null)["result"]["rows"][0].take());
        let mut request = open(&wb, cx, page);
        for &selector in checks {
            click(cx, selector);
        }
        choose_export(cx);
        assert_eq!(sent(&mut request)["selection"]["rows"], json!([[9,null],[7,null]]));
    }
}

#[gpui::test]
fn csv_allows_unique_subentities_but_rejects_repeated_ids(cx: &mut gpui::TestAppContext) {
    for repeated in [false, true] {
        let (wb, cx) = fixture(cx);
        let mut page = project(7, "Deal", Value::Null);
        page["result"]["attributes"] = json!({"type":"table","export_to_csv":true});
        if repeated {
            let row = page["result"]["rows"][0].clone();
            page["result"]["rows"].as_array_mut().unwrap().push(row);
        }
        page["result"]["rows"][0]["mainSubEntity"] = json!({"schema":"crm","name":"retail"});
        let mut request = open(&wb, cx, page);
        click(cx, "ozma-check-0");
        assert!(cx.debug_bounds("ozma-remove-selected").is_none());
        choose_export(cx);
        if repeated {
            assert!(request.try_recv().unwrap().is_none());
            assert!(!file_allowed(&wb, cx));
        } else {
            assert_eq!(sent(&mut request)["selection"]["rows"], json!([[7,null]]));
        }
    }
}

#[gpui::test]
fn csv_in_read_only_child_does_not_enable_mutations(cx: &mut gpui::TestAppContext) {
    for disabled in [true, false] {
        let (wb, cx) = fixture(cx);
        let mut page = project(7, "Parent", json!({"name":"tasks"}));
        page["result"]["columnAttributes"][2] = json!({"control":"user_view","read_only":true,"soft_disabled":disabled});
        let mut first = open(&wb, cx, page);
        sent(&mut first);
        let mut child = project(11, "Task", Value::Null);
        child["result"]["attributes"] = json!({"type":"table","export_to_csv":true,"buttons":[
            {"display":"desktop","name":"Close","action":{"schema":"crm","name":"close"}}
        ]});
        let mut request = load(&wb, cx, child);
        assert!(cx.debug_bounds("ozma-child-1-panel-0").is_none());
        assert_eq!(cx.debug_bounds("ozma-child-1-actions").is_some(), !disabled);
        if !disabled {
            click(cx, "ozma-child-1-check-0");
            assert!(cx.debug_bounds("ozma-child-1-delete-selected").is_none());
            click(cx, "ozma-child-1-actions");
            cx.simulate_keystrokes("down enter");
            cx.run_until_parked();
            let op = sent(&mut request);
            assert_eq!(op["target"]["name"], "tasks");
            assert_eq!(op["selection"]["rows"], json!([[11,null]]));
        }
    }
}

#[test]
fn csv_permission_uses_the_original_view_attributes() {
    let mut page = project(7, "A", Value::Null);
    page["info"]["arguments"] = json!([{"name":"mode","argType":{"type":"string"}}]);
    for allowed in [false, true] {
        page["result"]["attributes"] = json!({"type":"form","form_mode_argument":"mode","export_to_csv":allowed,
            "form_mode_overrides":{"review":{"export_to_csv":!allowed}}});
        let model = Model::parse_with_args(&page, &json!({"mode":"review"})).unwrap();
        assert_eq!(model.offers_csv(), allowed);
    }
}
