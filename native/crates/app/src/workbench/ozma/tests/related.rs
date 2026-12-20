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
    click(cx, "ozma-format-bold");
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
