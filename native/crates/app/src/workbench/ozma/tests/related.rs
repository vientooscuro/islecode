use super::*;
use gpui::{Entity, VisualTestContext};

type Request = oneshot::Receiver<Result<Value, Value>>;

fn project(id: i64, name: &str, related: Value) -> Value {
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

fn reply(wb: &Entity<Workbench>, cx: &mut VisualTestContext, data: Value) -> Outcome {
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

fn open(wb: &Entity<Workbench>, cx: &mut VisualTestContext, page: Value) -> Request {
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
        let row_actions = &wb.ozma.as_ref().unwrap().model_at(0).unwrap().row_actions[0];
        assert_eq!(row_actions.len(), 1);
        assert_eq!(row_actions[0].name, "archive");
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
fn child_table_edits_share_save_failure_and_discard_with_parent(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut request = open(&wb, cx, project(7, "Parent", json!({"ref":{"name":"tasks"}})));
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
    let mut page = project(7, "Parent", json!({"ref":{"name":"card"}}));
    page["result"]["attributes"]["buttons"] = json!([{"action":{"schema":"crm","name":"finish"}}]);
    let mut request = open(&wb, cx, page);
    assert_eq!(sent(&mut request)["target"]["args"]["id"], 7);
    let mut save = load(&wb, cx, project(7, "Parent", Value::Null));
    type_in(cx, "ozma-child-1-value-0-0", "Latest");
    wb.update(cx, |wb, _| {
        let v = wb.ozma.as_mut().unwrap();
        assert_eq!(v.model_at(0).unwrap().value(0, 0), "Latest");
        v.submit(Some(v.model_at(0).unwrap().actions[0].clone()));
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
    let markup = markup::Markup::pending(&model).pop().unwrap();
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
    let mut request = open(&wb, cx, project(9, "Parent", json!({"name":"child"})));
    sent(&mut request);
    let Outcome::Pending(mut more) = reply(&wb, cx, json!({"session":"related","view":project(22,"A",Value::Null),"more":true})) else {
        panic!()
    };
    click(cx, "ozma-child-1-next");
    assert_eq!(sent(&mut more)["target"]["name"], "child");
    let Outcome::Pending(mut retry) = reply(&wb, cx, json!({"session":"related","error":"Page unavailable"})) else {
        panic!()
    };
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
    let second = parent["result"]["rows"][0].clone();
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
