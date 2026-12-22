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
    close_record(cx);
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

pub(super) fn double_click_separator(cx: &mut VisualTestContext, selector: &'static str, shift: bool) {
    let position = cx.debug_bounds(selector).unwrap().center();
    let modifiers = gpui::Modifiers { shift, ..Default::default() };
    let button = gpui::MouseButton::Left;
    cx.simulate_event(gpui::MouseDownEvent { position, button, modifiers, click_count: 2, first_mouse: false });
    cx.simulate_event(gpui::MouseUpEvent { position, button, modifiers, click_count: 2 });
    cx.run_until_parked();
}

#[gpui::test]
fn manual_fit_uses_visible_task_columns_and_keeps_the_projection(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    cx.simulate_resize(gpui::size(px(1260.), px(800.)));
    let mut page = table();
    page["result"]["columnAttributes"] = json!([
        {"caption":"Проект","column_width":150,"fixed":true,"link":{"ref":{"name":"card"}}},
        {"caption":"Участник","column_width":500},
        {"caption":"Статус","column_width":75,"text_align":"center"}
    ]);
    page["info"]["columns"][2]["valueType"] = json!({"type":"string"});
    page["result"]["rows"] = json!([
        {"mainId":7,"domainId":1,"entityIds":{"1":{"id":7}},"values":[{"value":"Летняя программа"},{"value":"Максим"},{"value":"Обсуждение"}]},
        {"mainId":8,"domainId":1,"entityIds":{"1":{"id":8}},"values":[{"value":"Запуск серии"},{"value":"София"},{"value":"Подготовка"}]}
    ]);
    let mut pending = load(&wb, cx, page);
    let widths = |cx: &mut VisualTestContext| {
        ["ozma-column-0", "ozma-column-1", "ozma-column-2"].map(|id| cx.debug_bounds(id).unwrap().size.width)
    };
    let initial = widths(cx);
    assert_eq!(initial[..2], [px(150.), px(500.)]);
    assert!(initial[2] > px(115.));
    cx.simulate_resize(gpui::size(px(744.), px(800.)));
    cx.run_until_parked();
    assert_eq!(widths(cx), [px(150.), px(500.), px(75.)]);
    cx.simulate_resize(gpui::size(px(1260.), px(800.)));
    cx.run_until_parked();
    assert_eq!(widths(cx), initial);
    click(cx, "ozma-column-0");
    click(cx, "ozma-check-0");
    click(cx, "ozma-columns");
    click(cx, "ozma-columns-fit");
    let [project, participant, status] = widths(cx);
    assert!(project >= px(180.) && project < px(300.), "{project:?}");
    assert!(participant >= px(100.) && participant < px(210.), "{participant:?}");
    assert!(status >= px(116.) && status < px(210.), "{status:?}");
    assert!(cx.debug_bounds("ozma-link-0-0").unwrap().right() <= cx.debug_bounds("ozma-inspect-0-0").unwrap().left());
    wb.update(cx, |wb, _| {
        let view = wb.ozma.as_ref().unwrap();
        assert_eq!(view.grid.rows, [1, 0]);
        assert!(view.grid.selected.contains(&0));
        assert_eq!(view.model.as_ref().unwrap().column_align(2), gpui::TextAlign::Center);
    });
    double_click_separator(cx, "ozma-resize-1", false);
    click(cx, "ozma-visible-1");
    click(cx, "ozma-columns-fit");
    assert!(cx.debug_bounds("ozma-column-1").is_none());
    click(cx, "ozma-visible-1");
    assert_eq!(widths(cx), [project, px(500.), status]);
    click(cx, "ozma-columns-reset");
    assert_eq!(widths(cx), initial);
    assert!(pending.try_recv().unwrap().is_none());
}

#[gpui::test]
fn manual_fit_separator_is_local_to_one_nested_column_and_double_click_resets_it(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut parent = table();
    parent["result"]["attributes"]["type"] = json!("form");
    parent["result"]["columnAttributes"][2] = json!({"control":"user_view"});
    parent["result"]["rows"][0]["values"][2]["value"] = json!({"ref":{"name":"related"}});
    let mut open = load(&wb, cx, parent);
    assert_eq!(open.try_recv().unwrap().unwrap().unwrap()["target"]["name"], "related");
    let mut page = table();
    page["result"]["columnAttributes"][0] = json!({"column_width":75,"caption":"Project Milestone Deadline"});
    let mut pending = load(&wb, cx, page);
    let widths = |cx: &mut VisualTestContext| ["ozma-child-1-column-0", "ozma-child-1-column-2"].map(|id| cx.debug_bounds(id).unwrap().size.width);
    let initial = widths(cx);
    assert_eq!(initial[0], px(75.));
    assert!(initial[1] > px(200.), "the column without a width takes free room: {initial:?}");
    double_click_separator(cx, "ozma-resize-0", true);
    let [first, second] = widths(cx);
    assert!(first >= px(194.) && first < px(310.), "{first:?}");
    assert!(second >= px(200.) && second <= initial[1], "{second:?}");
    double_click_separator(cx, "ozma-resize-0", false);
    assert_eq!(widths(cx), initial);
    assert!(pending.try_recv().unwrap().is_none());
}

#[gpui::test]
fn manual_fit_and_cached_fit_ignore_denied_values_and_measure_their_public_labels(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut page = table();
    page["result"]["attributes"] = json!({"type":"table","column_width":64,"column_fit_content":true});
    page["result"]["columnAttributes"] = json!([{"caption":"A"},{"caption":"B"},{"caption":"C","number_format":"en"}]);
    for column in page["info"]["columns"].as_array_mut().unwrap() {
        column["access"] = json!({"select":false});
    }
    page["info"]["columns"][2]["valueType"] = json!({"type":"decimal"});
    page["result"]["rows"][0]["values"] = json!([
        {"value":"W".repeat(5000)},{"value":null,"pun":"Publicly available description"},{"value":99_999_999_999_999_i64,"pun":"Paid"}
    ]);
    let _pending = load(&wb, cx, page);
    let check = |cx: &mut VisualTestContext| {
        let hidden = cx.debug_bounds("ozma-column-0").unwrap().size.width;
        assert!(hidden > px(100.) && hidden < px(200.), "{hidden:?}");
        let [public, paid] = ["ozma-column-1", "ozma-column-2"].map(|id| cx.debug_bounds(id).unwrap().size.width);
        assert!(public > px(200.) && public < px(320.), "{public:?}");
        assert!(paid < px(110.), "{paid:?}");
    };
    check(cx);
    click(cx, "ozma-columns");
    click(cx, "ozma-columns-fit");
    check(cx);
}

#[gpui::test]
fn manual_fit_samples_the_viewport_and_both_ends_without_moving_the_list(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    cx.simulate_resize(gpui::size(px(1260.), px(800.)));
    let mut page = table();
    page["result"]["attributes"]["lazy_load"] = json!({"pagination":{"per_page":256}});
    page["result"]["columnAttributes"] = json!([{"column_width":1900,"fixed":true},{"status_dot":true},{"control":"buttons"}]);
    let rows = &mut page["result"]["rows"];
    *rows = Value::Array((0..256).map(|i| json!({"values":[{"value":"A"},{"value":"new"},{"value":[]}],"mainId":i})).collect());
    rows[0]["values"][0]["value"] = json!("W".repeat(9000));
    rows[130]["values"][1]["pun"] = json!("Waiting for review");
    rows[255]["values"][2]["value"] = json!([
        {"caption":"Open in New Window","icon":"arrow_forward","ref":{"name":"card"}},
        {"visible":false,"caption":"W".repeat(9000)}
    ]);
    let _pending = load(&wb, cx, page);
    click(cx, "ozma-columns");
    let fixed = cx.debug_bounds("ozma-check-all").unwrap().right();
    let offset = gpui::ListOffset { item_ix: 128, offset_in_item: px(0.) };
    wb.update(cx, |wb, cx| {
        let grid = &wb.ozma.as_ref().unwrap().grid;
        assert_eq!(grid.rows.len(), 256);
        grid.scroll.set_offset(gpui::point(px(-1000.), px(0.)));
        grid.list.scroll_to(offset);
        cx.notify();
    });
    cx.run_until_parked();
    assert!(cx.debug_bounds("ozma-column-0").unwrap().left() < px(0.));
    click(cx, "ozma-columns-fit");
    let first = cx.debug_bounds("ozma-column-0").unwrap();
    assert_eq!(first.left(), fixed);
    assert_eq!(cx.debug_bounds("ozma-column-1").unwrap().left(), first.right());
    let [long, badge, action] = ["ozma-column-0", "ozma-column-1", "ozma-column-2"].map(|id| cx.debug_bounds(id).unwrap().size.width);
    assert!(long > px(390.) && long <= px(640.), "{long:?}");
    assert!(badge > px(170.) && badge < px(260.), "{badge:?}");
    assert!(action > px(177.) && action < px(285.), "{action:?}");
    wb.update(cx, |wb, _| assert_eq!(wb.ozma.as_ref().unwrap().grid.list.logical_scroll_top(), offset));
}

fn reference_tag_column(name: &str) -> Value {
    json!({
        "name":name,"valueType":{"type":"array","subtype":{"type":"reference","entity":{"schema":"crm","name":"people"}}},
        "cellAttributeTypes":{"text":{"mapping":{"default":"X"}}}
    })
}

#[gpui::test]
fn manual_fit_does_not_save_the_previous_page_during_label_lookup(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut page = table();
    page["result"]["attributes"]["lazy_load"] = json!({"pagination":{"per_page":1}});
    page["info"]["columns"][2] = reference_tag_column("computed");
    page["result"]["rows"][0]["values"][2] = json!({"value":[]});
    let mut first = page.clone();
    first["result"]["rows"].as_array_mut().unwrap().push(page["result"]["rows"][0].clone());
    let mut next = load(&wb, cx, first);
    double_click_separator(cx, "ozma-resize-0", true);
    assert!(cx.debug_bounds("ozma-column-0").unwrap().size.width < px(200.));
    click(cx, "ozma-next");
    assert_eq!(next.try_recv().unwrap().unwrap().unwrap()["offset"], 1);
    page["result"]["rows"][0]["values"][2] = json!({"value":[7]});
    let mut lookup = load(&wb, cx, page);
    assert_eq!(lookup.try_recv().unwrap().unwrap().unwrap()["ids"], json!([7]));
    wb.update(cx, |wb, _| assert!(matches!(wb.ozma.as_ref().unwrap().phase, Phase::Labels(_))));
    double_click_separator(cx, "ozma-resize-2", true);
    let unfitted = cx.debug_bounds("ozma-column-2").unwrap().size.width;
    assert!(unfitted >= px(200.), "a lookup keeps the separator from fitting: {unfitted:?}");
    double_click_separator(cx, "ozma-resize-0", false);
    assert!(cx.debug_bounds("ozma-column-0").unwrap().size.width >= px(200.));
}

#[gpui::test]
fn manual_fit_and_cached_fit_use_resolved_tag_labels_despite_a_column_mapping(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut hidden = reference_tag_column("hidden");
    hidden["access"] = json!({"select":false});
    let mut lookup = load(&wb, cx, json!({
        "info":{"columns":[reference_tag_column("cached"),reference_tag_column("manual"),hidden]},
        "result":{"attributes":{"type":"table","column_width":64,"caption":"A"},
            "columnAttributes":[{"column_fit_content":true},{},{"column_fit_content":true}],
            "rows":[{"values":[{"value":[7]},{"value":[7]},{"value":[7],"pun":"Short"}]}]}
    }));
    assert_eq!(lookup.try_recv().unwrap().unwrap().unwrap()["ids"], json!([7]));
    let label = "A long resolved directory label";
    let Outcome::Pending(_pending) = wb.update_in(cx, |wb, window, cx| {
        wb.execute_command("_isle.ozma.userView", vec![json!({"session":"grid","options":[{"id":7,"label":label}]})], window, cx)
    }) else { panic!() };
    cx.run_until_parked();
    wb.update(cx, |wb, _| {
        let model = wb.ozma.as_ref().unwrap().model.as_ref().unwrap();
        assert_eq!(model.rows[0][0].display, "X");
        assert_eq!(model.array_label(0, 0, &json!(7)), label);
    });
    let widths = |cx: &mut VisualTestContext| ["ozma-column-0", "ozma-column-1", "ozma-column-2"].map(|id| cx.debug_bounds(id).unwrap().size.width);
    let [cached, default_width, denied] = widths(cx);
    assert_eq!(default_width, px(64.));
    assert!(denied < px(110.));
    click(cx, "ozma-columns");
    click(cx, "ozma-columns-fit");
    let [refitted, manual, denied] = widths(cx);
    for width in [cached, refitted, manual] {
        assert!(width > px(240.) && width < px(390.), "{cached:?} {refitted:?} {manual:?}");
    }
    assert!(denied < px(110.));
}

#[test]
fn denied_cells_expose_only_public_captions_to_search_cards_and_previews() {
    let mut page = json!({
        "info":{"columns":[
            {"name":"code","valueType":{"type":"string"},"access":{"select":false}},
            {"name":"total","valueType":{"type":"decimal"},"access":{"select":false}},
            {"name":"note","valueType":{"type":"string"},"access":{"select":false},"cellAttributeTypes":{"text":{"mapping":{"default":"Private Mapping"}}}},
            {"name":"owner","valueType":{"type":"reference","entity":{"schema":"crm","name":"people"}}},
            {"name":"blank","valueType":{"type":"string"},"access":{"select":false}}
        ]},
        "permissions":{"crm.people":{"access":{"select":false}}},
        "result":{"attributes":{"type":"table"},"columnAttributes":[
            {"control":"barcode"},{"number_format":"en","editorial_amount_sign":"negative"},{"text_type":"markdown"},{},{}
        ],"rows":[{"values":[
            {"value":"SecretCode"},{"value":967432,"pun":"Withheld"},{"value":"Sensitive note","pun":"Public note"},
            {"value":187,"pun":"Public owner"},{"value":null,"pun":"Unspecified"}
        ]}]}
    });
    let restricted = crate::nls::localize_key(None, "Restricted Value");
    for layout in ["table", "board", "timeline"] {
        page["result"]["attributes"]["type"] = layout.into();
        let model = Model::parse(&page).unwrap();
        assert_eq!(model.value(0, 1), 967432);
        assert_eq!(model.value(0, 3), 187);
        for (col, expected) in [restricted.as_ref(), "Withheld", "Public note", "Public owner", "Unspecified"].into_iter().enumerate() {
            let cell = &model.rows[0][col];
            assert!(!cell.select_allowed);
            assert_eq!(cell.display, expected);
            assert_eq!(cell.card_text(), expected);
            assert!(cell.amount.is_none() && cell.media.is_none() && cell.rich.is_none());
            assert!(model.inspection_text(0, col).is_none());
        }
        if layout == "table" {
            let mut grid = Grid::default();
            grid.reset(&model);
            grid.local_filter = true;
            for (text, visible) in [("secretcode", false), ("967", false), ("private mapping", false), ("public owner", true), ("unspecified", true)] {
                grid.filter = text.into();
                grid.refresh(&model);
                assert_eq!(!grid.rows.is_empty(), visible, "{text}");
            }
        }
    }
}

#[test]
fn denied_cells_keep_independent_write_access_without_reusing_the_previous_pun() {
    let mut page = table();
    page["permissions"]["crm.deals"]["columnFields"]["title"]["access"]["select"] = false.into();
    page["result"]["rows"][0]["values"][0]["pun"] = "Public title".into();
    let mut model = Model::parse(&page).unwrap();
    assert_eq!(model.rows[0][0].display, "Public title");
    model.edit(0, 0, Some("New title")).unwrap();
    assert_eq!(model.operations()[0]["fields"]["title"], "New title");
    assert_eq!(model.rows[0][0].display, crate::nls::localize_key(None, "Restricted Value"));
}

#[gpui::test]
fn denied_cells_are_excluded_from_numeric_totals_and_sort_as_captions(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let denied = json!({"field":{"access":{"select":false}}});
    let page = json!({
        "info":{"columns":[{"name":"amount","valueType":{"type":"decimal"}},{"name":"quantity","valueType":{"type":"int"}}],
            "domains":{"1":{"amount":denied,"quantity":denied}}},
        "result":{"attributes":{"type":"table"},"columnAttributes":[{"footer_sum":true},{"footer_count":true}],"rows":[
            {"domainId":1,"values":[{"value":-500,"pun":"15"},{"value":42}]},
            {"values":[{"value":10},{"value":10}]},
            {"values":[{"value":2},{"value":2}]},
            {"domainId":1,"values":[{"value":-600,"pun":"Approved"},{"value":1}]},
            {"values":[{"value":null},{"value":null}]},
            {"domainId":1,"values":[{"value":null,"pun":"Withheld"},{"value":null}]}
        ]}
    });
    let _pending = load(&wb, cx, page);
    for order in [[4, 2, 1, 0, 3, 5], [5, 3, 0, 1, 2, 4]] {
        click(cx, "ozma-column-0");
        wb.read_with(cx, |wb, _| {
            let view = wb.ozma.as_ref().unwrap();
            let (grid, model) = (&view.grid, view.model.as_ref().unwrap());
            assert_eq!(grid.footer_label(model, 0), "Σ 12");
            assert_eq!(grid.footer_label(model, 1), "2");
            assert_eq!(grid.rows, order);
        });
    }
}

#[gpui::test]
fn islands_shares_spare_space_with_clipped_labels_and_keeps_drag_targets(cx: &mut gpui::TestAppContext) {
    use gpui::{Modifiers, MouseButton, point, size};
    let (wb, cx) = fixture(cx);
    cx.simulate_resize(size(px(1260.), px(800.)));
    let mut page = table();
    page["result"]["columnAttributes"] = json!([
        {"caption":"Project","column_width":150,"fixed":true},
        {"caption":"Action","column_width":75,"text_align":"center"},
        {"caption":"Owner","column_width":500}
    ]);
    page["info"]["columns"][2]["valueType"] = json!({"type":"string"});
    page["result"]["rows"][0]["values"][1]["value"] = "Обсудить изменения".into();
    let mut pending = load(&wb, cx, page);
    let widths = |cx: &mut VisualTestContext| {
        ["ozma-column-0", "ozma-column-1", "ozma-column-2"].map(|id| cx.debug_bounds(id).unwrap().size.width)
    };
    let [project, action, owner] = widths(cx);
    assert_eq!([project, owner], [px(150.), px(500.)]);
    assert!(action >= px(185.) && action <= px(320.), "{action:?}");
    let value = cx.debug_bounds("ozma-value-0-1").unwrap();
    assert!(value.size.width >= px(140.), "{value:?}");
    let first = cx.debug_bounds("ozma-column-1").unwrap();
    let second = cx.debug_bounds("ozma-column-2").unwrap();
    assert!(value.left() >= first.left() && value.right() <= second.left());
    let select = point(second.left() + px(4.), cx.debug_bounds("ozma-table-row-0").unwrap().center().y);
    cx.simulate_click(select, Modifiers::none());
    cx.run_until_parked();
    cx.simulate_keystrokes("cmd-c escape");
    cx.run_until_parked();
    assert_eq!(cx.read_from_clipboard().unwrap().text().unwrap(), "Other\n");
    for design in [Design::Classic, Design::OzmaCrm, Design::IsleCode] {
        wb.update(cx, |wb, cx| { wb.ozma.as_mut().unwrap().design = design; cx.notify(); });
        cx.run_until_parked();
        assert_eq!(widths(cx)[1], if design.native() { action } else { px(75.) });
    }
    cx.simulate_resize(size(px(744.), px(800.)));
    cx.run_until_parked();
    assert_eq!(widths(cx), [px(150.), px(75.), px(500.)]);
    cx.simulate_resize(size(px(1060.), px(800.)));
    cx.run_until_parked();
    let before = widths(cx);
    let handle = |cx: &mut VisualTestContext| cx.debug_bounds("ozma-resize-2").unwrap().center();
    let grab = handle(cx);
    cx.simulate_mouse_down(grab, MouseButton::Left, Modifiers::none());
    for delta in [10., 45., 64.] {
        let pos = grab + point(px(delta), px(0.));
        cx.simulate_mouse_move(pos, Some(MouseButton::Left), Modifiers::none());
        cx.run_until_parked();
        if delta > 10. {
            assert_eq!(widths(cx)[1], before[1]);
            assert!((f32::from(handle(cx).x - pos.x)).abs() < 1.1);
        }
    }
    cx.simulate_mouse_up(grab + point(px(64.), px(0.)), MouseButton::Left, Modifiers::none());
    cx.run_until_parked();
    assert_eq!(widths(cx)[2], before[2] + px(64.));
    cx.simulate_resize(size(px(744.), px(800.)));
    cx.run_until_parked();
    assert_eq!(widths(cx), [px(150.), px(75.), px(564.)]);
    cx.simulate_resize(size(px(1260.), px(800.)));
    wb.update(cx, |wb, cx| { wb.ozma.as_mut().unwrap().design = Design::Classic; cx.notify(); });
    cx.run_until_parked();
    assert_eq!(widths(cx), [px(150.), px(75.), px(564.)]);
    assert!(pending.try_recv().unwrap().is_none());
}

#[gpui::test]
fn row_tools_float_over_the_last_column_and_reserve_nothing(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let invoke = |cx: &mut gpui::VisualTestContext, data| wb.update_in(cx, |wb, w, cx| drop(wb.execute_command("_isle.ozma.userView", vec![data], w, cx)));
    invoke(cx, json!({"session":"tools","open":true,"schema":"crm"}));
    let mut page = model::records::tests::writable();
    page["result"]["columnAttributes"][0]["column_width"] = json!(3000);
    page["result"]["rows"] = json!([{"mainId":1,"domainId":1,"entityIds":{"1":{"id":1}},"values":[{"value":"A"},{"value":"new"},{"value":"end"}]}]);
    invoke(cx, json!({"session":"tools","view":page}));
    cx.run_until_parked();
    wb.update(cx, |wb, cx| {
        wb.ozma.as_ref().unwrap().grid.scroll.set_offset(gpui::point(gpui::px(-9000.), gpui::px(0.)));
        cx.notify();
    });
    cx.run_until_parked();
    // At the end of the table, the last column reaches the edge that the tools stand on.
    let (row, last) = (cx.debug_bounds("ozma-body").unwrap(), cx.debug_bounds("ozma-column-2").unwrap());
    assert!(row.right() - last.right() < gpui::px(20.), "{row:?} {last:?}");
    click(cx, "ozma-open-0");
    wb.read_with(cx, |wb, _| assert_eq!(wb.ozma.as_ref().unwrap().detail, Some(0)));
}
