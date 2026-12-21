//! Table.vue applyClipboardToSelectedCells, pasteManyCellsToSelectedCell and clearSelectedCells.
use super::*;
use gpui::ClipboardItem;

fn field(data: &mut Value, kind: Value, nullable: bool) {
    let title = &mut data["permissions"]["crm.deals"]["columnFields"]["title"];
    title["isNullable"] = nullable.into();
    title["fieldType"] = kind;
    let title = title.clone();
    data["info"]["domains"]["1"]["caption"]["field"] = title.clone();
    data["info"]["columns"][0]["mainField"]["field"] = title;
}

fn put(cx: &mut VisualTestContext, text: &str) {
    cx.update(|_, cx| cx.write_to_clipboard(ClipboardItem::new_string(text.into())));
}

fn rejected(wb: &Entity<Workbench>, cx: &mut VisualTestContext) {
    wb.update(cx, |wb, _| {
        let view = wb.ozma.as_mut().unwrap();
        assert!(!view.dirty());
        assert!(!view.status.is_empty());
        view.status.clear();
    });
}

#[gpui::test]
fn paste_fill_cut_and_discard_change_only_the_local_draft(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut data = page(3);
    field(&mut data, json!({"type":"string"}), true);
    let mut request = open(&wb, cx, data);
    select_first(cx);
    put(cx, "Проект А\r\n\"A\t\"\"B\"\"\nC\"\r\n");
    cx.simulate_keystrokes("cmd-v");
    wb.update(cx, |wb, _| {
        let model = wb.ozma.as_ref().unwrap().model.as_ref().unwrap();
        assert_eq!(model.value(0, 0), "Проект А");
        assert_eq!(model.value(1, 0), "A\t\"B\"\nC");
        assert_eq!(model.operations().len(), 2);
    });
    select_first(cx);
    cx.simulate_keystrokes("shift-down");
    put(cx, " New ");
    wb.update_in(cx, |wb, w, cx| wb.execute_command("editor.action.clipboardPasteAction", vec![], w, cx));
    cx.run_until_parked();
    cx.simulate_keystrokes("ctrl-x");
    assert_eq!(clipboard(cx), " New \n New \n");
    wb.update(cx, |wb, cx| {
        let model = wb.ozma.as_ref().unwrap().model.as_ref().unwrap();
        assert!(model.value(0, 0).is_null() && model.value(1, 0).is_null());
        assert_eq!(model.value(2, 0), "Deal 2");
        wb.discard_ozma(cx);
        let view = wb.ozma.as_ref().unwrap();
        assert!(!view.dirty());
        assert_eq!(view.model.as_ref().unwrap().value(0, 0), "Deal 0");
    });
    assert!(request.try_recv().unwrap().is_none());
}

#[gpui::test]
fn blocked_last_cell_preserves_labels_blank_clipboard_and_prior_edits(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut data = page(3);
    data["result"]["rows"][1]["values"][0]["attributes"] = json!({"visible":false});
    let mut request = open(&wb, cx, data);
    wb.update(cx, |wb, _| {
        let model = wb.ozma.as_mut().unwrap().model.as_mut().unwrap();
        model.blank = true;
        model.set_label(0, 0, "Keep".into());
    });
    select_first(cx);
    for text in ["First\nHidden\n", "First\tComputed", "One\nTwo\nThree\nFour\n", "\"Unclosed"] {
        put(cx, text);
        cx.simulate_keystrokes("cmd-v");
        rejected(&wb, cx);
    }
    put(cx, &"x".repeat(4 * 1024 * 1024 + 1));
    cx.simulate_keystrokes("cmd-v");
    rejected(&wb, cx);
    put(cx, "Previous clipboard");
    cx.simulate_keystrokes("cmd-x");
    rejected(&wb, cx);
    assert_eq!(clipboard(cx), "Previous clipboard");
    wb.update(cx, |wb, _| {
        let model = wb.ozma.as_ref().unwrap().model.as_ref().unwrap();
        assert!(model.blank);
        assert_eq!(model.inspection_text(0, 0).as_deref(), Some("Keep"));
    });
    put(cx, "Draft");
    cx.simulate_keystrokes("cmd-v");
    select_first(cx);
    cx.simulate_keystrokes("shift-right delete");
    wb.update(cx, |wb, _| {
        let view = wb.ozma.as_ref().unwrap();
        assert!(!view.status.is_empty());
        assert_eq!(view.model.as_ref().unwrap().value(0, 0), "Draft");
    });
    assert!(request.try_recv().unwrap().is_none());
}

#[gpui::test]
fn joined_bindings_reject_conflicts_and_required_nulls_before_writing(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut data = page(2);
    data["result"]["rows"][1]["entityIds"]["1"]["id"] = 1.into();
    data["result"]["rows"][1]["values"][0]["value"] = json!("Deal 0");
    let _request = open(&wb, cx, data);
    select_first(cx);
    for text in ["A\nB\n", "A\n\n"] {
        put(cx, text);
        cx.simulate_keystrokes("ctrl-v");
        rejected(&wb, cx);
    }
    put(cx, "Both\nBoth\n");
    cx.simulate_keystrokes("ctrl-v");
    wb.update(cx, |wb, _| {
        let model = wb.ozma.as_ref().unwrap().model.as_ref().unwrap();
        assert_eq!(model.value(0, 0), "Both");
        assert_eq!(model.value(1, 0), "Both");
        assert_eq!(model.operations().len(), 1);
    });
}

#[gpui::test]
fn typed_paste_and_backspace_apply_to_the_child_in_visual_order(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut child = open(&wb, cx, project(9, "Parent", json!({"ref":{"name":"tasks"}})));
    sent(&mut child);
    let mut data = model::tests::response();
    data["result"]["attributes"] = json!({"type":"table"});
    data["result"]["columnAttributes"] = json!([{}, {"fixed":true,"allow_signed_grouped_number":true}, {"visible":false}, {}]);
    let mut request = load(&wb, cx, data);
    // The numeric field's inspector is at the left edge.
    let column = cx.debug_bounds("ozma-child-1-column-1").unwrap();
    let row = cx.debug_bounds("ozma-child-1-table-row-0").unwrap();
    cx.simulate_click(point(column.right() - px(4.), row.center().y), Modifiers::none());
    cx.simulate_keystrokes("cmd-c");
    assert_eq!(clipboard(cx), "2\n");
    put(cx, "27\tinvalid");
    cx.simulate_keystrokes("cmd-v");
    rejected(&wb, cx);
    put(cx, "12 34\t31");
    cx.simulate_keystrokes("cmd-v");
    rejected(&wb, cx);
    put(cx, "+1\u{202f}234\t31\n");
    cx.simulate_keystrokes("cmd-v");
    wb.update(cx, |wb, _| {
        let view = wb.ozma.as_ref().unwrap();
        let model = view.model_at(1).unwrap();
        assert!(!view.model.as_ref().unwrap().dirty());
        assert_eq!((model.value(0, 1), model.value(0, 0)), (&json!(1234), &json!(31)));
    });
    cx.simulate_keystrokes("backspace");
    wb.update(cx, |wb, _| {
        let model = wb.ozma.as_ref().unwrap().model_at(1).unwrap();
        assert!(model.value(0, 0).is_null() && model.value(0, 1).is_null());
    });
    assert!(request.try_recv().unwrap().is_none());
}

#[gpui::test]
fn references_need_trusted_matching_text_and_target_even_after_cut(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut data = page(3);
    field(&mut data, json!({"type":"reference","entity":{"schema":"crm","name":"people"}}), true);
    for row in 0..3 {
        data["result"]["rows"][row]["values"][0] = json!({"value":40+row,"pun":format!("Person {row}")});
    }
    let mut request = open(&wb, cx, data);
    select_first(cx);
    cx.simulate_keystrokes("cmd-c");
    let item = cx.read_from_clipboard().unwrap();
    assert_eq!(item.text().as_deref(), Some("Person 0\n"));
    let metadata: Value = serde_json::from_str(item.metadata().expect("missing reference metadata")).unwrap();
    cx.simulate_keystrokes("down");
    put(cx, "40");
    cx.simulate_keystrokes("cmd-v");
    rejected(&wb, cx);
    cx.update(|_, cx| cx.write_to_clipboard(ClipboardItem::new_string_with_json_metadata("Changed\n".into(), metadata)));
    cx.simulate_keystrokes("cmd-v");
    rejected(&wb, cx);
    cx.update(|_, cx| cx.write_to_clipboard(item));
    for schema in ["other", " crm"] {
        wb.update(cx, |wb, _| {
            wb.ozma.as_mut().unwrap().model.as_mut().unwrap().rows[1][0].kind["entity"]["schema"] = schema.into();
        });
        cx.simulate_keystrokes("cmd-v");
        rejected(&wb, cx);
    }
    cx.simulate_keystrokes("up cmd-x down down cmd-v");
    wb.update(cx, |wb, _| {
        let model = wb.ozma.as_ref().unwrap().model.as_ref().unwrap();
        assert!(model.value(0, 0).is_null());
        assert_eq!(model.value(1, 0), 41);
        assert_eq!(model.value(2, 0), 40);
        assert_eq!(model.inspection_text(2, 0).as_deref(), Some("Person 0"));
    });
    assert!(request.try_recv().unwrap().is_none());
}

#[gpui::test]
fn cutting_reference_tags_cannot_lose_ids_that_plain_text_cannot_restore(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut data = page(1);
    field(&mut data, json!({"type":"array","subtype":{"type":"reference","entity":{"schema":"crm","name":"people"}}}), true);
    data["result"]["rows"][0]["values"][0] = json!({"value":[21,22],"pun":["One","Two"]});
    let _request = open(&wb, cx, data);
    select_first(cx);
    cx.simulate_keystrokes("cmd-c");
    assert_eq!(clipboard(cx), "\"One\nTwo\"\n");
    put(cx, "Keep");
    cx.simulate_keystrokes("cmd-x");
    rejected(&wb, cx);
    assert_eq!(clipboard(cx), "Keep");
}

#[gpui::test]
fn reference_metadata_cannot_cross_constraints_or_an_access_change(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut data = page(2);
    field(&mut data, json!({"type":"reference","entity":{"schema":"crm","name":"people"}}), true);
    for row in 0..2 {
        data["result"]["rows"][row]["values"][0] = json!({
            "value":row+10,"pun":format!("Person {row}"),
            "attributes":{"options_view":{"ref":{"name":"people"},"args":{"group":row}}}
        });
    }
    let _request = open(&wb, cx, data);
    select_first(cx);
    cx.simulate_keystrokes("cmd-c down cmd-v");
    rejected(&wb, cx);
    wb.update(cx, |wb, cx| {
        let view = wb.ozma.as_mut().unwrap();
        assert!(view.copied_refs.is_some());
        view.invalidate(&json!({"generation":1,"reason":"access"}), cx);
        assert!(view.copied_refs.is_none() && view.range_focus().is_none());
    });
}
