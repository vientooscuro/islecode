use gpui::{Modifiers, MouseButton, TestAppContext, VisualTestContext, point, px};
use serde_json::json;

use super::super::islands::StripeState;
use super::super::islands::tests::{Folder, click, run, set, shown, window, window_on};
use super::super::layout::Part;
use super::super::part_grid::tests::stores;
use super::{HIDE_TOP_COMMAND, STRUCTURE_COMMAND, split_heights};
use crate::workbench::Workbench;
use crate::workbench::view_panes::OUTLINE_VIEW;

fn slots(workbench: &gpui::Entity<Workbench>, cx: &mut VisualTestContext) -> (bool, bool, bool) {
    workbench.read_with(cx, |workbench, _| (workbench.is_part_visible(Part::SideBar), workbench.top_tool_window_shown(), workbench.structure_shown()))
}

#[test]
fn the_cards_share_the_height_above_their_minimum() {
    assert_eq!(split_heights(605., 0.5), (300., 300.));
    assert_eq!(split_heights(605., 0.), (480., 120.));
    assert_eq!(split_heights(605., 1.), (120., 480.));
    assert_eq!(split_heights(105., 0.9), (50., 50.), "a low window halves them");
}

#[gpui::test]
fn structure_opens_below_the_explorer_and_takes_its_outline(cx: &mut TestAppContext) {
    let folder = Folder::new("structure");
    let (workbench, cx) = window(&folder, "islands", cx);
    assert_eq!(slots(&workbench, cx), (true, true, false));
    assert_eq!(shown(cx, &format!("pane-header-{OUTLINE_VIEW}")), None, "the Explorer has no Outline section");
    click(STRUCTURE_COMMAND, cx);
    assert_eq!(slots(&workbench, cx), (true, true, true));
    assert!(workbench.read_with(cx, |workbench, _| workbench.is_view_visible(OUTLINE_VIEW)));
    let title = shown(cx, "structure-title").expect("Structure has a title");
    assert!(title.top() > shown(cx, "islands-project-menu").unwrap().bottom());

    // A click on an open item closes its slot; the other one takes the height.
    click("workbench.view.explorer", cx);
    assert_eq!(slots(&workbench, cx), (true, false, true));
    assert!(shown(cx, "structure-title").unwrap().top() < title.top());
    assert_eq!(shown(cx, "islands-project-menu"), None);
    click("workbench.view.search", cx);
    assert_eq!(slots(&workbench, cx), (true, true, true), "a container opens in the top slot");
    click("structure-hide", cx);
    assert_eq!(slots(&workbench, cx), (true, true, false));
    run(&workbench, HIDE_TOP_COMMAND, cx);
    assert_eq!(slots(&workbench, cx), (false, false, false));

    // Alone in a closed side bar, and closed with it.
    click(STRUCTURE_COMMAND, cx);
    assert_eq!(slots(&workbench, cx), (true, false, true));
    click(STRUCTURE_COMMAND, cx);
    assert_eq!(slots(&workbench, cx), (false, false, false));
}

#[gpui::test]
fn the_outline_s_focus_is_structure_s(cx: &mut TestAppContext) {
    let folder = Folder::new("structure-focus");
    let (workbench, cx) = window(&folder, "islands", cx);
    run(&workbench, &format!("{OUTLINE_VIEW}.focus"), cx);
    assert!(workbench.read_with(cx, |workbench, _| workbench.structure_shown()), "Outline: Focus opens Structure");
    let states = |cx: &mut VisualTestContext| workbench.update_in(cx, |workbench, window, cx| (workbench.stripe_state(true, window, cx), workbench.structure_state(window)));
    workbench.update_in(cx, |workbench, window, cx| window.focus(&workbench.outline_pane.focus.clone(), cx));
    cx.run_until_parked();
    assert_eq!(states(cx), (StripeState::Open, StripeState::Focused));
    run(&workbench, "workbench.files.action.focusFilesExplorer", cx);
    assert_eq!(states(cx), (StripeState::Focused, StripeState::Open));
}

#[gpui::test]
fn the_sash_resizes_the_cards_and_a_restart_keeps_them(cx: &mut TestAppContext) {
    let folder = Folder::new("structure-sash");
    let stores = stores();
    let (workbench, window_cx) = window_on(&folder, "islands", &stores, cx);
    click(STRUCTURE_COMMAND, window_cx);
    let sash = shown(window_cx, "tool-window-sash").expect("a sash between the cards").center();
    let to = point(sash.x, sash.y - px(100.));
    window_cx.simulate_mouse_down(sash, MouseButton::Left, Modifiers::none());
    window_cx.simulate_mouse_move(to, MouseButton::Left, Modifiers::none());
    window_cx.simulate_mouse_up(to, MouseButton::Left, Modifiers::none());
    window_cx.run_until_parked();
    let moved = shown(window_cx, "tool-window-sash").unwrap().center().y;
    assert!((f32::from(moved) - f32::from(to.y)).abs() <= 1., "{moved} follows the pointer to {}", to.y);
    window_cx.simulate_mouse_move(point(sash.x, px(700.)), None, Modifiers::none());
    window_cx.run_until_parked();
    assert_eq!(shown(window_cx, "tool-window-sash").unwrap().center().y, moved, "a released sash stays");
    run(&workbench, HIDE_TOP_COMMAND, window_cx);
    drop(workbench);
    window_cx.update(|window, _| window.remove_window());

    let (reopened, cx) = window_on(&folder, "islands", &stores, cx);
    assert_eq!(slots(&reopened, cx), (true, false, true));
    click("workbench.view.explorer", cx);
    assert_eq!(shown(cx, "tool-window-sash").unwrap().center().y, moved);
}

#[gpui::test]
fn without_the_split_the_outline_is_a_section_of_the_explorer(cx: &mut TestAppContext) {
    let folder = Folder::new("no-split");
    let (workbench, cx) = window(&folder, "islands", cx);
    click(STRUCTURE_COMMAND, cx);
    set(&workbench, "rscode.toolWindows.split", json!(false), cx);
    assert_eq!(slots(&workbench, cx), (true, true, false));
    assert_eq!((shown(cx, STRUCTURE_COMMAND), shown(cx, "structure-title")), (None, None));
    assert!(shown(cx, &format!("pane-header-{OUTLINE_VIEW}")).is_some());
    set(&workbench, "rscode.toolWindows.split", json!(true), cx);
    assert!(workbench.read_with(cx, |workbench, _| workbench.structure_shown()));
    set(&workbench, "rscode.design", json!("classic"), cx);
    assert_eq!(slots(&workbench, cx), (true, true, false));
    assert!(shown(cx, &format!("pane-header-{OUTLINE_VIEW}")).is_some());
}
