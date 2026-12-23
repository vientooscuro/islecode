//! Islands form and table geometry through the controls a user can actually interact with.
use super::*;
use gpui::{Bounds, Pixels, px, size};

#[track_caller]
fn bounds(cx: &mut VisualTestContext, id: &'static str) -> Bounds<Pixels> {
    cx.debug_bounds(id).unwrap_or_else(|| panic!("Missing {id}"))
}

#[gpui::test]
fn form_keeps_a_shared_value_column_when_labels_wrap_and_editing_starts(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut page = project(7, "First", Value::Null);
    page["result"]["attributes"]["max_width"] = json!(420);
    page["result"]["columnAttributes"] = json!([{"caption":"ID"},{"caption":"Current state of the project"},{"caption":"Notes"}]);
    let mut request = open(&wb, cx, page);
    let title = bounds(cx, "ozma-value-0-0");
    let state = bounds(cx, "ozma-value-0-1");
    let blank = bounds(cx, "ozma-value-0-2");
    let label = bounds(cx, "ozma-caption-0-1");
    assert_eq!((title.left(), title.right()), (state.left(), state.right()));
    assert_eq!((title.left(), title.right()), (blank.left(), blank.right()));
    assert!(label.size.height > px(18.) && label.right() < state.left());
    assert!(title.bottom() < state.top() && state.bottom() < blank.top());
    click(cx, "ozma-value-0-0");
    let input = bounds(cx, "ozma-input");
    assert_eq!((input.left(), input.right()), (title.left(), title.right()));
    assert!(request.try_recv().unwrap().is_none());
}

#[gpui::test]
fn empty_markdown_starts_compact_and_expands_on_edit(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut page = project(7, "", Value::Null);
    page["result"]["columnAttributes"][0] = json!({"text_type":"markdown"});
    let _request = open(&wb, cx, page);
    let preview = bounds(cx, "ozma-value-0-0");
    assert!(preview.size.height < px(180.) && preview.size.height >= px(115.), "{preview:?}");
    assert!(bounds(cx, "ozma-note-0-0-preview").bottom() < bounds(cx, "ozma-note-0-0-visual").top());
    click(cx, "ozma-value-0-0");
    cx.simulate_input("Draft");
    wb.read_with(cx, |wb, _| assert_eq!(wb.ozma.as_ref().unwrap().input.input.value, "Draft"));
}

#[gpui::test]
fn narrow_table_references_keep_the_aligned_edge_clear_for_the_link(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut request = open(
        &wb,
        cx,
        json!({
            "info":{"columns":[{"name":"agent","valueType":{"type":"int"},"punType":{"type":"string"},"mainField":{"field":{"fieldType":{"type":"reference"}}}}]},
            "result":{"attributes":{"type":"table","read_only":true},"columnAttributes":[{"text_align":"right","column_width":64,"link":{"ref":{"name":"agent"}}}],
                "rows":[{"values":[{"value":42,"pun":"Ada"}]}]}
        }),
    );
    let field = bounds(cx, "ozma-value-0-0");
    assert!(bounds(cx, "ozma-inspect-0-0").right() <= field.left());
    assert!(bounds(cx, "ozma-column-0").right() - field.right() <= px(4.));
    click(cx, "ozma-value-0-0");
    assert_eq!(sent(&mut request)["target"]["name"], "agent");
}

#[gpui::test]
fn table_distinguishes_missing_values_from_empty_strings_zero_and_false(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    cx.simulate_accessibility_activation();
    let _request = open(
        &wb,
        cx,
        json!({
            "info":{"columns":[{"name":"Missing","valueType":{"type":"string"}},{"name":"Blank","valueType":{"type":"string"}},
                {"name":"Count","valueType":{"type":"int"}},{"name":"Paid","valueType":{"type":"bool"}}]},
            "result":{"attributes":{"type":"table","read_only":true},"columnAttributes":[{},{},{},{}],
                "rows":[{"values":[{"value":null},{"value":""},{"value":0},{"value":false}]}]}
        }),
    );
    let tree = cx.update(|window, _| window.debug_a11y_tree_json()).unwrap();
    for label in ["Missing: –", "Blank: \"", "Count: 0", "Paid: No"] {
        assert!(tree.contains(label), "Missing accessible value {label}");
    }
}

#[gpui::test]
fn related_table_search_and_actions_share_a_line_and_wrap_inside_the_form(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut child = open(&wb, cx, project(1, "Parent", json!({"ref":{"name":"tasks"}})));
    assert_eq!(sent(&mut child)["target"]["name"], "tasks");
    let mut page = project(2, "Task", Value::Null);
    page["result"]["attributes"] = json!({"type":"table","create_link":{"name":"newtask"},"buttons":[{"caption":"Archive","ref":{"name":"archive"}}]});
    let _request = load(&wb, cx, page);
    let search = bounds(cx, "ozma-child-1-input");
    for id in ["ozma-child-1-actions", "ozma-child-1-create-link"] {
        let button = bounds(cx, id);
        assert!(
            (search.center().y - button.center().y).abs() < px(2.) && search.right() < button.left(),
            "{id} {search:?} {button:?}"
        );
    }
    cx.simulate_resize(size(px(375.), px(700.)));
    cx.run_until_parked();
    let entry = bounds(cx, "ozma-entry-0");
    let search = bounds(cx, "ozma-child-1-input");
    assert!(search.size.width >= px(110.));
    for id in ["ozma-child-1-actions", "ozma-child-1-create-link"] {
        let button = bounds(cx, id);
        assert!(
            !button.intersects(&search) && button.left() >= entry.left() && button.right() <= entry.right(),
            "{id} {entry:?} {button:?}"
        );
    }
}

#[gpui::test]
fn range_edge_selects_and_drags_beside_narrow_links_and_wide_decimals(cx: &mut gpui::TestAppContext) {
    use gpui::{Modifiers, MouseButton, point};
    let (wb, cx) = fixture(cx);
    let mut request = open(
        &wb,
        cx,
        json!({
            "info":{"columns":[{"name":"name","valueType":{"type":"string"}},{"name":"cost","valueType":{"type":"decimal"}},{"name":"code","valueType":{"type":"int"}}]},
            "result":{"attributes":{"type":"table","read_only":true},"columnAttributes":[{"column_width":64,"link":{"ref":{"name":"entry"}}},{"column_width":200},{"column_width":50}],
                "rows":[{"values":[{"value":"Ada"},{"value":12},{"value":1048}]}]}
        }),
    );
    let y = bounds(cx, "ozma-table-row-0").center().y;
    let left = point(bounds(cx, "ozma-column-0").left() + px(4.), y);
    let right = point(bounds(cx, "ozma-column-1").left() + px(4.), y);
    let minimum = point(bounds(cx, "ozma-column-2").left() + px(4.), y);
    for point in [right, left, minimum] {
        cx.simulate_click(point, Modifiers::none());
        cx.run_until_parked();
        assert!(cx.debug_bounds("ozma-inspector").is_none());
        assert!(request.try_recv().unwrap().is_none());
        wb.update_in(cx, |wb, w, _| assert_eq!(wb.ozma.as_ref().unwrap().focused_range_scope(w), Some(0)));
    }
    cx.simulate_mouse_down(minimum, MouseButton::Left, Modifiers::none());
    cx.simulate_mouse_move(left, MouseButton::Left, Modifiers::none());
    cx.simulate_mouse_up(left, MouseButton::Left, Modifiers::none());
    cx.simulate_keystrokes("cmd-c");
    cx.run_until_parked();
    assert_eq!(cx.read_from_clipboard().unwrap().text().unwrap(), "Ada\t12\t1048\n");
}

#[gpui::test]
fn reference_actions_fit_beside_the_inspector_in_a_narrow_cell(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut page = model::tests::response();
    page["permissions"]["crm.deals"]["columnFields"]["score"]["fieldType"] = json!({"type":"reference","entity":{"schema":"crm","name":"people"}});
    page["result"]["attributes"]["type"] = json!("table");
    page["result"]["columnAttributes"] = json!([{"column_width":64,"select_view":{"ref":{"name":"people"}},"link":{"ref":{"name":"person"}}},{},{},{}]);
    let mut request = open(&wb, cx, page);
    let cell = bounds(cx, "ozma-value-0-0");
    let inspect = bounds(cx, "ozma-inspect-0-0");
    let select = bounds(cx, "ozma-select-0-0");
    let link = bounds(cx, "ozma-link-0-0");
    assert!(!select.intersects(&link));
    for action in [select, link] {
        assert!(
            action.left() >= cell.left() && action.right() <= cell.right() && !action.intersects(&inspect),
            "{cell:?} {action:?} {inspect:?}"
        );
    }
    click(cx, "ozma-link-0-0");
    assert_eq!(sent(&mut request)["target"]["name"], "person");
}

#[gpui::test]
fn projected_labels_survive_boolean_and_null_rendering_without_disclosing_denied_values(cx: &mut gpui::TestAppContext) {
    for layout in ["table", "form"] {
        let (wb, cx) = fixture(cx);
        cx.simulate_accessibility_activation();
        let mut request = open(
            &wb,
            cx,
            json!({
                "info":{"columns":[
                    {"name":"Paid","valueType":{"type":"bool"},"access":{"select":false}},
                    {"name":"State","valueType":{"type":"bool"},"access":{"select":false}},
                    {"name":"Code","valueType":{"type":"string"},"access":{"select":false}},
                    {"name":"Choice","valueType":{"type":"bool"}},
                    {"name":"Next","valueType":{"type":"string"}}
                ]},
                "result":{"attributes":{"type":layout,"read_only":true,"block_sizes":[12]},
                    "columnAttributes":[{},{"placeholder":"Skip"},{},{},{}],
                    "rows":[{"values":[
                        {"value":false,"pun":"Restricted"},{"value":null,"pun":"Withheld"},{"value":"DoNotDisplay"},
                        {"value":true,"pun":"Approved"},{"value":null,"pun":"Pending"}
                    ]}]}
            }),
        );
        let tree = cx.update(|window, _| window.debug_a11y_tree_json()).unwrap();
        for (label, field) in [
            ("Paid: Restricted", "ozma-projected-0-0"),
            ("State: Withheld", "ozma-projected-0-1"),
            ("Code: Restricted Value", "ozma-projected-0-2"),
            ("Choice: Approved", "ozma-projected-0-3"),
            ("Next: Pending", "ozma-projected-0-4"),
        ] {
            assert!(tree.contains(label), "{layout} missing {label}");
            let text = bounds(cx, field);
            assert!(text.size.width > px(16.) && text.size.height > px(0.), "{layout} {field} not visible");
        }
        assert!(!tree.contains("Paid: No") && !tree.contains("DoNotDisplay") && !tree.contains("State: Skip"));
        for name in ["ozma-inspect-0-0", "ozma-inspect-0-1", "ozma-inspect-0-2"] {
            assert!(cx.debug_bounds(name).is_none());
        }
        if layout == "table" {
            click(cx, "ozma-value-0-0");
            cx.simulate_keystrokes("shift-right shift-right cmd-c");
            cx.run_until_parked();
            assert_eq!(cx.read_from_clipboard().unwrap().text().unwrap(), "\t\t\n");
        }
        assert!(request.try_recv().unwrap().is_none());
    }
}

#[gpui::test]
fn a_projected_null_keeps_the_form_note_toolbar_and_declared_height(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    cx.simulate_accessibility_activation();
    let mut page = project(7, "", Value::Null);
    page["result"]["columnAttributes"][0] = json!({"caption":"Note","text_type":"markdown","control_height":250});
    page["result"]["rows"][0]["values"][0] = json!({"value":null,"pun":"Awaiting input"});
    let _request = open(&wb, cx, page);
    assert!(cx.update(|window, _| window.debug_a11y_tree_json()).unwrap().contains("Note: Awaiting input"));
    assert_eq!(bounds(cx, "ozma-value-0-0").size.height, px(250.));
    assert!(cx.debug_bounds("ozma-note-0-0-bold").is_some());
}

#[gpui::test]
fn nontext_paste_preserves_a_plain_field_selection_and_redo(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut pending = open(&wb, cx, project(7, "First", Value::Null));
    click(cx, "ozma-value-0-0");
    wb.update_in(cx, |wb, window, cx| {
        wb.edit_ozma_input(|i| i.select_all(), cx);
        wb.edit_ozma_input(|i| i.insert(None, "Second"), cx);
        assert!(wb.input_text_command("undo", window, cx).is_some());
        let image = gpui::Image::from_bytes(gpui::ImageFormat::Png, Vec::new());
        cx.write_to_clipboard(gpui::ClipboardItem::new_image(&image));
        assert!(wb.input_text_command("editor.action.clipboardPasteAction", window, cx).is_some());
        assert_eq!(wb.ozma.as_ref().unwrap().input.input.selected_text(), "First");
        cx.write_to_clipboard(gpui::ClipboardItem::new_string("\r\n".into()));
        assert!(wb.input_text_command("editor.action.clipboardPasteAction", window, cx).is_some());
        assert_eq!(wb.ozma.as_ref().unwrap().input.input.selected_text(), "First");
        assert!(wb.input_text_command("redo", window, cx).is_some());
        assert_eq!(wb.ozma.as_ref().unwrap().input.input.value, "Second");
    });
    assert!(pending.try_recv().unwrap().is_none());
}

fn field(cx: &mut VisualTestContext, col: usize) -> (Bounds<Pixels>, Bounds<Pixels>) {
    const LABELS: [&str; 4] = ["ozma-caption-0-0", "ozma-caption-0-1", "ozma-caption-0-2", "ozma-caption-0-3"];
    const VALUES: [&str; 4] = ["ozma-value-0-0", "ozma-value-0-1", "ozma-value-0-2", "ozma-value-0-3"];
    (bounds(cx, LABELS[col]), bounds(cx, VALUES[col]))
}

fn people(attributes: Value) -> Value {
    let mut page = model::records::tests::writable();
    let string = json!({"fieldType":{"type":"string"},"access":{"insert":true,"update":true},"isNullable":true});
    let required = page["permissions"]["crm.deals"]["columnFields"]["title"].clone();
    let entity = page["info"]["mainEntity"]["entity"].clone();
    page["result"]["attributes"] = attributes;
    page["info"]["columns"] = json!([]);
    page["result"]["columnAttributes"] = json!([]);
    for (name, caption, block) in [("a", "Surname", 0), ("b", "Name", 0), ("c", "A long caption with several words that has to wrap", 1), ("d", "Role", 1)] {
        let field = if name == "b" { &required } else { &string };
        page["info"]["columns"].as_array_mut().unwrap().push(json!({"name":name,"mainField":{"name":name,"field":field}}));
        page["result"]["columnAttributes"].as_array_mut().unwrap().push(json!({"caption":caption,"form_block":block}));
        page["info"]["domains"]["1"][name] = json!({"ref":{"entity":entity,"name":name},"field":field,"idColumn":1});
        page["permissions"]["crm.deals"]["columnFields"][name] = field.clone();
    }
    page["result"]["rows"] = json!([{"mainId":7,"domainId":1,"entityIds":{"1":{"id":7}},"values":[{"value":"Ada"},{"value":"Grace"},{},{}]}]);
    page
}

#[gpui::test]
fn form_blocks_fill_the_page_and_labels_change_sides_together(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    cx.simulate_resize(size(px(1600.), px(800.)));
    let _idle = open(&wb, cx, people(json!({"type":"form","title":"","block_sizes":[4,3,5]})));
    cx.run_until_parked();
    let (page, title) = (bounds(cx, "ozma-body"), bounds(cx, "ozma-title"));
    assert!(title.size.width > px(10.), "an empty title falls back to the name of the view");
    let last = bounds(cx, "ozma-value-0-2");
    assert!(page.right() - last.right() < px(32.), "the hidden third block leaves no gap: {page:?} {last:?}");
    for col in [0, 1, 2, 3] {
        let (label, value) = field(cx, col);
        assert!(label.right() <= value.left() && (label.top() - value.top()).abs() < px(8.), "{label:?} {value:?}");
    }
    cx.simulate_resize(size(px(420.), px(800.)));
    cx.run_until_parked();
    for col in [0, 1] {
        let (label, value) = field(cx, col);
        assert!(label.bottom() <= value.top() && label.left() == value.left(), "{label:?} {value:?}");
    }
    assert!(bounds(cx, "ozma-caption-0-2").top() > bounds(cx, "ozma-value-0-1").bottom(), "narrow blocks stack");
}

#[gpui::test]
fn tab_commits_a_field_and_types_into_the_next_one_without_moving_the_form(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let _idle = open(&wb, cx, people(json!({"type":"form","block_sizes":[12]})));
    let place = bounds(cx, "ozma-caption-0-3");
    click(cx, "ozma-value-0-0");
    assert_eq!(bounds(cx, "ozma-caption-0-3"), place);
    cx.simulate_input("Lovelace");
    cx.simulate_keystrokes("tab");
    cx.simulate_input("Hopper");
    cx.simulate_keystrokes("shift-tab");
    cx.simulate_input("Byron");
    cx.simulate_keystrokes("enter");
    cx.run_until_parked();
    wb.update_in(cx, |wb, window, _| {
        let view = wb.ozma.as_ref().unwrap();
        let model = view.model_at(0).unwrap();
        assert_eq!([model.value(0, 0), model.value(0, 1)], ["Byron", "Hopper"]);
        assert!(view.field_focus.is_focused(window), "Enter leaves the keyboard on the field");
    });
}

#[gpui::test]
fn a_refused_save_explains_itself_beside_the_empty_field(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut page = people(json!({"type":"form","block_sizes":[12]}));
    page["result"]["rows"] = json!([]);
    let mut request = open(&wb, cx, page);
    click(cx, "ozma-new");
    assert!(cx.debug_bounds("ozma-hint-0-1").is_none());
    click(cx, "ozma-save");
    assert!(request.try_recv().unwrap().is_none());
    assert!(bounds(cx, "ozma-hint-0-1").top() >= bounds(cx, "ozma-value-0-1").bottom());
    assert!(cx.debug_bounds("ozma-hint-0-0").is_none());
    type_in(cx, "ozma-value-0-1", "Grace");
    assert!(cx.debug_bounds("ozma-hint-0-1").is_none());
}
