//! Table.vue's column chooser and resize handles. Keep local overrides across page changes
//! only while the same query and projection are active. Never reveal a metadata-hidden field.
use super::super::design::{FIELD_RADIUS, PANEL_RADIUS, SMALL, TIGHT};
use super::super::{Design, Ticket, chrome::label};
use super::{Grid, Model, Projection, View, Workbench, fit::MANUAL_MAX};
use gpui::{AnyElement, ClickEvent, Context, DragMoveEvent, MouseButton, MouseDownEvent, Render, Role, Window, div, prelude::*, px};
use std::{collections::{BTreeMap, BTreeSet, HashSet}, rc::Rc};

#[derive(Clone)]
enum Width {
    Drag(f32),
    Fit(f32, Design),
}

#[derive(Clone, Default)]
pub(in crate::workbench::ozma) struct Columns {
    pub open: bool,
    pub layouts: bool,
    names: Vec<String>,
    hidden: BTreeSet<usize>,
    widths: BTreeMap<usize, Width>,
}

impl Columns {
    pub(super) fn width(&self, col: usize) -> Option<f32> {
        match self.widths.get(&col)? {
            Width::Drag(w) | Width::Fit(w, _) => Some(*w),
        }
    }

    pub(super) fn reconcile(&mut self, model: &Model) -> bool {
        self.open = false;
        let names = model.column_info.iter().map(|col| col["name"].as_str().unwrap_or_default());
        if self.names.iter().map(String::as_str).eq(names.clone()) {
            return true;
        }
        self.names = names.map(str::to_owned).collect();
        self.hidden.clear();
        self.widths.clear();
        false
    }
}

fn required(model: &Model, col: usize) -> bool {
    let name = &model.column_info[col]["name"];
    model.attrs["editorial_required_columns"].as_array().is_some_and(|cols| cols.contains(name))
}

impl Model {
    pub(super) fn fixed(&self, col: usize) -> bool {
        crate::contextkey::truthy(self.column_attr(col, "fixed")) || required(self, col)
    }
}

// Take both ends and the current screen of the sorted, filtered projection once.
fn fit_rows(rows: &[usize], first: usize) -> impl Iterator<Item = usize> + Clone + '_ {
    let n = rows.len();
    let (head, tail) = if n <= 128 { (n, n) } else { (32, n - 32) };
    let top = first.min(tail.saturating_sub(64)).max(head);
    rows[..head].iter().chain(&rows[top..(top + 64).min(tail)]).chain(&rows[tail..]).copied()
}

impl Grid {
    pub(super) fn project(&mut self, model: &Model) {
        self.cols = (0..model.columns.len())
            .filter(|&c| model.column_visible(c) && (!self.columns.hidden.contains(&c) || required(model, c)))
            .collect();
        self.cols.sort_by_key(|&col| !model.fixed(col));
        if self.order.is_some_and(|(col, _)| !self.cols.contains(&col)) {
            self.order = None
        }
        self.refresh(model);
    }

    fn fit_columns(&mut self, model: &Model, design: Design, only: Option<usize>) {
        let rows = fit_rows(&self.rows, self.list.logical_scroll_top().item_ix);
        for &col in &self.cols {
            if only.is_none_or(|target| target == col) {
                let width = model.content_width(col, rows.clone(), design);
                self.columns.widths.insert(col, Width::Fit(width, design));
            }
        }
        self.list.remeasure();
    }

    // Deferred lookups replace short IDs after an explicit fit. Only grow for changed
    // cells still in the sample. Dragging or resetting replaces the fit entirely.
    pub(super) fn widen_fitted_labels(&mut self, model: &Model, cells: &[(usize, usize, u16)]) -> bool {
        if self.columns.widths.is_empty() {
            return false;
        }
        let mut sample = None;
        let mut resized = false;
        for &(row, col, _) in cells {
            let Some(Width::Fit(width, design)) = self.columns.widths.get_mut(&col) else { continue };
            if *width >= f32::from(MANUAL_MAX) {
                continue;
            }
            let sampled = sample.get_or_insert_with(|| fit_rows(&self.rows, self.list.logical_scroll_top().item_ix).collect::<HashSet<_>>());
            if sampled.contains(&row) && self.cols.contains(&col) {
                let next = f32::from(model.cell_width(row, col, *design).min(MANUAL_MAX));
                if next > *width {
                    *width = next;
                    resized = true;
                }
            }
        }
        resized
    }

    fn toggle(&mut self, model: &Model, col: usize) {
        if required(model, col) || !model.column_visible(col) {
            return;
        }
        if !self.columns.hidden.remove(&col) {
            if self.cols.len() <= 1 {
                return;
            }
            self.columns.hidden.insert(col);
        }
        self.project(model)
    }
}

#[derive(Clone)]
struct Resize {
    scope: usize,
    ticket: Ticket,
    col: usize,
    layout: Rc<Projection>,
}

impl Render for Resize {
    fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
        div()
    }
}

impl Workbench {
    pub(super) fn ozma_resize_column(&self, view: &View, scope: usize, col: usize, w: f32, layout: &Rc<Projection>, cx: &mut Context<Self>) -> AnyElement {
        let p = self.ozma_palette();
        let design = view.design;
        let ticket = view.ticket();
        // The first DragMoveEvent arrives one mouse move after the gesture starts.
        // Freeze the geometry now, before a live update can replace the ticket.
        let begin = self.ozma_listener(cx, |wb, drag: &Resize, _, _| {
            if let Some(view) = wb.ozma.as_mut().filter(|v| v.matches(&drag.ticket))
                && let Some((_, grid)) = view.grid_data(drag.scope)
            {
                grid.resizing = Rc::downgrade(&drag.layout);
            }
        });
        div()
            .id(("ozma-resize", col))
            .debug_selector(move || format!("ozma-resize-{col}"))
            .absolute()
            .right_0()
            .top_0()
            .h_full()
            .w(px(6.))
            .cursor_col_resize()
            .tooltip(self.title_tooltip(label(
                "Drag to resize. Double-click to reset. Shift+double-click to fit this column using up to 128 rows.",
            )))
            .hover(|d| d.bg(p.selected).border_r_2().border_color(p.accent))
            .on_mouse_down(
                MouseButton::Left,
                self.ozma_listener(cx, move |wb, event: &MouseDownEvent, _, cx| {
                    cx.stop_propagation();
                    if event.click_count == 2
                        && let Some(view) = wb.ozma.as_mut().filter(|v| !event.modifiers.shift || v.matches(&ticket))
                        && let Some((model, grid)) = view.grid_data(scope)
                    {
                        if event.modifiers.shift {
                            grid.fit_columns(model, design, Some(col));
                        } else {
                            grid.columns.widths.remove(&col);
                            grid.list.remeasure();
                        }
                        cx.notify();
                    }
                }),
            )
            .on_click(|_, _, cx| cx.stop_propagation())
            .on_drag(
                Resize {
                    scope,
                    ticket,
                    col,
                    layout: layout.clone(),
                },
                move |r, _, window, cx| {
                    begin(r, window, cx);
                    cx.new(|_| r.clone())
                },
            )
            .on_drag_move::<Resize>(self.ozma_listener(cx, move |wb, event: &DragMoveEvent<Resize>, _, cx| {
                let drag = event.drag(cx);
                if drag.scope != scope || drag.col != col {
                    return;
                }
                let Some(view) = wb.ozma.as_mut().filter(|v| v.matches(&drag.ticket)) else { return };
                let width = (w + f32::from(event.event.position.x - event.bounds.center().x)).clamp(56., 4096.);
                if (width - w).abs() > 0.5 {
                    let Some((_, grid)) = view.grid_data(scope) else { return };
                    grid.columns.widths.insert(col, Width::Drag(width));
                    grid.list.remeasure();
                    cx.notify();
                }
            }))
            .into_any_element()
    }

    pub(in crate::workbench::ozma) fn ozma_columns(&self, view: &View, model: &Model, cx: &mut Context<Self>) -> AnyElement {
        let p = self.ozma_palette();
        let mut panel = div()
            .id("ozma-column-picker")
            .role(Role::Group)
            .aria_label("Visible Columns")
            .max_h(px(180.))
            .overflow_y_scroll()
            .flex_none()
            .flex()
            .flex_wrap()
            .items_center()
            .gap(px(TIGHT))
            .bg(p.surface)
            .p(px(SMALL))
            .border_1()
            .border_color(p.border)
            .rounded(px(PANEL_RADIUS));
        for col in 0..model.columns.len() {
            if !model.column_visible(col) {
                continue;
            }
            let name = model.column_caption(col);
            let required = required(model, col);
            let on = required || !view.grid.columns.hidden.contains(&col);
            let locked = required || (on && view.grid.cols.len() == 1);
            let mut option = div()
                .id(("ozma-visible", col))
                .debug_selector(move || format!("ozma-visible-{col}"))
                .role(Role::CheckBox)
                .aria_label(name.to_owned())
                .flex()
                .items_center()
                .gap(px(TIGHT))
                .rounded(px(FIELD_RADIUS))
                .px(px(SMALL))
                .py(px(TIGHT))
                .when(on, |d| d.bg(p.selected).text_color(p.accent))
                .child(self.icon(
                    if locked {
                        "lock"
                    } else if on {
                        "check"
                    } else {
                        "circle-outline"
                    },
                    14.,
                    13.,
                    if on { p.accent } else { p.muted },
                ))
                .child(div().truncate().max_w(px(196.)).child(name.to_owned()));
            if !locked {
                option = option
                    .tab_index(0)
                    .cursor_pointer()
                    .hover(|d| d.bg(p.hover))
                    .on_click(self.ozma_listener(cx, move |wb, _: &ClickEvent, _, cx| {
                        if let Some(v) = wb.ozma.as_mut().filter(|v| v.idle())
                            && let Some(m) = &v.model
                        {
                            v.grid.toggle(m, col);
                            cx.notify();
                        }
                    }));
            }
            panel = panel.child(option);
        }
        panel
            .child(
                self.ozma_button_control("ozma-columns-fit", label("Fit Columns to Content"), false, cx, |wb, _, cx| {
                    if let Some(view) = wb.ozma.as_mut().filter(|v| v.idle())
                        && let Some(model) = &view.model
                    {
                        view.grid.fit_columns(model, view.design, None);
                        cx.notify();
                    }
                })
                .tooltip(self.title_tooltip(label("Fits visible columns using up to 128 rows from the start, current view and end of the table."))),
            )
            .child(self.ozma_button("ozma-columns-reset", "Reset Columns", false, cx, |wb, _, cx| {
                if let Some(v) = wb.ozma.as_mut().filter(|v| v.idle())
                    && let Some(m) = &v.model
                {
                    v.grid.columns.widths.clear();
                    v.grid.columns.hidden.clear();
                    v.grid.project(m);
                    cx.notify();
                }
            }))
            .into_any_element()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn column_overrides_cannot_reveal_hidden_data_or_change_field_indices() {
        let mut page = super::super::super::model::records::tests::writable();
        page["result"]["attributes"]["editorial_required_columns"] = json!(["caption"]);
        let model = Model::parse(&page).unwrap();
        let mut grid = Grid::default();
        grid.reset(&model);
        grid.toggle(&model, 0);
        grid.toggle(&model, 1);
        assert_eq!(grid.cols, [0, 2]);
        grid.toggle(&model, 2);
        grid.columns.widths.insert(0, Width::Drag(180.));
        grid.reset(&model);
        assert_eq!(grid.cols, [0]);
        assert_eq!(grid.columns.width(0), Some(180.));
    }
}
