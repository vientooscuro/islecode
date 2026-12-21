//! OzmaCRM Table.vue columns, TableRow.vue technical cells and TableCell.vue content.
use super::*;
use gpui::{Entity, VisualTestContext, px};

fn table() -> Value {
    let mut page = model::records::tests::writable();
    page["result"]["rows"] = json!([{
        "mainId":42,"domainId":1,"entityIds":{"1":{"id":7}},
        "values":[{"value":"Alpha"},{"value":"new"},{"value":"Other"}]
    }]);
    page
}

fn load(wb: &Entity<Workbench>, cx: &mut VisualTestContext, page: Value) -> oneshot::Receiver<Result<Value, Value>> {
    let Outcome::Pending(request) = wb.update_in(cx, |wb, window, cx| {
        if wb.ozma.as_ref().is_none() {
            wb.execute_command("_isle.ozma.userView", vec![json!({"session":"grid","open":true,"schema":"crm"})], window, cx);
        }
        wb.execute_command("_isle.ozma.userView", vec![json!({"session":"grid","view":page})], window, cx)
    }) else {
        panic!("missing request channel")
    };
    cx.run_until_parked();
    request
}

#[test]
fn column_visibility_distinguishes_missing_from_null_and_ignores_cell_overrides() {
    let mut page = table();
    page["result"]["rows"][0]["values"][0]["attributes"] = json!({"visible":false});
    page["result"]["rows"][0]["values"][2]["attributes"] = json!({"visible":true});
    for (value, visible) in [
        (Value::Null, false), (json!(false), false), (json!(0), false), (json!(""), false),
        (json!("false"), true), (json!([]), true), (json!({}), true), (json!(1), true),
    ] {
        page["result"]["columnAttributes"][2] = json!({"visible":value});
        let model = Model::parse(&page).unwrap();
        let mut grid = Grid::default();
        grid.reset(&model);
        grid.local_filter = true;
        grid.filter = "other".into();
        grid.refresh(&model);
        assert_eq!(!grid.rows.is_empty(), visible, "visible = {value}");
        grid.filter = "alpha".into();
        grid.refresh(&model);
        assert_eq!(grid.rows, [0]);
    }
}

#[gpui::test]
fn column_projection_is_shared_by_the_header_and_chooser(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut page = table();
    page["result"]["attributes"] = json!({"type":"table","visible":false,"column_width":"127","editorial_required_columns":["computed"]});
    page["result"]["columnAttributes"] = json!([{"visible":"yes","column_fixed":true},{},{"visible":null,"fixed":true}]);
    page["result"]["rows"][0]["values"][0]["attributes"] = json!({"visible":false});
    let _pending = load(&wb, cx, page);
    assert!(cx.debug_bounds("ozma-column-2").is_none());
    assert!(cx.debug_bounds("ozma-column-1").is_none());
    assert_eq!(cx.debug_bounds("ozma-column-0").unwrap().size.width, px(127.));
    assert!(cx.debug_bounds("ozma-value-0-0").is_some());
    click(cx, "ozma-columns");
    assert!(cx.debug_bounds("ozma-visible-0").is_some());
    assert!(cx.debug_bounds("ozma-visible-1").is_none());
    assert!(cx.debug_bounds("ozma-visible-2").is_none());
}

#[test]
fn array_puns_are_searchable_as_text_while_ids_stay_structured() {
    let mut page = table();
    page["info"]["columns"][2]["valueType"] = json!({"type":"array","subtype":{"type":"reference","entity":{"schema":"crm","name":"people"}}});
    page["result"]["columnAttributes"][2] = json!({"column_fit_content":true});
    page["result"]["rows"][0]["values"][2] = json!({"value":[2,3],"pun":["One","Two"]});
    let mut model = Model::parse(&page).unwrap();
    assert_eq!(model.rows[0][2].display, "One,Two");
    assert_eq!(model.value(0, 2), &json!([2,3]));
    assert_eq!(model.array_label(0, 2, &json!(2)), "One");
    assert_eq!(model.array_label(0, 2, &json!(3)), "Two");
    assert!(model.first_labels("crm").is_none());

    let mut second = page["result"]["rows"][0].clone();
    second["values"][2] = json!({"value":[3,4,5],"pun":[null,"West, Area"]});
    page["result"]["rows"].as_array_mut().unwrap().push(second);
    let mut model = Model::parse(&page).unwrap();
    let batch = model.first_labels("crm").unwrap();
    assert_eq!(batch.request()["ids"], json!([3,5]));
    let before = model.rows[0][2].fitted_width;
    batch.apply(&mut model, &json!({"options":[{"id":3,"label":"Three"}]}));
    assert!(!model.labels_pending());
    assert_eq!(model.array_label(0, 2, &model.value(0, 2)[1]), "Three");
    assert_eq!(model.array_label(1, 2, &json!(3)), "Three");
    assert_eq!(model.array_label(1, 2, &json!(4)), "West, Area");
    assert_eq!(model.array_label(1, 2, &json!(5)), "5");
    assert_eq!(model.rows[0][2].display, "One,Three");
    assert_eq!(model.rows[1][2].display, "Three,West, Area,5");
    assert!(model.rows[0][2].fitted_width > before);
    let mut grid = Grid::default();
    grid.reset(&model);
    grid.local_filter = true;
    grid.filter = "three".into();
    grid.refresh(&model);
    assert_eq!(grid.rows, [0, 1]);
    grid.filter = "two".into();
    grid.refresh(&model);
    assert!(grid.rows.is_empty());
}

#[test]
fn hidden_table_controls_do_not_queue_background_requests() {
    let mut page = table();
    page["info"]["columns"][2]["valueType"] = json!({"type":"array","subtype":{"type":"reference","entity":{"schema":"crm","name":"people"}}});
    page["result"]["columnAttributes"][0] = json!({"visible":null,"control":"iframe","iframe_markup_name":"preview"});
    page["result"]["columnAttributes"][2] = json!({"visible":0});
    page["result"]["rows"][0]["values"][2] = json!({"value":[7],"attributes":{"visible":true}});
    let mut model = Model::parse(&page).unwrap();
    assert!(markup::Markup::pending(&mut model).is_empty());
    assert!(model.first_labels("crm").is_none());
    page["result"]["columnAttributes"][2] = json!({"control":"iframe","iframe_markup_name":"preview"});
    assert!(Model::parse(&page).unwrap().first_labels("crm").is_none());
}

#[gpui::test]
fn read_only_related_grid_separates_row_links_from_selection_and_hidden_views(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut parent = table();
    parent["result"]["attributes"] = json!({"type":"form"});
    parent["result"]["columnAttributes"][2] = json!({"control":"user_view","read_only":true});
    parent["result"]["rows"][0]["values"][2]["value"] = json!({"ref":{"name":"related"}});
    let mut open = load(&wb, cx, parent);
    assert_eq!(open.try_recv().unwrap().unwrap().unwrap()["target"]["name"], "related");
    let mut child = table();
    child["result"]["columnAttributes"][0] = json!({"row_link":{"ref":{"name":"card"}}});
    child["result"]["columnAttributes"][2] = json!({"visible":null,"control":"user_view"});
    child["result"]["rows"][0]["values"][2]["value"] = json!({"ref":{"name":"hidden"}});
    let mut request = load(&wb, cx, child);
    assert!(cx.debug_bounds("ozma-child-1-column-2").is_none());
    assert!(cx.debug_bounds("ozma-child-1-delete-0").is_none());
    let select = cx.debug_bounds("ozma-child-1-check-0").unwrap();
    let link = cx.debug_bounds("ozma-child-1-row-link-0").unwrap();
    let first = cx.debug_bounds("ozma-child-1-column-0").unwrap();
    assert!(select.right() <= link.left() && link.right() <= first.left());
    click(cx, "ozma-child-1-check-0");
    assert!(request.try_recv().unwrap().is_none());
    click(cx, "ozma-child-1-row-link-0");
    assert_eq!(request.try_recv().unwrap().unwrap().unwrap()["target"], json!({"name":"card","schema":"crm","args":{"id":7}}));
}

#[gpui::test]
fn relation_clicks_never_run_the_row_link_or_open_an_empty_value(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut page = table();
    page["permissions"] = json!({});
    page["result"]["attributes"]["disable_selection_column"] = true.into();
    page["result"]["columnAttributes"][0] = json!({"row_link":{"ref":{"name":"card"}},"fixed":true});
    page["result"]["columnAttributes"][2] = json!({"link":{"ref":{"name":"relation"}}});
    page["result"]["rows"][0]["values"][2] = json!({"value":21,"pun":"Record"});
    let second = page["result"]["rows"][0].clone();
    page["result"]["rows"].as_array_mut().unwrap().push(second);
    let mut disabled = page["result"]["rows"][0].clone();
    disabled["values"][0]["attributes"] = json!({"soft_disabled":true});
    page["result"]["rows"].as_array_mut().unwrap().push(disabled);
    page["result"]["rows"][1]["attributes"] = json!({"soft_disabled":true});
    page["result"]["rows"][1]["values"][2] = json!({"value":null});
    let mut request = load(&wb, cx, page);
    assert!(cx.debug_bounds("ozma-row-link-0").is_some());
    assert!(cx.debug_bounds("ozma-row-link-1").is_none());
    assert!(cx.debug_bounds("ozma-row-link-2").is_none());
    assert!(cx.debug_bounds("ozma-check-0").is_none());
    assert!(cx.debug_bounds("ozma-delete-0").is_none());
    click(cx, "ozma-value-1-2");
    assert!(request.try_recv().unwrap().is_none());
    click(cx, "ozma-value-0-2");
    assert_eq!(request.try_recv().unwrap().unwrap().unwrap()["target"], json!({"name":"relation","schema":"crm","args":{"id":21}}));
}

#[gpui::test]
fn fitted_columns_follow_translated_buttons_and_edits_but_respect_manual_width(cx: &mut gpui::TestAppContext) {
    use gpui::{Modifiers, MouseButton, point};
    let (wb, cx) = fixture(cx);
    let mut page = table();
    page["userStrings"] = json!({"crm":{"Go":"Открыть запись"}});
    page["result"]["attributes"]["column_fit_content"] = true.into();
    page["result"]["columnAttributes"][0] = json!({"column_width":70});
    page["result"]["columnAttributes"][2] = json!({"column_width":50,"control":"buttons"});
    page["result"]["rows"][0]["values"][2]["value"] = json!([
        {"caption":{"schema":"crm","message":"Go"},"icon":"arrow_forward","ref":{"name":"card"}},
        {"visible":false,"caption":"A very long hidden caption that should never affect the layout"}
    ]);
    let _pending = load(&wb, cx, page);
    let buttons = cx.debug_bounds("ozma-column-2").unwrap().size.width;
    assert!(buttons > px(146.) && buttons < px(245.), "{buttons:?}");
    let first = cx.debug_bounds("ozma-column-0").unwrap().size.width;
    click(cx, "ozma-value-0-0");
    cx.simulate_input("Длинное название карточки");
    cx.run_until_parked();
    assert!(cx.debug_bounds("ozma-column-0").unwrap().size.width > first + px(90.));
    cx.simulate_keystrokes("enter");
    cx.run_until_parked();
    let saved = cx.debug_bounds("ozma-column-0").unwrap().size.width;
    assert!(saved > first + px(90.));
    let grab = cx.debug_bounds("ozma-resize-0").unwrap().center();
    cx.simulate_mouse_down(grab, MouseButton::Left, Modifiers::none());
    for delta in [10., 40.] {
        cx.simulate_mouse_move(grab - point(px(delta), px(0.)), MouseButton::Left, Modifiers::none());
        cx.run_until_parked();
    }
    cx.simulate_mouse_up(grab - point(px(40.), px(0.)), MouseButton::Left, Modifiers::none());
    cx.run_until_parked();
    assert!(cx.debug_bounds("ozma-column-0").unwrap().size.width < saved - px(25.));
}

#[gpui::test]
fn code_rows_keep_newlines_and_respect_vertical_alignment(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut page = table();
    page["info"]["columns"][2]["valueType"] = json!({"type":"string"});
    page["result"]["columnAttributes"][2] = json!({"text_type":"codeeditor","column_fit_content":true,"column_width":146});
    page["result"]["rows"][0]["attributes"] = json!({"vertical_alignment":"top"});
    page["result"]["rows"][0]["values"][2]["value"] = "let a = 1;\nlet b = 2;\na + b".into();
    let mut second = page["result"]["rows"][0].clone();
    second["attributes"]["vertical_alignment"] = "bottom".into();
    page["result"]["rows"].as_array_mut().unwrap().push(second);
    let _pending = load(&wb, cx, page);
    let top = cx.debug_bounds("ozma-value-0-0").unwrap();
    let bottom = cx.debug_bounds("ozma-value-1-0").unwrap();
    let code = cx.debug_bounds("ozma-value-0-2").unwrap();
    let row = cx.debug_bounds("ozma-table-row-0").unwrap();
    let next = cx.debug_bounds("ozma-table-row-1").unwrap();
    assert!(code.size.height >= px(48.) && code.bottom() <= row.bottom());
    assert_eq!(cx.debug_bounds("ozma-column-2").unwrap().size.width, px(146.));
    assert!(top.top() - row.top() < bottom.top() - next.top());
    assert!(row.bottom() <= next.top());
}

#[gpui::test]
fn local_detail_obeys_table_projection_and_a_linked_form_uses_its_own_visibility(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut page = table();
    page["result"]["columnAttributes"][0] = json!({"row_link":{"ref":{"name":"card"}}});
    page["result"]["columnAttributes"][2] = json!({"visible":null});
    page["result"]["rows"][0]["values"][2]["attributes"] = json!({"visible":true});
    let mut request = load(&wb, cx, page);
    click(cx, "ozma-open-0");
    assert!(cx.debug_bounds("ozma-value-0-0").is_some());
    assert!(cx.debug_bounds("ozma-value-0-1").is_none());
    assert!(cx.debug_bounds("ozma-value-0-2").is_none());
    assert!(request.try_recv().unwrap().is_none());
    click(cx, "ozma-done");
    click(cx, "ozma-row-link-0");
    assert_eq!(request.try_recv().unwrap().unwrap().unwrap()["target"]["name"], "card");
    let mut form = table();
    form["result"]["attributes"] = json!({"type":"form"});
    form["result"]["columnAttributes"][2] = json!({"visible":null});
    let _form_request = load(&wb, cx, form);
    assert!(cx.debug_bounds("ozma-value-0-2").is_some());
    assert!(cx.debug_bounds("ozma-value-0-1").is_none());
}

#[gpui::test]
fn fixed_cells_scroll_with_their_own_header_and_keep_the_row_link_clear(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut page = table();
    page["result"]["columnAttributes"][0] = json!({"column_fixed":true,"column_width":2400,"row_link":{"ref":{"name":"card"}}});
    page["result"]["columnAttributes"][2] = json!({"fixed":true,"column_width":145,"text_type":"multiline"});
    page["info"]["columns"][2]["valueType"] = json!({"type":"string"});
    page["result"]["rows"][0]["values"][2]["value"] = "First line\nSecond line\nThird line".into();
    let mut request = load(&wb, cx, page);
    let before = cx.debug_bounds("ozma-column-0").unwrap();
    let fixed = cx.debug_bounds("ozma-column-2").unwrap();
    let link = cx.debug_bounds("ozma-row-link-0").unwrap();
    assert!(link.right() <= fixed.left() && fixed.right() <= before.left());
    wb.update(cx, |wb, cx| {
        wb.ozma.as_ref().unwrap().grid.scroll.set_offset(gpui::point(px(-260.), px(0.)));
        cx.notify();
    });
    cx.run_until_parked();
    assert_eq!(cx.debug_bounds("ozma-column-2").unwrap(), fixed);
    assert_eq!(cx.debug_bounds("ozma-row-link-0").unwrap(), link);
    assert_eq!(cx.debug_bounds("ozma-column-0").unwrap().left(), before.left() - px(260.));
    assert!(cx.debug_bounds("ozma-value-0-2").unwrap().bottom() <= cx.debug_bounds("ozma-table-row-0").unwrap().bottom());
    click(cx, "ozma-row-link-0");
    assert_eq!(request.try_recv().unwrap().unwrap().unwrap()["target"]["name"], "card");
}

#[test]
fn text_alignment_uses_the_pun_and_prefers_explicit_column_settings() {
    use gpui::TextAlign;
    let mut page = table();
    page["info"]["columns"][0]["valueType"] = json!({"type":"int"});
    page["info"]["columns"][2]["valueType"] = json!({"type":"decimal"});
    page["info"]["columns"][2]["punType"] = json!({"type":"string"});
    let model = Model::parse(&page).unwrap();
    assert_eq!(model.column_align(0), TextAlign::Right);
    assert_eq!(model.column_align(2), TextAlign::Left);
    page["result"]["attributes"]["text_align"] = "center".into();
    page["result"]["columnAttributes"][0]["text_align"] = "left".into();
    let model = Model::parse(&page).unwrap();
    assert_eq!(model.column_align(0), TextAlign::Left);
    assert_eq!(model.column_align(2), TextAlign::Center);
}

#[gpui::test]
fn appended_buttons_widen_the_grid_and_a_narrow_manual_column_wraps_them(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut page = table();
    page["result"]["columnAttributes"][2] = json!({"control":"buttons","column_width":91,"column_fit_content":true});
    page["result"]["rows"][0]["values"][2]["value"] = json!([{"icon":"arrow_forward","ref":{"name":"list"}}]);
    let mut request = load(&wb, cx, page.clone());
    let initial = cx.debug_bounds("ozma-column-2").unwrap().size.width;
    assert_eq!(initial, px(91.));
    page["result"]["rows"][0]["mainId"] = 73.into();
    page["result"]["rows"][0]["values"][2]["value"] = json!([
        {"caption":"One","ref":{"name":"first"}},
        {"caption":"Two","ref":{"name":"second"}},
        {"caption":"Three","ref":{"name":"third"}}
    ]);
    wb.update(cx, |wb, cx| {
        let view = wb.ozma.as_mut().unwrap();
        let model = view.model.as_mut().unwrap();
        model.append(Model::parse(&page).unwrap());
        view.grid.append(model, 1);
        cx.notify();
    });
    cx.run_until_parked();
    let wide = cx.debug_bounds("ozma-column-2").unwrap().size.width;
    assert!(wide > initial + px(80.));
    let grab = cx.debug_bounds("ozma-resize-2").unwrap().center();
    cx.simulate_mouse_down(grab, gpui::MouseButton::Left, gpui::Modifiers::none());
    for delta in [px(10.), wide - initial] {
        cx.simulate_mouse_move(grab - gpui::point(delta, px(0.)), gpui::MouseButton::Left, gpui::Modifiers::none());
        cx.run_until_parked();
    }
    cx.simulate_mouse_up(grab - gpui::point(wide - initial, px(0.)), gpui::MouseButton::Left, gpui::Modifiers::none());
    cx.run_until_parked();
    let first = cx.debug_bounds("ozma-value-1-2-0").unwrap();
    let last = cx.debug_bounds("ozma-value-1-2-2").unwrap();
    let row = cx.debug_bounds("ozma-table-row-1").unwrap();
    assert!(first.bottom() <= last.top() && last.bottom() <= row.bottom());
    click(cx, "ozma-value-1-2-2");
    assert_eq!(request.try_recv().unwrap().unwrap().unwrap()["target"], json!({"name":"third","schema":"crm","args":{}}));
}

#[gpui::test]
fn computed_row_link_does_not_inherit_the_main_id(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut page = table();
    let related = json!({"ref":{"name":"related"}});
    page["result"]["rows"][0]["attributes"] = json!({"row_link":related});
    assert_eq!(Model::parse(&page).unwrap().row_link(0).unwrap()["args"], json!({"id":7}));
    page["result"]["rows"][0]["attributes"] = json!({});
    page["result"]["columnAttributes"][2] = json!({"row_link":related});
    page["result"]["columnAttributes"][1] = json!({"row_link":{"ref":{"name":"explicit"},"args":{"id":81}}});
    assert_eq!(Model::parse(&page).unwrap().row_link(0).unwrap()["args"], json!({"id":81}));
    page["result"]["columnAttributes"][1] = json!({});
    let mut request = load(&wb, cx, page);
    click(cx, "ozma-row-link-0");
    assert_eq!(request.try_recv().unwrap().unwrap().unwrap()["target"], json!({"name":"related","schema":"crm","args":{}}));
}

#[test]
fn disabled_row_actions_are_suppressed_even_with_an_enabled_sibling() {
    let mut page = table();
    let action = json!({"action":{"schema":"crm","name":"approve"}});
    page["result"]["rows"][0]["attributes"] = json!({"buttons":[action]});
    let mut second = page["result"]["rows"][0].clone();
    second["attributes"]["soft_disabled"] = true.into();
    page["result"]["rows"].as_array_mut().unwrap().push(second);
    let model = Model::parse(&page).unwrap();
    assert_eq!(model.row_actions[0].len(), 1);
    assert!(model.row_actions[1].is_empty());
    page["result"]["attributes"]["soft_disabled"] = true.into();
    let model = Model::parse(&page).unwrap();
    assert!(model.row_actions.iter().all(Vec::is_empty));
}

#[gpui::test]
fn horizontal_scroll_keeps_the_height_of_a_clipped_multiline_cell(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut page = table();
    page["result"]["columnAttributes"][0] = json!({"column_width":175,"text_type":"multiline"});
    page["result"]["columnAttributes"][2] = json!({"column_width":2300});
    let second = page["result"]["rows"][0].clone();
    page["result"]["rows"].as_array_mut().unwrap().push(second);
    page["result"]["rows"][0]["values"][0]["value"] = "One\nTwo\nThree\nFour\nFive\nSix\nSeven\nEight\nNine\nTen".into();
    let _pending = load(&wb, cx, page);
    let height = cx.debug_bounds("ozma-table-row-0").unwrap().size.height;
    let top = cx.debug_bounds("ozma-table-row-1").unwrap().top();
    assert!(height >= px(160.));
    for x in [-390., -610., 0.] {
        wb.update(cx, |wb, cx| {
            wb.ozma.as_ref().unwrap().grid.scroll.set_offset(gpui::point(px(x), px(0.)));
            cx.notify();
        });
        cx.run_until_parked();
        assert_eq!(cx.debug_bounds("ozma-table-row-0").unwrap().size.height, height);
        assert_eq!(cx.debug_bounds("ozma-table-row-1").unwrap().top(), top);
    }
}

#[gpui::test]
fn hover_reaches_the_visible_row_and_sticky_selection_strip(cx: &mut gpui::TestAppContext) {
    // Islands paints rounded cards into child scenes. Disable only scroll tiles so the
    // clipped card and its parent use the same window coordinates.
    fn color_at(scene: &gpui::Scene, point: gpui::Point<gpui::ScaledPixels>) -> Option<gpui::Background> {
        scene.layers.frames.iter().rev()
            .filter_map(|layer| layer.content.scene())
            .find_map(|child| color_at(child, point))
            .or_else(|| {
                scene.quads.iter()
                    .filter(|q| q.bounds.contains(&point) && q.content_mask.bounds.contains(&point) && !q.background.is_transparent())
                    .max_by_key(|q| q.order)
                    .map(|q| q.background)
            })
    }

    let (wb, cx) = fixture(cx);
    cx.update(|window, _| window.set_scroll_layers(false));
    let mut page = table();
    page["permissions"] = json!({});
    let _pending = load(&wb, cx, page);
    let (scale, colors) = wb.update_in(cx, |wb, w, _| (w.scale_factor(), wb.ozma_palette()));
    let data = cx.debug_bounds("ozma-value-0-2").unwrap().center();
    let check = cx.debug_bounds("ozma-check-0").unwrap();
    let strip = gpui::point(check.left() + px(4.), data.y);
    let painted = |cx: &mut VisualTestContext| {
        cx.read_rendered_frame(|scene, _| {
            [data, strip].map(|position| color_at(scene, position.map(|v| gpui::ScaledPixels(f32::from(v) * scale))).unwrap())
        })
    };
    assert_eq!(painted(cx), [gpui::Background::from(colors.surface); 2]);
    cx.simulate_mouse_move(data, None, gpui::Modifiers::none());
    cx.run_until_parked();
    assert_eq!(painted(cx), [gpui::Background::from(colors.surface.blend(colors.hover)); 2]);
}

#[test]
fn string_array_display_uses_js_separators_without_flattening_tags() {
    let mut page = table();
    page["info"]["columns"][2]["valueType"] = json!({"type":"array","subtype":{"type":"string"}});
    page["result"]["rows"][0]["values"][2] = json!({"value":["Первый","Второй"]});
    let model = Model::parse(&page).unwrap();
    assert_eq!(model.rows[0][2].display, "Первый,Второй");
    assert_eq!(model.array_label(0, 2, &model.value(0, 2)[1]), "Второй");
    assert_eq!(model.value(0, 2), &json!(["Первый","Второй"]));
}

#[test]
fn table_array_labels_follow_column_visibility_and_explicit_select_denials() {
    let mut page = table();
    let kind = json!({"type":"array","subtype":{"type":"reference","entity":{"schema":"crm","name":"people"}}});
    page["info"]["domains"]["1"]["caption"]["field"]["fieldType"] = kind.clone();
    page["permissions"]["crm.deals"]["columnFields"]["title"]["fieldType"] = kind;
    page["result"]["rows"][0]["values"][0] = json!({"value":[2,7],"attributes":{"visible":false}});
    let mut model = Model::parse(&page).unwrap();
    assert_eq!(model.first_labels("crm").unwrap().request()["ids"], json!([2,7]));
    page["permissions"]["crm.people"] = json!({"access":{"select":false}});
    let mut denied = Model::parse(&page).unwrap();
    assert!(denied.first_labels("crm").is_none());
    assert!(!denied.rows[0][0].select_allowed);
    page["permissions"]["crm.people"]["access"]["select"] = true.into();
    page["permissions"]["crm.deals"]["columnFields"]["title"]["access"]["select"] = false.into();
    assert!(Model::parse(&page).unwrap().first_labels("crm").is_none());
    page["permissions"]["crm.deals"]["columnFields"]["title"]["access"]["select"] = true.into();
    page["info"]["domains"]["1"]["caption"]["field"]["access"]["select"] = false.into();
    assert!(Model::parse(&page).unwrap().first_labels("crm").is_none());
}

#[test]
fn computed_reference_select_checks_the_target_without_a_bound_field() {
    let mut page = table();
    let reference = json!({"type":"reference","entity":{"schema":"crm","name":"people"}});
    page["info"]["columns"][2]["valueType"] = json!({"type":"array","subtype":reference});
    page["result"]["rows"][0]["values"][2]["value"] = json!([2,7]);
    page["permissions"]["crm.people"] = json!({"access":{"select":false}});
    let mut denied = Model::parse(&page).unwrap();
    assert!(denied.first_labels("crm").is_none());
    assert!(!denied.rows[0][2].select_allowed);
    page["info"]["columns"][2]["valueType"] = reference;
    page["result"]["rows"][0]["values"][2]["value"] = json!(7);
    assert!(!Model::parse(&page).unwrap().rows[0][2].select_allowed);
    page["permissions"]["crm.people"]["access"]["select"] = true.into();
    let mut model = Model::parse(&page).unwrap();
    assert!(model.rows[0][2].select_allowed);
    assert!(model.first_labels("crm").is_none());
}

#[test]
fn scalar_select_access_respects_domain_and_subentity_permissions_without_a_main_field() {
    let mut page = model::tests::response();
    let allowed = Model::parse(&page).unwrap();
    assert!(allowed.rows[0][1].select_allowed);
    assert_eq!(allowed.inspection_text(0, 1).as_deref(), Some("2"));
    page["permissions"]["crm.deals"]["columnFields"]["weight"]["access"]["select"] = false.into();
    let restricted = Model::parse(&page).unwrap();
    assert!(restricted.rows[0][0].select_allowed);
    assert!(!restricted.rows[0][1].select_allowed);
    assert!(restricted.inspection_text(0, 1).is_none());
    page["permissions"]["crm.deals"]["columnFields"]["weight"]["access"]["select"] = true.into();
    page["info"]["domains"]["0"]["amount"]["field"]["access"]["select"] = false.into();
    let restricted = Model::parse(&page).unwrap();
    assert!(!restricted.rows[0][1].select_allowed);
    assert!(restricted.inspection_text(0, 1).is_none());
    page["info"]["domains"]["0"]["amount"]["field"]["access"]["select"] = true.into();
    page["permissions"]["crm.base"]["access"] = json!({"select":false});
    let restricted = Model::parse(&page).unwrap();
    assert!(!restricted.rows[0][1].select_allowed);
    assert!(restricted.inspection_text(0, 1).is_none());
}

#[test]
fn detail_scroll_follows_only_the_same_record_and_join_on_restore() {
    let original = Model::parse(&table()).unwrap();
    let mut grid = Grid::default();
    grid.reset(&original);
    let offset = gpui::point(px(0.), px(-123.));
    grid.detail_scroll.set_offset(offset);
    assert_eq!(grid.detail_scroll.offset(), offset);
    for (joined, expected) in [(7, Some(1)), (8, None)] {
        let mut page = table();
        let mut row = page["result"]["rows"][0].clone();
        row["entityIds"]["1"]["id"] = json!(joined);
        page["result"]["rows"][0]["mainId"] = json!(77);
        page["result"]["rows"].as_array_mut().unwrap().push(row);
        let next = Model::parse(&page).unwrap();
        let saved = grid.remember(&original, Some(0));
        let mut restored = Grid::default();
        assert_eq!(restored.restore(&next, &PageQuery::default(), None, *saved), expected);
        assert_eq!(restored.detail_scroll.offset(), if expected.is_some() { offset } else { Default::default() });
    }
}
