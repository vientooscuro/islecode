//! Where a quick input of the Islands design opens, and what it shows there.

use std::time::Duration;

use gpui::{Bounds, Entity, Modifiers, Pixels, TestAppContext, VisualTestContext, point, px, size};

use crate::main_thread_quick_open::Owner;
use crate::quick_input::{Button, Entry, Item, Kind, QuickInput, Severity};
use crate::workbench::Workbench;
use crate::workbench::islands::tests::{Folder, click, run, set, shown, window};
use crate::workbench::layout::Part;

fn rows(labels: &[&str]) -> Vec<Entry> {
    labels.iter().enumerate().map(|(handle, label)| Entry::Item(Item { handle: handle as i64, label: (*label).into(), ..Item::default() })).collect()
}

fn many(count: usize) -> Vec<Entry> {
    (0..count).map(|handle| Entry::Item(Item { handle: handle as i64, label: format!("item {handle}"), ..Item::default() })).collect()
}

/// Shows a picker as a caller does, which knows nothing of where.
fn pick(workbench: &Entity<Workbench>, items: Vec<Entry>, change: impl FnOnce(&mut QuickInput), cx: &mut VisualTestContext) -> i64 {
    let id = workbench.update_in(cx, |workbench, window, cx| {
        let mut input = QuickInput::new(0, Kind::QuickPick);
        input.placeholder = Some("Select a Value".into());
        change(&mut input);
        input.set_items(items);
        let id = workbench.quick_inputs.add(input, Owner::Choose(None));
        workbench.show_quick_input(id, window, cx);
        workbench.flush_quick_input_events(window, cx);
        id
    });
    cx.run_until_parked();
    id
}

fn press(bounds: Bounds<Pixels>, cx: &mut VisualTestContext) {
    cx.update(|window, cx| window.set_pressed_control(Some(bounds), cx));
}

fn popover(cx: &mut VisualTestContext) -> Bounds<Pixels> {
    shown(cx, "popover").expect("the popover shows")
}

fn is_centered(cx: &mut VisualTestContext) -> bool {
    let viewport = cx.update(|window, _| window.viewport_size());
    (popover(cx).center().x - viewport.width / 2.).abs() <= px(1.)
}

fn bounds(left: f32, top: f32, width: f32, height: f32) -> Bounds<Pixels> {
    Bounds::new(point(px(left), px(top)), size(px(width), px(height)))
}

fn close(cx: &mut VisualTestContext) {
    cx.simulate_keystrokes("escape");
    cx.run_until_parked();
}

#[gpui::test]
fn a_picker_opens_under_the_button_that_was_clicked_and_closes_on_it(cx: &mut TestAppContext) {
    let folder = Folder::new("popover-click");
    let (workbench, cx) = window(&folder, "islands", cx);
    // A command that asks something first, as one of an extension.
    workbench.update(cx, |workbench, _| {
        workbench.commands.register(crate::workbench::project_picker::SHOW, |_, _, window, cx| {
            cx.spawn_in(window, async move |workbench, cx| {
                cx.background_executor().timer(Duration::from_secs(1)).await;
                let _ = workbench.update_in(cx, |workbench, window, cx| {
                    let mut input = QuickInput::new(0, Kind::QuickPick);
                    input.set_items(rows(&["one", "two"]));
                    drop(workbench.choose(input, window, cx));
                });
            })
            .detach();
            crate::commands::Outcome::done()
        });
    });
    click("islands-project", cx);
    cx.executor().advance_clock(Duration::from_secs(1));
    cx.run_until_parked();
    let chip = shown(cx, "islands-project").unwrap();
    assert_eq!((popover(cx).left(), popover(cx).top()), (chip.left().round(), chip.bottom() + px(6.)));
    // The same button closes it and does not open it again.
    click("islands-project", cx);
    cx.executor().advance_clock(Duration::from_secs(2));
    cx.run_until_parked();
    assert!(shown(cx, "popover").is_none());
}

#[gpui::test]
fn a_picker_opens_above_the_status_bar_and_beside_the_activity_bar(cx: &mut TestAppContext) {
    let folder = Folder::new("popover-sides");
    let (workbench, cx) = window(&folder, "islands", cx);
    let viewport = cx.update(|window, _| window.viewport_size());
    let (width, height) = (f32::from(viewport.width), f32::from(viewport.height));
    let item = bounds(width - 90., height - 24., 60., 24.);
    press(item, cx);
    pick(&workbench, rows(&["LF", "CRLF"]), |_| {}, cx);
    assert_eq!((popover(cx).right(), popover(cx).bottom()), (item.right(), item.top() - px(6.)));
    // It stays on its item while the list changes.
    cx.simulate_input("cr");
    assert_eq!((popover(cx).right(), popover(cx).bottom()), (item.right(), item.top() - px(6.)));
    close(cx);

    let [left, top, bar, _] = workbench.read_with(cx, |workbench, _| workbench.part_grid.grid.as_ref().unwrap().part_bounds(Part::ActivityBar).unwrap());
    let button = bounds(left + 2., top + 10., bar - 4., 36.);
    press(button, cx);
    pick(&workbench, rows(&["one"]), |_| {}, cx);
    assert_eq!((popover(cx).left(), popover(cx).top()), ((button.right() + px(6.)).round(), button.top()));
}

#[gpui::test]
fn a_picker_of_no_control_is_in_the_middle(cx: &mut TestAppContext) {
    let folder = Folder::new("popover-middle");
    let (workbench, cx) = window(&folder, "islands", cx);
    let button = bounds(20., 10., 80., 24.);

    run(&workbench, "workbench.action.showCommands", cx);
    assert!(is_centered(cx), "by a command alone");
    close(cx);

    press(button, cx);
    cx.executor().advance_clock(Duration::from_secs(6));
    pick(&workbench, rows(&["one"]), |_| {}, cx);
    assert!(is_centered(cx), "an old press");
    close(cx);

    press(button, cx);
    cx.simulate_keystrokes("shift");
    cx.simulate_keystrokes("a");
    pick(&workbench, rows(&["one"]), |_| {}, cx);
    assert!(is_centered(cx), "a key since the press");
    close(cx);

    press(button, cx);
    cx.simulate_resize(size(px(1100.), px(700.)));
    pick(&workbench, rows(&["one"]), |_| {}, cx);
    assert!(is_centered(cx), "another size of the window");
}

#[gpui::test]
fn the_next_step_stays_where_the_picker_was(cx: &mut TestAppContext) {
    let folder = Folder::new("popover-steps");
    let (workbench, cx) = window(&folder, "islands", cx);
    let button = bounds(120., 10., 80., 24.);
    let hangs = |cx: &mut VisualTestContext| popover(cx).left() == button.left() && popover(cx).top() == button.bottom() + px(6.);
    press(button, cx);
    pick(&workbench, rows(&["one", "two"]), |input| (input.title, input.step, input.total_steps) = (Some("Add".into()), Some(1), Some(2)), cx);
    assert!(hangs(cx) && shown(cx, "popover-title").is_some());
    pick(&workbench, rows(&["three"]), |_| {}, cx);
    assert!(hangs(cx), "one that takes its place");
    // Enter answers it; the next one comes after an await.
    cx.simulate_keystrokes("enter");
    cx.run_until_parked();
    assert!(shown(cx, "popover").is_none());
    cx.executor().advance_clock(Duration::from_secs(1));
    pick(&workbench, rows(&["four"]), |_| {}, cx);
    assert!(hangs(cx), "one after its answer");
    close(cx);
    pick(&workbench, rows(&["five"]), |_| {}, cx);
    assert!(is_centered(cx), "one after Escape");
    cx.simulate_keystrokes("enter");
    pick(&workbench, rows(&["six"]), |_| {}, cx);
    assert!(is_centered(cx), "the next step of a centered one");
}

#[gpui::test]
fn a_short_list_is_a_menu_until_something_is_typed(cx: &mut TestAppContext) {
    let folder = Folder::new("popover-short");
    let (workbench, cx) = window(&folder, "islands", cx);
    let button = bounds(120., 10., 80., 24.);
    press(button, cx);
    let id = pick(&workbench, rows(&["LF", "CRLF"]), |_| {}, cx);
    assert!(shown(cx, "popover-field").is_none() && shown(cx, "popover-caption").is_some());
    let menu = popover(cx).size.width;
    assert!(menu < px(300.), "{menu:?}");
    cx.simulate_input("cr");
    assert!(shown(cx, "popover-field").is_some());
    workbench.read_with(cx, |workbench, _| {
        let input = workbench.quick_inputs.get(id).unwrap();
        assert_eq!((input.input_box.value.as_str(), input.order.len()), ("cr", 1));
    });
    close(cx);

    press(button, cx);
    pick(&workbench, many(30), |_| {}, cx);
    assert!(shown(cx, "popover-field").is_some() && shown(cx, "popover-caption").is_none());
}

#[gpui::test]
fn a_long_path_stays_inside_the_popover(cx: &mut TestAppContext) {
    let folder = Folder::new("popover-path");
    let (workbench, cx) = window(&folder, "islands", cx);
    let path = format!("/a/{}/project", "very-long-folder-name/".repeat(12));
    let item = Item { label: "project".into(), description: Some(path.clone()), detail: Some(path.clone()), ..Item::default() };
    let long = Item { handle: 1, label: format!("Create From HEAD \u{b7} {path}"), description: Some("Excludes the changes".into()), ..Item::default() };
    for item in [item, long] {
        press(bounds(120., 10., 80., 24.), cx);
        pick(&workbench, vec![Entry::Item(item)], |_| {}, cx);
        let frame = popover(cx);
        assert!(frame.size.width <= px(520.));
        for name in ["popover-name", "popover-description"] {
            let bounds = shown(cx, name).unwrap();
            assert!(bounds.size.width > px(20.) && bounds.right() <= frame.right() - px(16.), "{name} {bounds:?} in {frame:?}");
        }
        close(cx);
    }
}

#[gpui::test]
fn a_press_outside_closes_unless_the_input_ignores_it(cx: &mut TestAppContext) {
    let folder = Folder::new("popover-outside");
    let (workbench, cx) = window(&folder, "islands", cx);
    let outside = point(px(500.), px(560.));
    for ignore in [false, true] {
        press(bounds(120., 10., 80., 24.), cx);
        pick(&workbench, rows(&["one"]), |input| input.ignore_focus_out = ignore, cx);
        cx.simulate_click(outside, Modifiers::none());
        cx.run_until_parked();
        assert_eq!(shown(cx, "popover").is_some(), ignore);
    }
}

#[gpui::test]
fn an_input_box_shows_what_is_wrong_and_its_steps(cx: &mut TestAppContext) {
    let folder = Folder::new("popover-input");
    let (workbench, cx) = window(&folder, "islands", cx);
    workbench.update_in(cx, |workbench, window, cx| {
        let mut input = QuickInput::new(0, Kind::InputBox);
        input.title = Some("New Branch".into());
        (input.step, input.total_steps) = (Some(2), Some(3));
        input.buttons = vec![Button { handle: -1, ..Button::default() }];
        let id = workbench.quick_inputs.add(input, Owner::Choose(None));
        workbench.show_quick_input(id, window, cx);
    });
    cx.run_until_parked();
    assert!(shown(cx, "popover-message").is_none(), "nothing is asked and nothing is wrong");
    workbench.update(cx, |workbench, cx| {
        let input = workbench.quick_inputs.current_mut().unwrap();
        input.validation_message = Some("A branch with this name exists".into());
        input.severity = Severity::Error;
        cx.notify();
    });
    cx.run_until_parked();
    let (message, field) = (shown(cx, "popover-message").unwrap(), shown(cx, "popover-field").unwrap());
    assert!(message.top() >= field.bottom() && message.bottom() < popover(cx).bottom());
    cx.simulate_input("fix/tide");
    assert_eq!(workbench.read_with(cx, |workbench, _| workbench.quick_inputs.current().unwrap().input_box.value.clone()), "fix/tide");
}

#[gpui::test]
fn upstreams_design_keeps_its_widget(cx: &mut TestAppContext) {
    let folder = Folder::new("popover-classic");
    let (workbench, cx) = window(&folder, "islands", cx);
    set(&workbench, "rscode.design", serde_json::json!("classic"), cx);
    press(bounds(120., 10., 80., 24.), cx);
    pick(&workbench, rows(&["one"]), |_| {}, cx);
    assert!(shown(cx, "popover").is_none() && shown(cx, "quick-input-field").is_some());
}
