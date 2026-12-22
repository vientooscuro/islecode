//! OzmaCRM Table.vue moveCursor, expandSelection and copySelectedCells.
#[path = "range_patch.rs"]
mod patch;

use super::*;
use gpui::{Modifiers, MouseButton, Pixels, Point, point, px};

fn page(rows: usize) -> Value {
    let mut page = model::records::tests::writable();
    page["info"]["columns"][2]["valueType"] = json!({"type":"string"});
    page["result"]["rows"] = (0..rows).map(|i| json!({
        "mainId":i+1,"domainId":1,"entityIds":{"1":{"id":i+1}},
        "values":[{"value":format!("Deal {i}")},{"value":"new"},{"value":format!("Tag {i}")}]
    })).collect();
    page
}

fn edge(cx: &mut VisualTestContext, column: &'static str, row: &'static str) -> Point<Pixels> {
    point(cx.debug_bounds(column).unwrap().left() + px(4.), cx.debug_bounds(row).unwrap().center().y)
}

fn select_first(cx: &mut VisualTestContext) {
    let p = edge(cx, "ozma-column-0", "ozma-table-row-0");
    cx.simulate_click(p, Modifiers::none());
    cx.run_until_parked();
}

fn clipboard(cx: &mut VisualTestContext) -> String {
    cx.run_until_parked();
    cx.read_from_clipboard().and_then(|item| item.text()).unwrap_or_default()
}

#[gpui::test]
fn copy_uses_visible_cells_and_leaves_text_commands_with_the_input(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut data = page(2);
    data["result"]["rows"][1]["values"][0]["value"] = json!("A\t\"B\"\nC");
    let _pending = open(&wb, cx, data);
    select_first(cx);
    cx.simulate_keystrokes("shift-right shift-down cmd-c");
    assert_eq!(clipboard(cx), "Deal 0\tTag 0\n\"A\t\"\"B\"\"\nC\"\tTag 1\n");
    cx.simulate_keystrokes("left up f2");
    wb.update(cx, |wb, _| assert!(wb.ozma.as_ref().unwrap().text_edit.is_some()));
    cx.simulate_keystrokes(&crate::keybindings::primary_keys("secondary-a secondary-c"));
    assert_eq!(clipboard(cx), "Deal 0");
    cx.simulate_keystrokes("escape right ctrl-c");
    assert_eq!(clipboard(cx), "Tag 0\n");
    cx.simulate_keystrokes("escape left cmd-c");
    assert_ne!(clipboard(cx), "Deal 0\n");
}

#[gpui::test]
fn drag_and_shift_click_cross_fixed_cells_without_editing_or_selecting_rows(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut data = page(2);
    data["result"]["columnAttributes"][2] = json!({"fixed":true});
    data["result"]["rows"][1]["values"][2]["attributes"] = json!({"visible":false});
    let _pending = open(&wb, cx, data);
    let from = cx.debug_bounds("ozma-value-0-0").unwrap().center();
    let to = edge(cx, "ozma-column-2", "ozma-table-row-1");
    cx.simulate_mouse_down(from, MouseButton::Left, Modifiers::none());
    cx.simulate_mouse_move(to, MouseButton::Left, Modifiers::none());
    cx.simulate_mouse_up(to, MouseButton::Left, Modifiers::none());
    cx.run_until_parked();
    wb.update_in(cx, |wb, w, cx| wb.execute_command("editor.action.clipboardCopyAction", vec![], w, cx));
    assert_eq!(clipboard(cx), "Tag 0\tDeal 0\n\tDeal 1\n");
    let end = cx.debug_bounds("ozma-value-1-0").unwrap().center();
    cx.simulate_click(end, Modifiers { shift:true, ..Default::default() });
    cx.simulate_keystrokes("cmd-c");
    assert_eq!(clipboard(cx), "Deal 0\nDeal 1\n");
    wb.update(cx, |wb, _| {
        let view = wb.ozma.as_ref().unwrap();
        assert!(view.text_edit.is_none() && view.grid.selected.is_empty() && !view.dirty());
    });
    let fixed = edge(cx, "ozma-column-2", "ozma-table-row-0");
    cx.simulate_click(fixed, Modifiers::none());
    cx.simulate_keystrokes("cmd-c");
    assert_eq!(clipboard(cx), "Tag 0\n");
    click(cx, "ozma-value-1-0");
    wb.update(cx, |wb, _| assert!(wb.ozma.as_ref().unwrap().text_edit.is_some()));
}

#[gpui::test]
fn paging_reveals_the_cursor_and_sort_invalidates_the_old_range(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    cx.simulate_resize(gpui::size(px(860.), px(520.)));
    let mut data = page(30);
    data["result"]["columnAttributes"][0] = json!({"column_width":630});
    data["result"]["columnAttributes"][2] = json!({"column_width":320});
    let _pending = open(&wb, cx, data);
    select_first(cx);
    cx.simulate_keystrokes("pagedown pagedown pagedown pageup right cmd-c");
    assert_eq!(clipboard(cx), "Tag 10\n");
    wb.update(cx, |wb, _| {
        let grid = &wb.ozma.as_ref().unwrap().grid;
        assert!(grid.scroll.offset().x < px(0.));
        assert!(grid.list.bounds_for_item(10).unwrap().bottom() <= grid.list.viewport_bounds().bottom());
    });
    click(cx, "ozma-column-2");
    cx.simulate_keystrokes("left cmd-c");
    assert!(!clipboard(cx).starts_with("Deal "));
}

#[gpui::test]
fn child_range_excludes_inaccessible_cells_and_yields_to_search(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut child = open(&wb, cx, project(9, "Parent", json!({"ref":{"name":"tasks"}})));
    sent(&mut child);
    let mut data = page(2);
    data["permissions"]["crm.deals"]["columnFields"]["title"]["access"]["select"] = json!(false);
    data["result"]["rows"][0]["values"][2]["attributes"] = json!({"password":true});
    let _pending = load(&wb, cx, data);
    let p = edge(cx, "ozma-child-1-column-0", "ozma-child-1-table-row-0");
    cx.simulate_click(p, Modifiers::none());
    cx.simulate_keystrokes("shift-right shift-down cmd-c");
    assert_eq!(clipboard(cx), "\t\n\tTag 1\n");
    cx.simulate_click(p, Modifiers::none());
    cx.update(|_, cx| cx.write_to_clipboard(gpui::ClipboardItem::new_string("Denied".into())));
    cx.simulate_keystrokes("cmd-v");
    wb.update(cx, |wb, _| {
        let view = wb.ozma.as_ref().unwrap();
        assert!(!view.dirty() && !view.status.is_empty());
    });
    click(cx, "ozma-child-1-input");
    cx.simulate_input("Query");
    cx.simulate_keystrokes(&crate::keybindings::primary_keys("secondary-a secondary-c"));
    assert_eq!(clipboard(cx), "Query");
}

#[gpui::test]
fn moving_between_editors_restores_the_last_cell_on_escape(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let _pending = open(&wb, cx, page(2));
    select_first(cx);
    cx.simulate_keystrokes("f2");
    click(cx, "ozma-value-1-0");
    cx.simulate_keystrokes("escape cmd-c");
    assert_eq!(clipboard(cx), "Deal 1\n");
    cx.update(|_, cx| cx.write_to_clipboard(gpui::ClipboardItem::new_string("Changed".into())));
    cx.simulate_keystrokes("cmd-v");
    wb.update(cx, |wb, _| {
        let model = wb.ozma.as_ref().unwrap().model.as_ref().unwrap();
        assert_eq!((model.value(0, 0), model.value(1, 0)), (&json!("Deal 0"), &json!("Changed")));
    });
}

#[gpui::test]
fn extending_to_a_link_selects_without_navigation(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut data = page(2);
    data["result"]["columnAttributes"][2] = json!({"link":{"ref":{"name":"destination"}}});
    let mut request = open(&wb, cx, data);
    select_first(cx);
    let link = cx.debug_bounds("ozma-value-1-2").unwrap().center();
    cx.simulate_click(link, Modifiers { shift:true, ..Default::default() });
    assert!(request.try_recv().unwrap().is_none());
    cx.simulate_keystrokes("cmd-c");
    assert_eq!(clipboard(cx), "Deal 0\tTag 0\nDeal 1\tTag 1\n");
    click(cx, "ozma-value-1-2");
    assert_eq!(sent(&mut request)["target"]["name"], "destination");
}

#[gpui::test]
fn slash_from_a_child_range_uses_that_table_search(cx: &mut gpui::TestAppContext) {
    let (wb, cx) = fixture(cx);
    let mut child = open(&wb, cx, project(9, "Parent", json!({"ref":{"name":"tasks"}})));
    let target = sent(&mut child)["target"].clone();
    let mut request = load(&wb, cx, page(2));
    let p = edge(cx, "ozma-child-1-column-0", "ozma-child-1-table-row-0");
    cx.simulate_click(p, Modifiers::none());
    cx.simulate_keystrokes("/");
    wb.update_in(cx, |wb, window, _| assert!(wb.ozma.as_ref().unwrap().input.focus.is_focused(window)));
    cx.simulate_input("open/tasks");
    cx.simulate_keystrokes("enter");
    let search = sent(&mut request);
    assert_eq!(search["target"], target);
    assert_eq!(search["search"], "open/tasks");
}
