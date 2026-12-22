use std::cell::RefCell;

use gpui::{Modifiers, ScrollDelta, TestAppContext, TouchPhase, VisualTestContext};

use super::*;

type Events = Rc<RefCell<Vec<GridEvent>>>;

fn table(rows: usize, columns: usize, cell: impl Fn(usize, usize) -> Option<String>) -> Rc<Table> {
    Rc::new(Table {
        columns: (0..columns).map(|c| format!("c{c}")).collect(),
        types: vec![Some("text".into()); columns],
        rows: (0..rows).map(|r| (0..columns).map(|c| cell(r, c).map(Into::into)).collect()).collect(),
    })
}

fn open(table: Rc<Table>, width: f32, height: f32, cx: &mut TestAppContext) -> (Entity<DataGrid>, Events, &mut VisualTestContext) {
    let (grid, cx) = cx.add_window_view(|_, cx| DataGrid::new(table, GridColors { hover: Some(Rgba::default()), ..Default::default() }, "Menlo".into(), cx));
    let events = Events::default();
    let seen = events.clone();
    cx.update(|_, cx| cx.subscribe(&grid, move |_, event: &GridEvent, _| seen.borrow_mut().push(event.clone())).detach());
    cx.simulate_resize(size(px(width), px(height)));
    cx.run_until_parked();
    (grid, events, cx)
}

fn cells(cx: &mut VisualTestContext) -> Vec<String> {
    cx.all_debug_bounds().into_iter().map(|(selector, _)| selector).filter(|selector| selector.starts_with("grid-cell-")).collect()
}

fn click(selector: &'static str, cx: &mut VisualTestContext) {
    let bounds = cx.debug_bounds(selector).unwrap_or_else(|| panic!("{selector} is not drawn"));
    cx.simulate_click(bounds.center(), Modifiers::none());
    cx.run_until_parked();
}

fn double_click(selector: &'static str, cx: &mut VisualTestContext) {
    let position = cx.debug_bounds(selector).unwrap().center();
    for click_count in [1, 2] {
        cx.simulate_event(MouseDownEvent { position, button: MouseButton::Left, click_count, ..Default::default() });
        cx.simulate_event(MouseUpEvent { position, button: MouseButton::Left, click_count, ..Default::default() });
    }
    cx.run_until_parked();
}

fn drag(from: Point<Pixels>, to: Point<Pixels>, cx: &mut VisualTestContext) {
    cx.simulate_mouse_down(from, MouseButton::Left, Modifiers::none());
    cx.simulate_mouse_move(to, MouseButton::Left, Modifiers::none());
    cx.simulate_mouse_up(to, MouseButton::Left, Modifiers::none());
    cx.run_until_parked();
}

fn wheel(x: f32, y: f32) -> ScrollEvent {
    ScrollEvent { position: point(px(200.), px(200.)), delta: ScrollDelta::Pixels(point(px(x), px(y))), touch_phase: TouchPhase::Moved, ..Default::default() }
}

fn selected(grid: &Entity<DataGrid>, cx: &mut VisualTestContext) -> Option<(usize, usize)> {
    grid.read_with(cx, |grid, _| grid.selected)
}

fn assert_in_view(grid: &Entity<DataGrid>, cx: &mut VisualTestContext) {
    grid.read_with(cx, |grid, _| {
        let (row, column) = grid.selected.unwrap();
        let (view, covered) = (grid.viewport(), grid.covered());
        let top = row as f32 * ROW_HEIGHT - grid.scroll.y;
        assert!(top >= 0. && top + ROW_HEIGHT <= view.height - covered.height + 0.01, "row {row} at {top}");
        let (left, right) = (grid.edges[column] - grid.scroll.x, grid.edges[column + 1] - grid.scroll.x);
        assert!(left >= 0. && right <= view.width - covered.width + 0.01, "column {column} at {left}..{right}");
    });
}

#[gpui::test]
fn only_the_cells_in_view_are_built_and_their_text_is_cut(cx: &mut TestAppContext) {
    let long: Rc<str> = "x".repeat(32768).into();
    let (grid, _, cx) = open(table(1000, 200, |_, _| Some(long.to_string())), 800., 600., cx);
    let check = |cx: &mut VisualTestContext| {
        let (rows, columns) = grid.read_with(cx, |grid, _| grid.drawn.clone());
        assert!(rows.len() <= 600 / 24 + 2 && columns.len() <= 6, "{rows:?} {columns:?}");
        assert_eq!(cells(cx).len(), rows.len() * columns.len());
        (rows, columns)
    };
    assert_eq!(check(cx).0.start, 0);
    for _ in 0..40 {
        cx.simulate_event(wheel(0., -300.));
        cx.simulate_event(wheel(-500., 3.));
    }
    cx.run_until_parked();
    let (rows, columns) = check(cx);
    assert_eq!(rows.start, 499);
    assert!(columns.start > 50, "{columns:?}");
    grid.read_with(cx, |grid, _| {
        assert_eq!(grid.scroll.y, 12000.);
        assert!(grid.texts.values().all(|text| text.chars().count() < 100));
    });
    // The end of both axes is reachable and nothing scrolls past it.
    cx.simulate_event(wheel(0., -1e6));
    cx.simulate_event(wheel(-1e6, 0.));
    cx.run_until_parked();
    let (rows, columns) = check(cx);
    assert_eq!((rows.end, columns.end), (1000, 200));
    let last = cx.debug_bounds("grid-cell-999-199").unwrap();
    // The row's line is below its cells.
    assert_eq!((last.bottom() + px(1.), last.right()), (px(600. - SCROLLBAR_SIZE), px(800. - SCROLLBAR_SIZE)));
}

#[gpui::test]
fn the_header_and_the_row_numbers_stay_while_the_cells_scroll(cx: &mut TestAppContext) {
    let (_, _, cx) = open(table(100, 30, |r, c| Some(format!("{r}:{c}"))), 500., 300., cx);
    let before = cx.debug_bounds("grid-column-2").unwrap();
    cx.simulate_event(wheel(0., -100.));
    cx.simulate_event(wheel(-30., 0.));
    cx.run_until_parked();
    let after = cx.debug_bounds("grid-column-2").unwrap();
    assert_eq!(after.origin, before.origin - point(px(30.), px(0.)));
    let cell = cx.debug_bounds("grid-cell-10-2").unwrap();
    assert_eq!((cell.left(), cell.top()), (after.left(), px(TYPED_HEADER_HEIGHT + 240. - 100.)));
}

#[gpui::test]
fn a_header_sorts_and_the_selected_row_stays_selected(cx: &mut TestAppContext) {
    let values = [Some("b"), None, Some("a")];
    let (grid, events, cx) = open(table(3, 1, |r, _| values[r].map(Into::into)), 400., 300., cx);
    click("grid-cell-0-0", cx);
    let selected = Selected { row: 0, column: 0 };
    assert_eq!(events.take(), [GridEvent::Selected(Some(selected))]);
    for (sort, order) in [
        (Some(Sort { column: 0, descending: false }), [2, 0, 1]),
        (Some(Sort { column: 0, descending: true }), [0, 2, 1]),
        (None, [0, 1, 2]),
    ] {
        click("grid-column-0", cx);
        assert_eq!(events.take(), [GridEvent::Sorted(sort), GridEvent::Selected(Some(selected))]);
        grid.read_with(cx, |grid, _| assert_eq!((grid.order(), grid.selected()), (&order[..], Some(selected))));
    }
}

#[gpui::test]
fn a_filter_counts_the_rows_and_drops_a_selection_it_hides(cx: &mut TestAppContext) {
    let (grid, events, cx) = open(table(100, 2, |r, c| Some(format!("{r}-{c}"))), 400., 300., cx);
    grid.update(cx, |grid, cx| {
        grid.select(42, 1, cx);
        assert_eq!(grid.set_filter("42", cx), 1);
        assert_eq!(grid.selected(), Some(Selected { row: 42, column: 1 }));
        assert_eq!(grid.scroll.y, 0.);
        assert_eq!(grid.set_filter("nothing", cx), 0);
        assert_eq!((grid.selected(), grid.inspected()), (None, None));
        assert_eq!(grid.set_filter("", cx), 100);
    });
    cx.run_until_parked();
    let kept = Some(Selected { row: 42, column: 1 });
    assert_eq!(events.take(), [kept, kept, None, None].map(GridEvent::Selected));
}

#[gpui::test]
fn the_keys_move_reveal_open_and_copy(cx: &mut TestAppContext) {
    let (grid, events, cx) = open(table(500, 40, |r, c| (c != 39).then(|| format!("{r}:{c}"))), 600., 40. + 24. * 10. + SCROLLBAR_SIZE, cx);
    cx.update(|window, cx| grid.focus_handle(cx).focus(window, cx));
    cx.simulate_keystrokes("enter");
    assert!(events.take().is_empty());
    for (key, target) in [
        ("down", (0, 0)), ("down", (1, 0)), ("right", (1, 1)), ("up", (0, 1)), ("up", (0, 1)), ("left", (0, 0)), ("left", (0, 0)), ("pagedown", (9, 0)),
        ("pagedown", (18, 0)), ("pageup", (9, 0)), ("end", (9, 39)), ("home", (9, 0)), ("ctrl-end", (499, 39)), ("cmd-home", (0, 0)),
        ("ctrl-down", (499, 0)), ("ctrl-right", (499, 39)), ("ctrl-left", (499, 0)), ("ctrl-up", (0, 0)), ("ctrl-right", (0, 39)),
    ] {
        cx.simulate_keystrokes(key);
        assert_eq!(selected(&grid, cx), Some(target), "{key}");
        assert_in_view(&grid, cx);
    }
    events.take();
    cx.simulate_keystrokes("ctrl-c left cmd-c enter space");
    assert_eq!(
        events.take(),
        [
            GridEvent::Copy("NULL".into()),
            GridEvent::Selected(Some(Selected { row: 0, column: 38 })),
            GridEvent::Copy("0:38".into()),
            GridEvent::Open,
            GridEvent::Open,
        ]
    );
}

#[gpui::test]
fn a_double_click_opens_the_cell_and_the_inspector_gets_its_value(cx: &mut TestAppContext) {
    let (grid, events, cx) = open(table(5, 3, |_, c| (c > 0).then(|| "[1]".into())), 600., 300., cx);
    double_click("grid-cell-2-1", cx);
    assert_eq!(events.take().last(), Some(&GridEvent::Open));
    let inspected = grid.read_with(cx, |grid, _| grid.inspected()).unwrap();
    assert_eq!(inspected, Inspected { column: "c1".into(), kind: Some("text".into()), row: 3, is_null: false, text: "[\n  1\n]".into() });
    click("grid-cell-2-0", cx);
    assert!(grid.read_with(cx, |grid, _| grid.inspected()).unwrap().is_null);
}

#[gpui::test]
fn a_column_is_resized_by_its_edge_and_by_keys_without_sorting(cx: &mut TestAppContext) {
    let long = "y".repeat(90);
    let (grid, events, cx) = open(table(80, 3, |r, _| Some(if r == 70 { long.clone() } else { "y".into() })), 900., 300., cx);
    let width = |cx: &mut VisualTestContext| grid.read_with(cx, |grid, _| (grid.widths[1], grid.edges[2] - grid.edges[1]));
    let edge = cx.debug_bounds("grid-resize-1").unwrap().center();
    let start = width(cx).0;
    drag(edge, edge + point(px(37.), px(100.)), cx);
    assert_eq!(width(cx), (start + 37., start + 37.));
    assert_eq!(cx.debug_bounds("grid-cell-0-1").unwrap().size.width, px(start + 37.));
    let edge = cx.debug_bounds("grid-resize-1").unwrap().center();
    drag(edge, edge - point(px(500.), px(0.)), cx);
    assert_eq!(width(cx).0, MIN_COLUMN_WIDTH);
    // The long value is below the sample of the first width.
    double_click("grid-resize-1", cx);
    let fitted = grid.read_with(cx, |grid, _| ((90. * grid.char_width).ceil() + 20.).min(MAX_FITTED_WIDTH));
    assert_eq!(width(cx).0, fitted);
    assert!(events.take().is_empty());
    // A lost button release ends the drag with the next move.
    let edge = cx.debug_bounds("grid-resize-1").unwrap().center();
    cx.simulate_mouse_down(edge, MouseButton::Left, Modifiers::none());
    cx.simulate_mouse_move(edge + point(px(50.), px(0.)), None, Modifiers::none());
    assert_eq!(width(cx).0, fitted);
    grid.read_with(cx, |grid, _| assert!(grid.drag.is_none()));

    cx.update(|window, cx| grid.read(cx).header_focus.clone().focus(window, cx));
    cx.simulate_keystrokes("right alt-right alt-right alt-left");
    assert_eq!(width(cx).0, fitted + KEYBOARD_RESIZE);
    assert!(events.take().is_empty() && selected(&grid, cx).is_none());
    cx.simulate_keystrokes("enter space");
    let sorts = [false, true].map(|descending| Some(Sort { column: 1, descending }));
    assert_eq!(events.take(), sorts.into_iter().flat_map(|sort| [GridEvent::Sorted(sort), GridEvent::Selected(None)]).collect::<Vec<_>>());
}

#[gpui::test]
fn the_scrollbars_show_under_the_pointer_and_scroll(cx: &mut TestAppContext) {
    let (grid, events, cx) = open(table(1000, 100, |r, c| Some(format!("{r}:{c}"))), 600., 400., cx);
    cx.simulate_mouse_move(point(px(300.), px(200.)), None, Modifiers::none());
    cx.run_until_parked();
    let scroll = |cx: &mut VisualTestContext| grid.read_with(cx, |grid, _| grid.scroll);
    let start = point(px(596.), px(TYPED_HEADER_HEIGHT + 4.));
    drag(start, start + point(px(200.), px(100.)), cx);
    assert!(scroll(cx).y > 5000. && scroll(cx).x == 0., "{:?}", scroll(cx));
    let start = point(px(500.), px(396.));
    drag(start, start, cx);
    assert!(scroll(cx).x > 3000., "{:?}", scroll(cx));
    assert!(events.take().is_empty(), "a press on a scrollbar selects no cell");
}

#[gpui::test]
fn the_selected_cell_stays_in_view_when_a_pane_takes_room(cx: &mut TestAppContext) {
    let (grid, _, cx) = open(table(100, 6, |r, c| Some(format!("{r}:{c}"))), 700., 500., cx);
    grid.update(cx, |grid, cx| grid.select(17, 5, cx));
    cx.simulate_resize(size(px(300.), px(200.)));
    cx.run_until_parked();
    assert_in_view(&grid, cx);
}

#[gpui::test]
fn the_accessibility_tree_has_the_grid_its_headers_and_cells(cx: &mut TestAppContext) {
    let (grid, _, cx) = open(table(3, 2, |r, c| (r > 0).then(|| if c == 0 { String::new() } else { format!("value {r}") })), 500., 300., cx);
    cx.simulate_accessibility_activation();
    cx.update(|window, cx| grid.focus_handle(cx).focus(window, cx));
    grid.update(cx, |grid, cx| {
        grid.set_sort(Some(Sort { column: 1, descending: true }), cx);
        grid.select(0, 1, cx);
    });
    cx.run_until_parked();
    let tree = cx.update(|window, _| window.debug_a11y_tree_json()).unwrap();
    for text in ["Query Results", "c1, text", "Sorted Descending", "Not Sorted", "NULL", "Empty String", "value 2"] {
        assert!(tree.contains(text), "missing {text} in {tree}");
    }
}

#[gpui::test]
fn a_result_without_rows_or_columns_draws(cx: &mut TestAppContext) {
    let (grid, events, cx) = open(table(0, 0, |_, _| None), 500., 300., cx);
    cx.update(|window, cx| grid.focus_handle(cx).focus(window, cx));
    cx.simulate_keystrokes("down end cmd-c");
    cx.simulate_event(wheel(-10., -10.));
    assert!(events.take().is_empty());
}

/// `cargo gc test --release -p app -- --ignored database_grid_frame_time --nocapture`: one wheel event and its draw,
/// with the text system of the tests.
#[gpui::test]
#[ignore = "a timing"]
fn database_grid_frame_time(cx: &mut TestAppContext) {
    let long = "lorem ipsum ".repeat(2730);
    let (_, _, cx) = open(table(1000, 200, |_, _| Some(long.clone())), 1440., 900., cx);
    let mut times: Vec<f64> = (0..600)
        .map(|i| {
            let event = if i % 2 == 0 { wheel(0., -30.) } else { wheel(-30., 0.) };
            let start = Instant::now();
            cx.simulate_event(event);
            start.elapsed().as_secs_f64() * 1000.
        })
        .collect();
    times.sort_by(f64::total_cmp);
    eprintln!("Database grid: median {:.2} ms, p95 {:.2} ms, p99 {:.2} ms", times[300], times[570], times[594]);
}
