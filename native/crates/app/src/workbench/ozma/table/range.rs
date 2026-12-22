//! OzmaCRM Table.vue moveCursor, expandSelection and copySelectedCells.
//! Coordinates are in the current Grid projection, never in response order.
mod clipboard;
pub(in crate::workbench::ozma) use clipboard::References;
use super::super::{Layout, TabId, Ticket};
use super::{Grid, Model, Projection, TECHNICAL, View, Workbench};
use gpui::{
    ClickEvent, Context, Div, FocusHandle, Keystroke, MouseButton, MouseDownEvent, MouseMoveEvent, MouseUpEvent,
    Pixels, Point, Stateful, Window, point, prelude::*, px,
};
use std::{ops::RangeInclusive, rc::Rc};

#[derive(Clone, Copy, PartialEq, Eq)]
struct Pos {
    row: usize,
    col: usize,
}

#[derive(Clone)]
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

    // Grid::can_replace_cells guarantees an unfiltered, unsorted source projection.
    // Only the original placement or an independent child can keep its coordinates.
    pub(in crate::workbench::ozma) fn survives_replacements(&self, view: &View, old: &Model, page: &Model, indices: &[usize]) -> bool {
        let same = self.scope == old.scope;
        if self.down.is_some() || view.cache.stale
            || !same && (self.scope == 0 || old.scope == 0 || view.nested.contains(self.scope, old.scope) || view.nested.contains(old.scope, self.scope))
            || [self.scope, old.scope].into_iter().any(|scope| {
                view.range_grid(scope).is_none_or(|grid| grid.pending_search || !grid.filter.is_empty() || grid.local_filter || grid.order.is_some())
            })
        {
            return false;
        }
        let selected = self.rows();
        indices.iter().enumerate().all(|(index, &row)| {
            !(same && selected.contains(&row)) && old.same_record(row, page, index)
                && old.rows[row].iter().zip(&page.rows[index]).enumerate().all(|(col, (a, b))| {
                    a.origin == b.origin && a.binding() == b.binding() && a.select_allowed == b.select_allowed && a.editable == b.editable
                        && (old.column_attrs[col]["entry_id"] != true || old.value(row, col) == page.value(index, col))
                })
        }) && !view.model_at(self.scope).unwrap().shares_fields(selected, page)
    }

    pub(super) fn highlight(&self, row: usize, col: usize) -> Option<bool> {
        (self.rows().contains(&row) && self.cols().contains(&col)).then_some(self.cursor == Pos { row, col })
    }
}

impl View {
    pub(in crate::workbench::ozma) fn discard_range_on_schema_change(&mut self) {
        if self.range.as_ref().is_some_and(|range| self.schema_pending(range.scope)) {
            self.range = None;
        }
    }

    fn range_grid(&self, scope: usize) -> Option<&Grid> {
        if !self.visible() || !self.idle() || self.calendar.is_some() || self.input.view.marked.is_some()
            || self.live.inflight.is_some() || self.schema_pending(scope) || self.model_at(scope).is_none() || self.detail_at(scope).is_some()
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
        // Keep GPUI's focus node and highlight while awaiting a delta.
        // Escape can release it, but no command may use the pending coordinates.
        if let Some(refresh) = &self.live.inflight {
            let range = self.range.as_deref()?;
            return (range.scope == scope && range.down.is_none() && !refresh.schema() && !self.cache.stale
                && self.visible() && range.ticket == self.ticket() && self.model_at(scope).is_some()
                && range.epoch == self.grid_at(scope).epoch).then_some(range);
        }
        self.current_range().filter(|range| range.scope == scope)
    }

    pub(in crate::workbench::ozma) fn focused_table_range(&self, window: &Window) -> Option<&Selection> {
        let range = self.table_range(self.range.as_deref()?.scope)?;
        range.focus.is_focused(window).then_some(range)
    }

    pub(in crate::workbench::ozma) fn restore_live_range(&mut self, mut range: Box<Selection>) {
        let Some(grid) = self.range_grid(range.scope) else { return };
        range.ticket = self.ticket();
        range.epoch = grid.epoch;
        range.extending = false;
        self.range = Some(range);
    }

    pub(in crate::workbench::ozma) fn range_focus(&self) -> Option<&FocusHandle> {
        self.current_range().map(|range| &range.focus)
    }

    pub(in crate::workbench::ozma) fn focused_range_scope(&self, window: &Window) -> Option<usize> {
        let range = self.current_range()?;
        range.focus.is_focused(window).then_some(range.scope)
    }

    // While a text editor owns focus, mouse-down cannot move the cursor.
    // Once its draft is accepted, follow the newly clicked field in the new projection.
    pub(in crate::workbench::ozma) fn follow_edited_cell(&mut self, scope: usize, row: Option<usize>, col: usize, cx: &Context<Workbench>) {
        self.range = row.and_then(|row| {
            let model = self.model_at(scope)?;
            model.rows.get(row)?.get(col)?;
            let grid = self.range_grid(scope)?;
            // Grid's stable sort (including appends) keeps equal keys in response order.
            let row = grid.rows.binary_search_by(|&other| {
                grid.order.map_or(std::cmp::Ordering::Equal, |order| super::compare(model, order, other, row))
                    .then(other.cmp(&row))
            }).ok()?;
            let col = grid.cols.iter().position(|&index| index == col)?;
            let pos = Pos { row, col };
            Some(Box::new(Selection {
                ticket: self.ticket(), scope, epoch: grid.epoch, anchor: pos, cursor: pos,
                focus: cx.focus_handle(), down: None, extending: false,
            }))
        });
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
        // A newly loaded child can receive a click before the first post-layout redraw.
        let bounds = grid.scroll.bounds();
        let x = f32::from(pos.x - bounds.left());
        let mut left = TECHNICAL * (u8::from(self.selection) + u8::from(self.links)) as f32;
        if x < left || x >= f32::from(bounds.size.width) - self.tools {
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

    pub(super) fn ozma_range_pointer<E: InteractiveElement + FluentBuilder>(&self, table: E, scope: usize, projection: Rc<Projection>, cx: &Context<Self>) -> E {
        let down = projection.clone();
        let ticket = self.ozma.as_ref().and_then(|view| view.range.as_ref().map(|range| range.ticket));
        table
            // Normal listeners are suspended during a read. A new press may
            // cancel the old paste target, never hit-test or edit the old page.
            .when_some(ticket, |table, ticket| table.capture_any_mouse_down(cx.listener(move |wb, _, _, cx| {
                if wb.workspace_trust.is_trusted() && !wb.ozma.draining() && wb.ozma.selected(ticket.tab)
                    && let Some(view) = wb.ozma.get_mut(ticket.tab)
                    && view.ticket() == ticket && view.live.inflight.is_some() && view.range.take().is_some()
                {
                    cx.notify();
                }
            })))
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
        self.focused_table(window).filter(|(view, _)| view.live.inflight.is_none())
    }

    fn focused_table(&self, window: &Window) -> Option<(&View, &Selection)> {
        let view = self.ozma.as_ref()?;
        let range = view.focused_table_range(window)?;
        if !self.workspace_trust.is_trusted() || self.quick_inputs.current().is_some() || self.ozma.draining()
            || self.marked_text.is_some() || self.input_composing()
            || !self.ozma.selected(view.tab) || self.editors.active_tab().and_then(TabId::of) != Some(view.tab)
        {
            return None;
        }
        Some((view, range))
    }

    pub(in crate::workbench::ozma) fn ozma_range_key(&mut self, key: &Keystroke, window: &mut Window, cx: &mut Context<Self>) -> bool {
        let mods = key.modifiers;
        if mods.alt {
            // The selection has the focus, not the cell, whose own handler does not see the key.
            if key.key != "enter" || mods.shift || mods.control || mods.platform {
                return false;
            }
            let Some((view, range)) = self.focused_range(window) else { return false };
            let (scope, grid) = (range.scope, view.grid_at(range.scope));
            return self.ozma_show_value(scope, grid.rows[range.cursor.row], grid.cols[range.cursor.col], window, cx);
        }
        if mods.platform || mods.control {
            let command = match key.key.as_str() {
                "c" => "editor.action.clipboardCopyAction",
                "x" => "editor.action.clipboardCutAction",
                "v" => "editor.action.clipboardPasteAction",
                _ => return false,
            };
            return !mods.shift && mods.platform != mods.control && self.ozma_range_clipboard(command, window, cx);
        }
        if !mods.shift && matches!(key.key.as_str(), "backspace" | "delete") {
            return self.ozma_range_clipboard("deleteRight", window, cx);
        }
        let Some((view, range)) = self.focused_table(window) else { return false };
        if view.live.inflight.is_some() && key.key != "escape" {
            if matches!(key.key.as_str(), "left" | "right" | "up" | "down" | "pageup" | "pagedown" | "space" | "enter" | "f2") {
                self.ozma.as_mut().unwrap().range = None;
                cx.notify();
                return true;
            }
            return false;
        }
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
                if model.public_field(row, col) && !model.table_disabled(row, col) {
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
        Projection::new(view, model, self.ozma_flexible_table(view), self.ozma_tools_float(view), cx.has_active_drag()).reveal(grid, pos);
        let range = self.ozma.as_mut().unwrap().range.as_mut().unwrap();
        range.cursor = pos;
        if !mods.shift {
            range.anchor = pos;
        }
        cx.notify();
        true
    }
}
