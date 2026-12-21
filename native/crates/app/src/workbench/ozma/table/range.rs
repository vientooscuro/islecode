//! OzmaCRM Table.vue moveCursor, expandSelection and copySelectedCells.
//! Coordinates are in the current Grid projection, never in response order.
use super::super::{Layout, TabId, Ticket};
use super::{Grid, Model, Projection, TECHNICAL, View, Workbench};
use gpui::{
    ClickEvent, ClipboardItem, Context, Div, FocusHandle, Keystroke, MouseButton, MouseDownEvent, MouseMoveEvent, MouseUpEvent,
    Pixels, Point, Stateful, Window, point, prelude::*, px,
};
use std::{ops::RangeInclusive, rc::Rc};

const MAX_CELLS: usize = 10_000;
const MAX_BYTES: usize = 4 * 1024 * 1024;

#[derive(Clone, Copy, PartialEq, Eq)]
struct Pos {
    row: usize,
    col: usize,
}

pub(in crate::workbench::ozma) struct Selection {
    ticket: Ticket,
    scope: usize,
    epoch: u64,
    anchor: Pos,
    cursor: Pos,
    pub(super) focus: FocusHandle,
    down: Option<Point<Pixels>>,
    extending: bool,
}

impl Selection {
    fn rows(&self) -> RangeInclusive<usize> {
        self.anchor.row.min(self.cursor.row)..=self.anchor.row.max(self.cursor.row)
    }

    fn cols(&self) -> RangeInclusive<usize> {
        self.anchor.col.min(self.cursor.col)..=self.anchor.col.max(self.cursor.col)
    }

    pub(super) fn highlight(&self, row: usize, col: usize) -> Option<bool> {
        (self.rows().contains(&row) && self.cols().contains(&col)).then_some(self.cursor == Pos { row, col })
    }

    fn copy(&self, grid: &Grid, model: &Model) -> Result<ClipboardItem, &'static str> {
        let rows = &grid.rows[self.rows()];
        let cols = &grid.cols[self.cols()];
        if rows.len().saturating_mul(cols.len()) > MAX_CELLS {
            return Err("Select fewer cells to copy.");
        }
        let mut text = String::new();
        for &row in rows {
            for (index, &col) in cols.iter().enumerate() {
                if index != 0 {
                    text.push('\t');
                }
                if let Some(value) = model.inspection_text(row, col) {
                    if value.starts_with('"') || value.contains(['\t', '\r', '\n']) {
                        text.push('"');
                        text.push_str(&value.replace('"', "\"\""));
                        text.push('"');
                    } else {
                        text.push_str(&value);
                    }
                }
                if text.len() >= MAX_BYTES {
                    return Err("The selected text exceeds 4 MiB.");
                }
            }
            text.push('\n');
        }
        Ok(ClipboardItem::new_string(text))
    }
}

impl View {
    fn range_grid(&self, scope: usize) -> Option<&Grid> {
        if !self.visible() || !self.idle() || self.calendar.is_some() || self.input.view.marked.is_some()
            || self.live.inflight.is_some() || self.model_at(scope).is_none() || self.detail_at(scope).is_some()
            || self.layout_at(scope) != Layout::Table || !self.allows_actions_at(scope)
            || self.expanded_scope().is_some_and(|parent| !self.nested.contains(parent, scope))
        {
            return None;
        }
        let grid = self.grid_at(scope);
        (!grid.sizes_open && !grid.columns.open && !grid.columns.layouts).then_some(grid)
    }

    fn current_range(&self) -> Option<&Selection> {
        let range = self.range.as_deref()?;
        if range.ticket != self.ticket() || range.epoch != self.range_grid(range.scope)?.epoch {
            return None;
        }
        Some(range)
    }

    pub(super) fn table_range(&self, scope: usize) -> Option<&Selection> {
        self.current_range().filter(|range| range.scope == scope)
    }

    pub(in crate::workbench::ozma) fn range_focus(&self) -> Option<&FocusHandle> {
        self.current_range().map(|range| &range.focus)
    }

    pub(in crate::workbench::ozma) fn extending_range(&self, scope: usize, click: &ClickEvent) -> bool {
        matches!(click, ClickEvent::Mouse(_)) && self.table_range(scope).is_some_and(|range| range.extending)
    }
}

impl Projection {
    // Hit-test only the viewport. The stacked technical columns and row tools
    // are outside the range, including when scrolled over a data cell.
    fn hit(&self, grid: &Grid, pos: Point<Pixels>) -> Option<Pos> {
        let viewport = grid.list.viewport_bounds();
        if pos.y < viewport.top() || pos.y >= viewport.bottom() {
            return None;
        }
        let x = f32::from(pos.x - grid.scroll.bounds().left());
        let mut left = TECHNICAL * (u8::from(self.selection) + u8::from(self.links)) as f32;
        if x < left || x >= self.viewport - self.tools {
            return None;
        }
        let mut scroll = self.fixed + self.scroll;
        let col = self.columns.iter().position(|column| {
            let start = if column.pinned { &mut left } else { &mut scroll };
            let hit = x >= *start && x < *start + column.width && (column.pinned || x >= self.fixed);
            *start += column.width;
            hit
        })?;
        for row in grid.list.logical_scroll_top().item_ix..grid.rows.len() {
            let bounds = grid.list.bounds_for_item(row)?;
            if pos.y < bounds.bottom() {
                return Some(Pos { row, col });
            }
        }
        None
    }

    fn reveal(&self, grid: &Grid, pos: Pos) {
        grid.list.scroll_to_reveal_item(pos.row);
        let column = &self.columns[pos.col];
        if column.pinned {
            return;
        }
        let start = self.columns[..pos.col].iter().filter(|c| !c.pinned).map(|c| c.width).sum::<f32>();
        let space = (self.viewport - self.fixed - self.tools).max(0.);
        let x = (-self.scroll).clamp(start - (space - column.width).max(0.), start);
        grid.scroll.set_offset(point(-px(x).min(grid.scroll.max_offset().x), px(0.)));
    }
}

impl Workbench {
    pub(super) fn ozma_range_events(&self, table: Stateful<Div>, view: &View, scope: usize, projection: Rc<Projection>, cx: &Context<Self>) -> Stateful<Div> {
        let release = move |wb: &mut Workbench, event: &MouseUpEvent, _: &mut Window, _: &mut Context<Self>| {
            if event.button == MouseButton::Left
                && let Some(view) = wb.ozma.as_ref().filter(|v| v.range.as_ref().is_some_and(|r| r.scope == scope && r.down.is_some()))
                && let Some(range) = wb.ozma.get_mut(view.tab).and_then(|v| v.range.as_mut())
            {
                range.down = None;
            }
        };
        table
            .when_some(view.table_range(scope), |table, range| table.track_focus(&range.focus))
            .capture_any_mouse_up(self.ozma_listener(cx, release))
            .on_mouse_up_out(MouseButton::Left, self.ozma_listener(cx, release))
            .map(|table| self.ozma_range_pointer(table, scope, projection, cx))
    }

    pub(super) fn ozma_range_pointer<E: InteractiveElement>(&self, table: E, scope: usize, projection: Rc<Projection>, cx: &Context<Self>) -> E {
        let down = projection.clone();
        table
            .on_mouse_down(MouseButton::Left, self.ozma_listener(cx, move |wb, event: &MouseDownEvent, window, cx| {
                let Some(view) = wb.ozma.as_mut() else { return };
                let Some(grid) = view.range_grid(scope) else { return };
                let mods = event.modifiers;
                let Some(pos) = down.hit(grid, event.position).filter(|_| !mods.alt && !mods.control && !mods.platform) else {
                    view.range = None;
                    return;
                };
                let previous = view.table_range(scope);
                let anchor = previous.filter(|_| mods.shift).map_or(pos, |range| range.anchor);
                let focus = previous.map_or_else(|| cx.focus_handle(), |range| range.focus.clone());
                window.prevent_default();
                window.focus(&focus, cx);
                view.range = Some(Box::new(Selection {
                    ticket: view.ticket(), scope, epoch: grid.epoch, anchor, cursor: pos,
                    focus, down: Some(event.position), extending: mods.shift,
                }));
                cx.notify();
            }))
            .on_mouse_move(self.ozma_listener(cx, move |wb, event: &MouseMoveEvent, _, cx| {
                if !event.dragging() {
                    return;
                }
                let Some(view) = wb.ozma.as_ref() else { return };
                let Some(range) = view.table_range(scope) else { return };
                let Some(start) = range.down else { return };
                let Some(pos) = projection.hit(view.grid_at(scope), event.position) else { return };
                let delta = event.position - start;
                if pos == range.cursor && (range.extending || delta.x.abs().max(delta.y.abs()) < px(4.)) {
                    return;
                }
                let range = wb.ozma.as_mut().unwrap().range.as_mut().unwrap();
                range.extending = true;
                range.cursor = pos;
                cx.notify();
            }))
    }

    fn focused_range(&self, window: &Window) -> Option<(&View, &Selection)> {
        let view = self.ozma.as_ref()?;
        if !self.workspace_trust.is_trusted() || self.quick_inputs.current().is_some() || self.ozma.draining()
            || !self.ozma.selected(view.tab) || self.editors.active_tab().and_then(TabId::of) != Some(view.tab)
        {
            return None;
        }
        let range = view.current_range()?;
        range.focus.is_focused(window).then_some((view, range))
    }

    pub(in crate::workbench) fn ozma_range_clipboard(&mut self, command: &str, window: &Window, cx: &mut Context<Self>) -> bool {
        if command != "editor.action.clipboardCopyAction" {
            return false;
        }
        let Some((view, range)) = self.focused_range(window) else { return false };
        match range.copy(view.grid_at(range.scope), view.model_at(range.scope).unwrap()) {
            Ok(item) => cx.write_to_clipboard(item),
            Err(message) => self.ozma_error(message, cx),
        }
        true
    }

    pub(in crate::workbench::ozma) fn ozma_range_key(&mut self, key: &Keystroke, window: &mut Window, cx: &mut Context<Self>) -> bool {
        let mods = key.modifiers;
        if mods.alt {
            return false;
        }
        if mods.platform || mods.control {
            return key.key == "c" && !mods.shift && mods.platform != mods.control
                && self.ozma_range_clipboard("editor.action.clipboardCopyAction", window, cx);
        }
        let Some((view, range)) = self.focused_range(window) else { return false };
        let scope = range.scope;
        let grid = view.grid_at(scope);
        let model = view.model_at(scope).unwrap();
        let mut pos = range.cursor;
        match key.key.as_str() {
            "left" => pos.col = pos.col.saturating_sub(1),
            "right" => pos.col = (pos.col + 1).min(grid.cols.len() - 1),
            "up" => pos.row = pos.row.saturating_sub(1),
            "down" => pos.row = (pos.row + 1).min(grid.rows.len() - 1),
            "pageup" => pos.row = pos.row.saturating_sub(5),
            "pagedown" => pos.row = (pos.row + 5).min(grid.rows.len() - 1),
            "enter" | "f2" if !mods.shift => {
                let (row, col) = (grid.rows[pos.row], grid.cols[pos.col]);
                if model.rows[row][col].select_allowed && !model.table_disabled(row, col) && model.attr(row, col, "visible") != false {
                    self.ozma_edit_at(scope, row, col, window, cx);
                }
                return true;
            }
            "escape" => {
                self.ozma.as_mut().unwrap().range = None;
                window.focus(&self.editor_focus, cx);
                cx.notify();
                return true;
            }
            _ => return false,
        }
        Projection::new(view, model).reveal(grid, pos);
        let range = self.ozma.as_mut().unwrap().range.as_mut().unwrap();
        range.cursor = pos;
        if !mods.shift {
            range.anchor = pos;
        }
        cx.notify();
        true
    }
}
