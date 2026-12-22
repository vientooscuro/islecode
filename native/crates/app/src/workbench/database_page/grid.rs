//! The results grid of the Databases pages, the port of the extension's results.js: a windowed grid that draws only
//! the rows and columns in view. It is an entity of its own, so a scroll draws the grid and not the page around it.

use std::collections::HashMap;
use std::ops::Range;
use std::rc::Rc;
use std::time::{Duration, Instant};

use gpui::accesskit::Action;
use gpui::{
    Along, AnyElement, App, Axis, Bounds, Context, CursorStyle, DispatchPhase, Entity, EventEmitter, FocusHandle, Focusable, FontWeight, Hitbox, HitboxBehavior, KeyDownEvent,
    MouseButton, MouseDownEvent, MouseMoveEvent, MouseUpEvent, Pixels, Point, Rgba, Role, ScrollEvent, SharedString, Size, Task, Window, canvas, div, fill, point,
    prelude::*, px, size,
};

use super::logic::{self, Sort, Table};
use crate::editor::Scrollbar;
use crate::workbench::auxiliary_windows::window_workbench;
use crate::workbench::editor_view::Scrollbars;
use crate::workbench::list_scroll::{SCROLLBAR_SIZE, SLIDER_RADIUS};
use crate::workbench::part_view::redraw_after_frame;

#[cfg(test)]
mod tests;

const ROW_HEIGHT: f32 = 24.;
/// The header with a line for the types.
const TYPED_HEADER_HEIGHT: f32 = 40.;
const FONT_SIZE: f32 = 12.;
const SMALL_FONT_SIZE: f32 = 11.;
const MIN_COLUMN_WIDTH: f32 = 48.;
/// The width a column starts with at most, from the first `SAMPLE_ROWS` rows, and the one a double-click fits it to.
const MAX_INITIAL_WIDTH: f32 = 320.;
const MAX_FITTED_WIDTH: f32 = 640.;
const SAMPLE_ROWS: usize = 50;
const KEYBOARD_RESIZE: f32 = 16.;
const RESIZE_HANDLE: f32 = 6.;
const HIDE_SCROLLBARS: Duration = Duration::from_millis(500);
/// Texts of cells kept between frames, some screens of them.
const KEPT_TEXTS: usize = 8192;
/// What a screen reader gets of a cell. The inspector has the whole value.
const LABEL_LIMIT: usize = 200;

/// The theme's colors. `None` is a key the theme leaves unset, as High Contrast does for its fills.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub(super) struct GridColors {
    pub surface: Rgba,
    pub foreground: Rgba,
    /// NULL, empty strings, types and row numbers.
    pub muted: Rgba,
    /// The lines between cells, `contrastBorder` in High Contrast.
    pub line: Rgba,
    pub header: Rgba,
    pub gutter: Rgba,
    pub hover: Option<Rgba>,
    pub selection: Option<Rgba>,
    /// The outlines of the selected cell and of the focus.
    pub accent: Rgba,
    /// The sort arrow.
    pub link: Rgba,
    pub slider: Rgba,
    pub slider_hover: Rgba,
    pub slider_active: Rgba,
}

/// Indices into the `Table`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct Selected {
    pub row: usize,
    pub column: usize,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) enum GridEvent {
    /// The user sorted by a header. The grid already shows the new order.
    Sorted(Option<Sort>),
    /// Also after a sort or a filter, which can drop the selected row.
    Selected(Option<Selected>),
    /// Enter, Space or a double-click on the selected cell.
    Open,
    Copy(String),
}

/// What the cell inspector shows.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct Inspected {
    pub column: SharedString,
    pub kind: Option<SharedString>,
    /// Counted from 1, as in the gutter.
    pub row: usize,
    pub is_null: bool,
    pub text: String,
}

#[derive(Clone, Copy)]
enum Drag {
    Column { column: usize, pointer: f32, width: f32 },
    Slider { axis: Axis, pointer: f32, state: Scrollbar },
}

pub(super) struct DataGrid {
    table: Rc<Table>,
    colors: GridColors,
    font: SharedString,
    char_width: f32,
    names: Vec<SharedString>,
    /// The headers' tooltips.
    titles: Vec<SharedString>,
    types: Vec<Option<SharedString>>,
    numeric: Vec<bool>,
    widths: Vec<f32>,
    /// Column left edges from the gutter on, with the total width last.
    edges: Vec<f32>,
    gutter: f32,
    header_height: f32,
    filter: String,
    sort: Option<Sort>,
    order: Vec<u32>,
    /// The position in `order`, and the column.
    selected: Option<(usize, usize)>,
    /// The column the header's keys act on.
    header: usize,
    focus: FocusHandle,
    header_focus: FocusHandle,
    scroll: Point<f32>,
    /// From the last frame, `None` before the first.
    bounds: Option<Bounds<Pixels>>,
    drag: Option<Drag>,
    bars: Scrollbars,
    hide_timer: Option<Task<()>>,
    texts: HashMap<(u32, u32), SharedString>,
    #[cfg(test)]
    drawn: (Range<usize>, Range<usize>),
}

impl EventEmitter<GridEvent> for DataGrid {}

impl Focusable for DataGrid {
    fn focus_handle(&self, _: &App) -> FocusHandle {
        self.focus.clone()
    }
}

fn char_width(font: &SharedString, cx: &App) -> f32 {
    let text = cx.text_system();
    let width = text.ch_advance(text.resolve_font(&gpui::font(font.clone())), px(FONT_SIZE)).map_or(0., f32::from);
    if width > 0. { width } else { 7.5 }
}

impl DataGrid {
    pub fn new(table: Rc<Table>, colors: GridColors, font: SharedString, cx: &mut Context<Self>) -> Self {
        let char_width = char_width(&font, cx);
        let sample = &table.rows[..table.rows.len().min(SAMPLE_ROWS)];
        let widths: Vec<f32> = (0..table.columns.len())
            .map(|c| logic::fit_width(sample, c, &table.columns[c], table.types[c].as_deref(), char_width, MAX_INITIAL_WIDTH))
            .collect();
        let digits = table.rows.len().to_string().len() as f32;
        Self {
            names: table.columns.iter().map(|name| logic::one_line(name, LABEL_LIMIT).into()).collect(),
            titles: table
                .columns
                .iter()
                .zip(&table.types)
                .map(|(name, kind)| {
                    let kind = kind.as_ref().map(|kind| format!(" · {kind}")).unwrap_or_default();
                    format!("{name}{kind}. Sort the loaded rows; Alt+Arrows resize.").into()
                })
                .collect(),
            types: table.types.iter().map(|kind| kind.as_ref().map(|kind| logic::one_line(kind, LABEL_LIMIT).into())).collect(),
            numeric: (0..table.columns.len()).map(|c| table.is_numeric(c)).collect(),
            edges: logic::offsets(&widths),
            widths,
            gutter: ((digits * char_width).ceil() + 20.).max(40.),
            header_height: if table.types.iter().any(Option::is_some) { TYPED_HEADER_HEIGHT } else { ROW_HEIGHT },
            order: logic::arrange(&table, "", None),
            table,
            colors,
            font,
            char_width,
            filter: String::new(),
            sort: None,
            selected: None,
            header: 0,
            focus: cx.focus_handle().tab_stop(true),
            header_focus: cx.focus_handle().tab_stop(true),
            scroll: Point::default(),
            bounds: None,
            drag: None,
            bars: Scrollbars::default(),
            hide_timer: None,
            texts: HashMap::new(),
            #[cfg(test)]
            drawn: (0..0, 0..0),
        }
    }

    pub fn table(&self) -> &Rc<Table> {
        &self.table
    }

    /// The rows shown, as indices into the table.
    pub fn order(&self) -> &[u32] {
        &self.order
    }

    pub fn header_height(&self) -> f32 {
        self.header_height
    }

    pub fn sort(&self) -> Option<Sort> {
        self.sort
    }

    pub fn selected(&self) -> Option<Selected> {
        self.selected.map(|(row, column)| Selected { row: self.order[row] as usize, column })
    }

    pub fn inspected(&self) -> Option<Inspected> {
        let Selected { row, column } = self.selected()?;
        let value = &self.table.rows[row][column];
        Some(Inspected {
            column: self.names[column].clone(),
            kind: self.types[column].clone(),
            row: row + 1,
            is_null: value.is_none(),
            text: logic::pretty(value),
        })
    }

    /// Shows the rows with `filter` in a cell and returns how many there are.
    pub fn set_filter(&mut self, filter: &str, cx: &mut Context<Self>) -> usize {
        if self.filter != filter {
            self.filter = filter.into();
            self.arrange(cx);
        }
        self.order.len()
    }

    /// Sorts without a `Sorted` event, for a page that restores its state.
    pub fn set_sort(&mut self, sort: Option<Sort>, cx: &mut Context<Self>) {
        let sort = sort.filter(|sort| sort.column < self.widths.len());
        if self.sort != sort {
            self.sort = sort;
            self.arrange(cx);
        }
    }

    pub fn set_colors(&mut self, colors: GridColors, cx: &mut Context<Self>) {
        if self.colors != colors {
            self.colors = colors;
            cx.notify();
        }
    }

    #[cfg(test)]
    pub fn colors(&self) -> GridColors {
        self.colors
    }

    pub fn set_font(&mut self, font: SharedString, cx: &mut Context<Self>) {
        if self.font != font {
            self.char_width = char_width(&font, cx);
            self.font = font;
            self.texts.clear();
            cx.notify();
        }
    }

    /// Emits the selected value, for a page whose copy command the keybindings take before the grid sees the key.
    pub fn copy(&self, cx: &mut Context<Self>) {
        if let Some(Selected { row, column }) = self.selected() {
            cx.emit(GridEvent::Copy(self.table.rows[row][column].as_deref().unwrap_or("NULL").into()));
        }
    }

    fn arrange(&mut self, cx: &mut Context<Self>) {
        let selected = self.selected();
        self.order = logic::arrange(&self.table, &self.filter, self.sort);
        self.selected = selected.and_then(|Selected { row, column }| Some((self.order.iter().position(|&shown| shown as usize == row)?, column)));
        self.scroll = self.clamped(point(self.scroll.x, 0.));
        cx.emit(GridEvent::Selected(self.selected()));
        cx.notify();
    }

    fn toggle_sort(&mut self, column: usize, cx: &mut Context<Self>) {
        self.sort = logic::next_sort(self.sort, column);
        cx.emit(GridEvent::Sorted(self.sort));
        self.arrange(cx);
    }

    /// The size of the cells' viewport: without the gutter and the header.
    fn viewport(&self) -> Size<f32> {
        let bounds = self.bounds.unwrap_or_default().size;
        size((f32::from(bounds.width) - self.gutter).max(0.), (f32::from(bounds.height) - self.header_height).max(0.))
    }

    /// What the scrollbars cover of the viewport. The content is longer by it, so they never hide the last cells.
    fn covered(&self) -> Size<f32> {
        let view = self.viewport();
        let (width, height) = self.cells_size();
        let bar = |needed: bool| if needed { SCROLLBAR_SIZE } else { 0. };
        let horizontal = bar(width + bar(height > view.height) > view.width);
        size(bar(height + horizontal > view.height), horizontal)
    }

    fn cells_size(&self) -> (f32, f32) {
        (self.edges.last().copied().unwrap_or(0.), self.order.len() as f32 * ROW_HEIGHT)
    }

    fn clamped(&self, scroll: Point<f32>) -> Point<f32> {
        let (view, covered, (width, height)) = (self.viewport(), self.covered(), self.cells_size());
        point(scroll.x.min(width + covered.width - view.width).max(0.), scroll.y.min(height + covered.height - view.height).max(0.))
    }

    fn scroll_to(&mut self, scroll: Point<f32>, cx: &mut Context<Self>) -> bool {
        let scroll = self.clamped(scroll);
        if scroll == self.scroll {
            return false;
        }
        self.scroll = scroll;
        self.show_scrollbars(cx);
        cx.notify();
        true
    }

    fn revealed_column(&self, column: usize) -> f32 {
        let (left, right) = (self.edges[column], self.edges[column + 1]);
        let width = self.viewport().width - self.covered().width;
        if left < self.scroll.x {
            left
        } else if right > self.scroll.x + width {
            left.min(right - width)
        } else {
            self.scroll.x
        }
    }

    fn revealed(&self, (row, column): (usize, usize)) -> Point<f32> {
        let top = row as f32 * ROW_HEIGHT;
        let height = self.viewport().height - self.covered().height;
        let y = if top < self.scroll.y || height < ROW_HEIGHT { top } else { self.scroll.y.max(top + ROW_HEIGHT - height) };
        point(self.revealed_column(column), y)
    }

    fn select(&mut self, row: usize, column: usize, cx: &mut Context<Self>) {
        if self.order.is_empty() || self.widths.is_empty() {
            return;
        }
        let selected = (row.min(self.order.len() - 1), column.min(self.widths.len() - 1));
        self.selected = Some(selected);
        self.scroll_to(self.revealed(selected), cx);
        cx.emit(GridEvent::Selected(self.selected()));
        cx.notify();
    }

    fn set_width(&mut self, column: usize, width: f32, cx: &mut Context<Self>) {
        let width = width.max(MIN_COLUMN_WIDTH);
        if self.widths[column] == width {
            return;
        }
        self.widths[column] = width;
        self.edges = logic::offsets(&self.widths);
        // The column's texts are cut to its width.
        self.texts.retain(|&(_, c), _| c as usize != column);
        self.scroll = self.clamped(self.scroll);
        cx.notify();
    }

    fn fit(&mut self, column: usize, cx: &mut Context<Self>) {
        let table = &self.table;
        let width = logic::fit_width(&table.rows, column, &table.columns[column], table.types[column].as_deref(), self.char_width, MAX_FITTED_WIDTH);
        self.set_width(column, width, cx);
    }

    /// Takes the bounds of the frame being drawn. Returns whether the frame has to be drawn again.
    fn measure(&mut self, bounds: Bounds<Pixels>) -> bool {
        let old = self.bounds;
        if old.is_some_and(|old| old.size == bounds.size) {
            self.bounds = Some(bounds);
            return false;
        }
        // A pane that opens beside or below the grid must not cover the selected cell.
        let kept = self.selected.filter(|&selected| old.is_none() || self.revealed(selected) == self.scroll);
        self.bounds = Some(bounds);
        self.scroll = self.clamped(self.scroll);
        if let Some(selected) = kept {
            self.scroll = self.clamped(self.revealed(selected));
        }
        true
    }

    fn show_scrollbars(&mut self, cx: &mut Context<Self>) {
        self.bars.set_shown(true, Instant::now());
        if !self.bars.mouse_over && self.drag.is_none() {
            self.hide_scrollbars(cx);
        }
    }

    fn hide_scrollbars(&mut self, cx: &mut Context<Self>) {
        self.hide_timer = Some(cx.spawn(async move |grid, cx| {
            cx.background_executor().timer(HIDE_SCROLLBARS).await;
            _ = grid.update(cx, |grid, cx| {
                if !grid.bars.mouse_over && grid.drag.is_none() {
                    grid.bars.set_shown(false, Instant::now());
                    cx.notify();
                }
            });
        }));
    }

    fn wheel(&mut self, event: &ScrollEvent, _: &mut Window, cx: &mut Context<Self>) {
        let delta = event.delta.pixel_delta_for_viewport(px(ROW_HEIGHT), self.viewport().map(px));
        let (mut x, mut y) = (f32::from(delta.x), f32::from(delta.y));
        if event.modifiers.shift && x == 0. {
            (x, y) = (y, 0.);
        }
        // As the lists: a gesture that drifts sideways scrolls along its main axis only.
        if y.abs() >= x.abs() { x = 0. } else { y = 0. }
        if self.scroll_to(self.scroll - point(x, y), cx) {
            cx.stop_propagation();
        }
    }

    fn key(&mut self, event: &KeyDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        let keystroke = &event.keystroke;
        let command = keystroke.modifiers.platform || keystroke.modifiers.control;
        let taken = if self.header_focus.is_focused(window) {
            self.header_key(&keystroke.key, keystroke.modifiers.alt, cx)
        } else {
            self.cell_key(&keystroke.key, command, cx)
        };
        if taken {
            cx.stop_propagation();
        }
    }

    fn header_key(&mut self, key: &str, alt: bool, cx: &mut Context<Self>) -> bool {
        let Some(last) = self.widths.len().checked_sub(1) else { return false };
        let column = self.header;
        let target = match key {
            "left" if alt => return self.resize_by(column, -KEYBOARD_RESIZE, cx),
            "right" if alt => return self.resize_by(column, KEYBOARD_RESIZE, cx),
            "enter" | "space" => {
                self.toggle_sort(column, cx);
                return true;
            }
            "left" => column.saturating_sub(1),
            "right" => (column + 1).min(last),
            "home" => 0,
            "end" => last,
            _ => return false,
        };
        self.header = target;
        self.scroll_to(point(self.revealed_column(target), self.scroll.y), cx);
        cx.notify();
        true
    }

    fn resize_by(&mut self, column: usize, delta: f32, cx: &mut Context<Self>) -> bool {
        self.set_width(column, self.widths[column] + delta, cx);
        true
    }

    fn cell_key(&mut self, key: &str, command: bool, cx: &mut Context<Self>) -> bool {
        if command && key == "c" {
            self.copy(cx);
            return self.selected.is_some();
        }
        if matches!(key, "enter" | "space") {
            if self.selected.is_some() {
                cx.emit(GridEvent::Open);
            }
            return true;
        }
        let page = ((self.viewport().height / ROW_HEIGHT) as usize).saturating_sub(1).max(1);
        let (row, column) = self.selected.unwrap_or_default();
        // `select` stops at the last row and column.
        let target = match key {
            "up" => (if command { 0 } else { row.saturating_sub(1) }, column),
            "down" => (if command { usize::MAX } else { row + 1 }, column),
            "left" => (row, if command { 0 } else { column.saturating_sub(1) }),
            "right" => (row, if command { usize::MAX } else { column + 1 }),
            "pageup" => (row.saturating_sub(page), column),
            "pagedown" => (row + page, column),
            "home" => (if command { 0 } else { row }, 0),
            "end" => (if command { usize::MAX } else { row }, usize::MAX),
            _ => return false,
        };
        let (row, column) = if self.selected.is_some() { target } else { (0, 0) };
        self.select(row, column, cx);
        true
    }

    /// The cell under a window position inside the body.
    fn cell_at(&self, position: Point<Pixels>) -> Option<(usize, usize)> {
        let at = position - self.bounds?.origin;
        let (x, y) = (f32::from(at.x) - self.gutter, f32::from(at.y) - self.header_height);
        if x < 0. || y < 0. {
            return None;
        }
        let row = ((y + self.scroll.y) / ROW_HEIGHT) as usize;
        let column = logic::visible_columns(&self.edges, x + self.scroll.x, 1., 0).start;
        (row < self.order.len() && column < self.widths.len()).then_some((row, column))
    }

    fn press_body(&mut self, event: &MouseDownEvent, _: &mut Window, cx: &mut Context<Self>) {
        let Some((row, column)) = self.cell_at(event.position) else { return };
        self.select(row, column, cx);
        if event.click_count == 2 {
            cx.emit(GridEvent::Open);
        }
    }

    fn press_handle(&mut self, column: usize, event: &MouseDownEvent, cx: &mut Context<Self>) {
        cx.stop_propagation();
        if event.click_count == 2 {
            self.drag = None;
            self.fit(column, cx);
        } else {
            self.drag = Some(Drag::Column { column, pointer: f32::from(event.position.x), width: self.widths[column] });
            cx.notify();
        }
    }

    /// The track of a scrollbar relative to the grid, when the cells overflow along `axis`.
    fn scrollbar(&self, axis: Axis) -> Option<(Bounds<f32>, Scrollbar)> {
        let (view, covered, (width, height)) = (self.viewport(), self.covered(), self.cells_size());
        let (track, bar) = match axis {
            Axis::Vertical => (
                Bounds::new(point(self.gutter + view.width - SCROLLBAR_SIZE, self.header_height), size(SCROLLBAR_SIZE, view.height - covered.height)),
                Scrollbar::new(covered.height, view.height, height + covered.height, self.scroll.y),
            ),
            Axis::Horizontal => (
                Bounds::new(point(self.gutter, self.header_height + view.height - SCROLLBAR_SIZE), size(view.width - covered.width, SCROLLBAR_SIZE)),
                Scrollbar::new(covered.width, view.width, width + covered.width, self.scroll.x),
            ),
        };
        bar.needed.then_some((track, bar))
    }

    /// Off the slider the slider jumps to the pointer. Then it follows the pointer.
    fn press_scrollbar(&mut self, axis: Axis, offset: f32, pointer: f32, cx: &mut Context<Self>) {
        let Some((_, bar)) = self.scrollbar(axis) else { return };
        if !(bar.slider_position..bar.slider_position + bar.slider_size).contains(&offset) {
            self.scroll_to(self.scroll.apply_along(axis, |_| bar.position_at(offset)), cx);
        }
        if let Some((_, state)) = self.scrollbar(axis) {
            self.drag = Some(Drag::Slider { axis, pointer, state });
            cx.notify();
        }
    }

    fn drag_to(&mut self, position: Point<Pixels>, cx: &mut Context<Self>) {
        match self.drag {
            Some(Drag::Column { column, pointer, width }) => self.set_width(column, width + f32::from(position.x) - pointer, cx),
            Some(Drag::Slider { axis, pointer, state }) => {
                let delta = f32::from(position.along(axis)) - pointer;
                self.scroll_to(self.scroll.apply_along(axis, |_| state.position_dragged(delta)), cx);
            }
            None => {}
        }
    }

    fn end_drag(&mut self, cx: &mut Context<Self>) {
        self.drag = None;
        self.hide_scrollbars(cx);
        cx.notify();
    }

    /// The cell's text cut to what its column can show. Kept, so a scroll does not cut it again.
    fn cell_text(&mut self, row: u32, column: usize) -> SharedString {
        match self.table.rows[row as usize][column].as_deref() {
            None => SharedString::new_static("NULL"),
            Some("") => SharedString::new_static("empty"),
            Some(value) => {
                if self.texts.len() >= KEPT_TEXTS {
                    self.texts.clear();
                }
                let limit = (self.widths[column] / self.char_width) as usize + 8;
                self.texts.entry((row, column as u32)).or_insert_with(|| logic::one_line(value, limit).into()).clone()
            }
        }
    }

    fn header_row(&self, columns: Range<usize>, width: f32, window: &Window, cx: &mut Context<Self>) -> impl IntoElement + use<> {
        let colors = self.colors;
        let focused = self.header_focus.is_focused(window);
        let ring = (focused && window.last_input_was_keyboard()).then_some(self.header);
        let cell = |column: usize| {
            let sorted = self.sort.filter(|sort| sort.column == column);
            let numeric = self.numeric[column];
            let kind = self.types[column].clone();
            let label = kind.as_ref().map_or_else(|| self.names[column].clone(), |kind| format!("{}, {kind}", self.names[column]).into());
            div()
                .id(("grid-column", column))
                .debug_selector(move || format!("grid-column-{column}"))
                .role(Role::ColumnHeader)
                .aria_label(label)
                .tooltip({
                    let title = self.titles[column].clone();
                    move |window, cx| match window_workbench(window, cx) {
                        Some(workbench) => workbench.read(cx).title_tooltip(title.to_string())(window, cx),
                        None => cx.new(|_| gpui::Empty).into(),
                    }
                })
                .aria_column_index(column + 1)
                .aria_description(match sorted {
                    None => "Not Sorted",
                    Some(Sort { descending: false, .. }) => "Sorted Ascending",
                    Some(_) => "Sorted Descending",
                })
                .when(focused && self.header == column, |cell| cell.aria_active_descendant())
                .absolute()
                .top_0()
                .h_full()
                .left(px(self.edges[column] - self.scroll.x))
                .w(px(self.widths[column]))
                .px(px(8.))
                .flex()
                .flex_col()
                .justify_center()
                .line_height(px(16.))
                .border_r_1()
                .border_color(colors.line)
                .on_click(cx.listener(move |grid, _, window, cx| {
                    grid.header = column;
                    grid.header_focus.focus(window, cx);
                    grid.toggle_sort(column, cx);
                }))
                .child(
                    div()
                        .flex()
                        .gap(px(4.))
                        .when(numeric, |line| line.justify_end())
                        .child(div().min_w_0().truncate().child(self.names[column].clone()))
                        .children(sorted.map(|sort| div().flex_none().text_color(colors.link).child(if sort.descending { "↓" } else { "↑" }))),
                )
                .when(self.header_height > ROW_HEIGHT, |cell| {
                    cell.child(
                        div()
                            .min_h(px(16.))
                            .w_full()
                            .truncate()
                            .when(numeric, |line| line.text_right())
                            .text_size(px(SMALL_FONT_SIZE))
                            .font_weight(FontWeight::NORMAL)
                            .children(kind),
                    )
                })
                .when(ring == Some(column), |cell| cell.child(div().absolute().inset_0().border_2().border_color(colors.accent)))
                .child(
                    div()
                        .debug_selector(move || format!("grid-resize-{column}"))
                        .absolute()
                        .top_0()
                        .bottom_0()
                        .right_0()
                        .w(px(RESIZE_HANDLE))
                        .cursor(CursorStyle::ResizeColumn)
                        .block_mouse_except_scroll()
                        .hover(move |handle| handle.bg(colors.accent))
                        .on_mouse_down(MouseButton::Left, cx.listener(move |grid, event, _, cx| grid.press_handle(column, event, cx))),
                )
        };
        let cells: Vec<_> = columns.map(cell).collect();
        div()
            .id("grid-header")
            .role(Role::Row)
            .aria_row_index(0)
            .track_focus(&self.header_focus)
            .absolute()
            .top_0()
            .left_0()
            .w(px(width))
            .h(px(self.header_height))
            .bg(colors.header)
            .font_weight(FontWeight::SEMIBOLD)
            .border_b_1()
            .border_color(colors.line)
            .child(self.cells_box().children(cells))
            .child(
                self.gutter_box(colors.header)
                    .id("grid-corner")
                    .role(Role::ColumnHeader)
                    .aria_label("Row")
                    .aria_column_index(0)
                    .line_height(px(self.header_height - 1.))
                    .child("#"),
            )
    }

    /// Clips the cells at the gutter, which a theme can make translucent.
    fn cells_box(&self) -> gpui::Div {
        div().absolute().top_0().bottom_0().right_0().left(px(self.gutter)).overflow_hidden()
    }

    fn gutter_box(&self, background: Rgba) -> gpui::Div {
        div()
            .absolute()
            .top_0()
            .bottom_0()
            .left_0()
            .w(px(self.gutter))
            .px(px(8.))
            .bg(background)
            .text_color(self.colors.muted)
            .text_right()
            .whitespace_nowrap()
            .border_r_1()
            .border_color(self.colors.line)
    }

    /// `tree` is `Some` while an accessibility client reads the window, with whether the cells have the focus.
    fn row(&mut self, index: usize, columns: Range<usize>, width: f32, tree: Option<bool>, cx: &mut Context<Self>) -> AnyElement {
        let colors = self.colors;
        let source = self.order[index];
        let cells: Vec<AnyElement> = columns.map(|column| self.cell(index, column, tree, cx)).collect();
        let row = div()
            .absolute()
            .top(px(index as f32 * ROW_HEIGHT - self.scroll.y))
            .left_0()
            .w(px(width))
            .h(px(ROW_HEIGHT))
            .border_b_1()
            .border_color(colors.line)
            .when_some(colors.hover, |row, hover| row.hover(move |row| row.bg(hover)))
            .child(self.cells_box().children(cells));
        let number = self.gutter_box(colors.gutter).child(SharedString::from((source + 1).to_string()));
        if tree.is_none() {
            return row.child(number).into_any_element();
        }
        row.id(("grid-row", source as usize))
            .role(Role::Row)
            .aria_row_index(index + 1)
            .aria_selected(self.selected.is_some_and(|(row, _)| row == index))
            .child(number.id("grid-number").role(Role::RowHeader).aria_label((source + 1).to_string()).aria_column_index(0))
            .into_any_element()
    }

    fn cell(&mut self, index: usize, column: usize, tree: Option<bool>, cx: &mut Context<Self>) -> AnyElement {
        let colors = self.colors;
        let source = self.order[index];
        let text = self.cell_text(source, column);
        let value = self.table.rows[source as usize][column].as_deref();
        let selected = self.selected == Some((index, column));
        let cell = div()
            .debug_selector(move || format!("grid-cell-{index}-{column}"))
            .absolute()
            .top_0()
            .h_full()
            .left(px(self.edges[column] - self.scroll.x))
            .w(px(self.widths[column]))
            .px(px(8.))
            .truncate()
            .border_r_1()
            .border_color(colors.line)
            .when(self.numeric[column], |cell| cell.text_right())
            .when(value.is_none(), |cell| cell.italic().text_color(colors.muted))
            .when(value == Some(""), |cell| cell.text_size(px(SMALL_FONT_SIZE)).text_color(colors.muted))
            .when(selected, |cell| cell.when_some(colors.selection, |cell, selection| cell.bg(selection)))
            .child(text)
            .when(selected, |cell| cell.child(div().absolute().inset_0().border_2().border_color(colors.accent)));
        let Some(focused) = tree else { return cell.into_any_element() };
        let grid = cx.entity();
        cell.id(column)
            .role(Role::GridCell)
            .aria_label(match value {
                None => "NULL".into(),
                Some("") => "Empty String".into(),
                Some(value) => logic::one_line(value, LABEL_LIMIT),
            })
            .aria_column_index(column + 1)
            .aria_selected(selected)
            .when(focused && selected, |cell| cell.aria_active_descendant())
            .on_a11y_action(Action::Click, move |_, _, cx| grid.update(cx, |grid, cx| grid.select(index, column, cx)))
            .into_any_element()
    }

    /// Measures the grid, draws its scrollbars, and follows the pointer while a slider or a column edge is dragged.
    fn layer(&self, cx: &mut Context<Self>) -> impl IntoElement + use<> {
        let now = Instant::now();
        let (opacity, shown, animating) = (self.bars.opacity(now), self.bars.shown, self.bars.in_transition(now));
        let colors = [self.colors.slider, self.colors.slider_hover, self.colors.slider_active].map(|color| Rgba { a: color.a * opacity, ..color });
        let bars = [Axis::Vertical, Axis::Horizontal].map(|axis| self.scrollbar(axis).map(|(track, bar)| (axis, track, bar)));
        let drag = self.drag;
        let grid = cx.entity();
        let measured = grid.clone();
        canvas(
            move |bounds, window, cx| {
                if measured.update(cx, |grid, _| grid.measure(bounds)) {
                    redraw_after_frame(window, cx);
                }
                bars.into_iter()
                    .flatten()
                    // An invisible scrollbar takes no pointer events, as in the lists.
                    .filter(|_| shown || animating)
                    .map(|(axis, track, bar)| {
                        let track = track.map(px) + bounds.origin;
                        (window.insert_hitbox(track, if shown { HitboxBehavior::BlockMouseExceptScroll } else { HitboxBehavior::Normal }), axis, bar)
                    })
                    .collect::<Vec<_>>()
            },
            move |_, tracks, window, _| paint_scrollbars(&grid, &tracks, drag, colors, animating, shown, window),
        )
        .absolute()
        .inset_0()
    }
}

fn paint_scrollbars(
    grid: &Entity<DataGrid>, tracks: &[(Hitbox, Axis, Scrollbar)], drag: Option<Drag>, [idle, hovered, active]: [Rgba; 3], animating: bool, shown: bool,
    window: &mut Window,
) {
    let mut sliders = Vec::with_capacity(tracks.len());
    for (hitbox, axis, bar) in tracks {
        let track = hitbox.bounds;
        let slider = Bounds::new(
            track.origin.apply_along(*axis, |start| start + px(bar.slider_position)),
            track.size.apply_along(*axis, |_| px(bar.slider_size)),
        );
        let color = match drag {
            Some(Drag::Slider { axis: dragged, .. }) if dragged == *axis => active,
            _ if slider.contains(&window.mouse_position()) => hovered,
            _ => idle,
        };
        window.paint_quad(fill(slider, color).corner_radii(px(SLIDER_RADIUS)));
        sliders.push(slider);
    }
    if animating {
        window.request_animation_frame();
    }
    if matches!(drag, Some(Drag::Column { .. })) {
        window.set_window_cursor_style(CursorStyle::ResizeColumn);
    }
    let over_slider = move |position: Point<Pixels>| sliders.iter().any(|slider| slider.contains(&position));
    let painted_over = over_slider(window.mouse_position());
    let moved = grid.clone();
    // Capture phase: the pointer leaves the grid during a drag.
    window.on_mouse_event(move |event: &MouseMoveEvent, phase, _, cx| {
        if phase != DispatchPhase::Capture {
            return;
        }
        if moved.read(cx).drag.is_none() {
            if over_slider(event.position) != painted_over {
                moved.update(cx, |_, cx| cx.notify());
            }
            return;
        }
        // The button can come up outside the window.
        let pressed = event.pressed_button == Some(MouseButton::Left);
        moved.update(cx, |grid, cx| if pressed { grid.drag_to(event.position, cx) } else { grid.end_drag(cx) });
    });
    let released = grid.clone();
    window.on_mouse_event(move |event: &MouseUpEvent, phase, _, cx| {
        if phase == DispatchPhase::Capture && event.button == MouseButton::Left && released.read(cx).drag.is_some() {
            released.update(cx, |grid, cx| grid.end_drag(cx));
        }
    });
    if !shown {
        return;
    }
    let tracks = tracks.to_vec();
    let pressed = grid.clone();
    window.on_mouse_event(move |event: &MouseDownEvent, phase, window, cx| {
        if phase != DispatchPhase::Bubble || event.button != MouseButton::Left {
            return;
        }
        let Some((track, axis, _)) = tracks.iter().find(|(hitbox, ..)| hitbox.is_hovered(window)) else { return };
        let pointer = event.position.along(*axis);
        let offset = f32::from(pointer - track.bounds.origin.along(*axis));
        cx.stop_propagation();
        pressed.update(cx, |grid, cx| grid.press_scrollbar(*axis, offset, f32::from(pointer), cx));
    });
}

impl Render for DataGrid {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let colors = self.colors;
        // Before the first frame the window is the only bound.
        let area = self.bounds.map_or_else(|| window.viewport_size(), |bounds| bounds.size).map(f32::from);
        let rows = logic::visible_rows(self.order.len(), ROW_HEIGHT, self.scroll.y, (area.height - self.header_height).max(0.), 1);
        let columns = logic::visible_columns(&self.edges, self.scroll.x, (area.width - self.gutter).max(0.), 1);
        #[cfg(test)]
        {
            self.drawn = (rows.clone(), columns.clone());
        }
        let width = (self.gutter + self.cells_size().0 - self.scroll.x).min(area.width);
        // Ids, labels and actions exist for the accessibility tree only, and a frame has hundreds of cells.
        let tree = window.is_a11y_active().then(|| self.focus.is_focused(window));
        let lines: Vec<AnyElement> = rows.map(|index| self.row(index, columns.clone(), width, tree, cx)).collect();
        let ring = self.focus.is_focused(window) && window.last_input_was_keyboard();
        div()
            .id("database-grid")
            .role(Role::Grid)
            .aria_label("Query Results")
            .aria_row_count(self.order.len() + 1)
            .aria_column_count(self.widths.len() + 1)
            .track_focus(&self.focus)
            .relative()
            .size_full()
            .overflow_hidden()
            .bg(colors.surface)
            .text_color(colors.foreground)
            .font_family(self.font.clone())
            .text_size(px(FONT_SIZE))
            .line_height(px(ROW_HEIGHT - 1.))
            .cursor_default()
            .on_key_down(cx.listener(Self::key))
            .on_scroll(cx.listener(Self::wheel))
            .on_hover(cx.listener(|grid, over: &bool, _, cx| {
                grid.bars.mouse_over = *over;
                grid.show_scrollbars(cx);
                cx.notify();
            }))
            .when(!self.widths.is_empty(), |el| {
                el.child(
                    div()
                        .absolute()
                        .top(px(self.header_height))
                        .left_0()
                        .right_0()
                        .bottom_0()
                        .overflow_hidden()
                        .on_mouse_down(MouseButton::Left, cx.listener(Self::press_body))
                        .children(lines),
                )
                .child(self.header_row(columns, width, window, cx))
            })
            .child(self.layer(cx))
            .when(ring, |el| el.child(div().absolute().inset_0().border_1().border_color(colors.accent)))
    }
}
