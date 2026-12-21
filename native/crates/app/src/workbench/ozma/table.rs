//! Table.vue and styles/editorial_table_list.scss. Project the loaded page only on change.
//! Variable-height rows are virtualized. The header and footer share the horizontal scroll.
mod columns;
use super::{Model, PageQuery, View, Workbench, model::label, pages::PageMove};
use gpui::{AnyElement, ClickEvent, Context, Div, FontWeight, ListAlignment, ListState, Role, ScrollHandle, Window, div, list, prelude::*, px};

use std::collections::{BTreeMap, BTreeSet};

const SELECT: f32 = 44.;

pub(super) struct Grid {
    pub timeline: super::special::Timeline,
    pub selected: BTreeSet<usize>,
    pub changed: BTreeSet<(usize, usize)>,
    pub changed_token: Option<String>,
    pub selection_captions: Vec<String>,
    pub can_delete_selected: bool,
    pub rows: Vec<usize>,
    pub list: ListState,
    pub forms: ListState,
    pub fields: Vec<std::cell::OnceCell<Vec<super::form::geometry::Block>>>,
    pub detail_scroll: ScrollHandle,
    pub collapsed: BTreeSet<(usize, usize, usize)>,
    pub scroll: ScrollHandle,
    pub filter: String,
    pub local_filter: bool,
    pub pending_search: bool,
    pub failed: Option<PageMove>,
    pub sizes_open: bool,
    action_count: usize,
    pub columns: columns::Columns,
    cols: Vec<usize>,
    order: Option<(usize, bool)>,
    totals: Vec<Option<Total>>,
}

struct Position {
    list: gpui::ListOffset,
    top: Option<usize>,
    forms: gpui::ListOffset,
    selected: BTreeSet<usize>,
    collapsed: BTreeSet<(usize, usize, usize)>,
}

pub(super) struct SavedGrid {
    rows: super::model::records::SavedRows,
    position: Position,
    detail: Option<super::model::records::SavedDetail>,
    columns: columns::Columns,
    order: Option<(usize, bool)>,
    horizontal: gpui::Point<gpui::Pixels>,
}

enum Total {
    Sum(f64),
    Count(usize),
}

impl Total {
    fn label(&self) -> String {
        match self {
            Self::Sum(v) => format!("Σ {}", (v * 1000000.).round() / 1000000.),
            Self::Count(n) => n.to_string(),
        }
    }

    fn add(totals: &mut [Option<Self>], model: &Model, rows: impl Iterator<Item = usize> + Clone) {
        for (col, slot) in totals.iter_mut().enumerate() {
            let Some(total) = slot else { continue };
            let values = rows.clone().filter(|&r| !model.deleted(r)).map(|r| model.value(r, col));
            match total {
                Self::Sum(sum) => *sum += values.filter_map(|v| v.as_f64()).sum::<f64>(),
                Self::Count(count) => *count += values.filter(|v| !v.is_null()).count(),
            }
        }
    }
}

fn compare(model: &Model, (col, desc): (usize, bool), a: usize, b: usize) -> std::cmp::Ordering {
    let cmp = match (model.value(a, col).as_f64(), model.value(b, col).as_f64()) {
        (Some(x), Some(y)) if model.rows[a][col].kind["type"] != "reference" => x.total_cmp(&y),
        _ => model.rows[a][col].display.cmp(&model.rows[b][col].display),
    };
    if desc { cmp.reverse() } else { cmp }
}

impl Default for Grid {
    fn default() -> Self {
        Self {
            timeline: Default::default(),
            selected: BTreeSet::new(),
            changed: BTreeSet::new(),
            changed_token: None,
            selection_captions: Vec::new(),
            can_delete_selected: false,
            rows: Vec::new(),
            cols: Vec::new(),
            totals: Vec::new(),
            order: None,
            list: ListState::new(0, ListAlignment::Top, px(96.)),
            forms: ListState::new(0, ListAlignment::Top, px(100.)),
            fields: Vec::new(),
            detail_scroll: ScrollHandle::new(),
            scroll: ScrollHandle::new(),
            filter: String::new(),
            local_filter: false,
            pending_search: false,
            failed: None,
            sizes_open: false,
            action_count: 0,
            columns: Default::default(),
            collapsed: BTreeSet::new(),
        }
    }
}

impl Grid {
    pub fn reset(&mut self, model: &Model) {
        self.replace(None, model, &PageQuery::default(), false, None);
    }

    pub fn replace(&mut self, old: Option<&Model>, model: &Model, query: &PageQuery, same_page: bool, events: Option<super::special::Events>) {
        let mut columns = std::mem::take(&mut self.columns);
        let compatible = columns.reconcile(model);
        let mut next = Self { columns, filter: query.search.clone(), ..Default::default() };
        if compatible {
            next.order = self.order;
            next.scroll = self.scroll.clone();
        }
        next.project(model);
        if compatible && same_page && let Some(old) = old {
            let remap = model.restored_rows(old, &self.anchor_rows());
            next.apply_position(model, self.position(), &remap);
        }
        if let Some(events) = events && !model.dirty() {
            next.timeline.install(events);
        }
        *self = next;
    }

    fn update_selection(&mut self, model: &Model) {
        self.selection_captions = model.selection_captions(&self.selected);
        self.can_delete_selected = !self.selected.is_empty() && self.selected.iter().all(|&r| model.can_delete(r));
    }

    pub fn clear_selection(&mut self) {
        self.selected.clear();
        self.selection_captions.clear();
        self.can_delete_selected = false;
    }

    pub fn refresh(&mut self, model: &Model) {
        if self.fields.len() != model.rows.len() {
            self.fields = (0..model.rows.len()).map(|_| std::cell::OnceCell::new()).collect();
            self.collapsed.clear();
        }
        self.timeline.invalidate();
        self.action_count = model.row_actions.iter().map(Vec::len).max().unwrap_or_default();
        let filter = if self.local_filter { self.filter.trim().to_lowercase() } else { String::new() };
        self.rows = (0..model.rows.len())
            .filter(|&row| {
                filter.is_empty()
                    || model.is_new(row)
                    || self
                        .cols
                        .iter()
                        .any(|&col| model.attr(row, col, "visible") != false && model.rows[row][col].display.to_lowercase().contains(&filter))
            })
            .collect();
        if let Some(order) = self.order {
            self.rows.sort_by(|&a, &b| compare(model, order, a, b));
        }
        if filter.is_empty() {
            self.selected.retain(|&r| r < model.rows.len() && !model.deleted(r));
        } else if !self.selected.is_empty() {
            self.selected = self.rows.iter().copied().filter(|r| self.selected.contains(r) && !model.deleted(*r)).collect();
        }
        self.update_selection(model);
        self.totals = model.column_attrs.iter().map(|attrs| {
            if attrs["footer_sum"] == true {
                Some(Total::Sum(0.))
            } else if attrs["footer_count"] == true {
                Some(Total::Count(0))
            } else {
                None
            }
        }).collect();
        Total::add(&mut self.totals, model, self.rows.iter().copied());
        for (state, count) in [(&self.list, self.rows.len()), (&self.forms, model.rows.len())] {
            if state.item_count() != count {
                state.reset(count);
            } else {
                state.remeasure();
            }
        }
    }

    // Splice retains measured heights and moves the viewport anchor with the same row,
    // including when a sorted insertion lands before it.
    pub fn append(&mut self, model: &Model, start: usize) {
        self.changed.clear();
        self.changed_token = None;
        let end = model.rows.len();
        self.failed = None;
        self.timeline.invalidate();
        self.fields.resize_with(end, std::cell::OnceCell::new);
        self.action_count = self.action_count.max(model.row_actions[start..].iter().map(Vec::len).max().unwrap_or_default());
        Total::add(&mut self.totals, model, start..end);
        self.forms.splice(start..start, end - start);
        if let Some(order) = self.order {
            self.rows.reserve(end - start);
            for row in start..end {
                let at = self.rows.partition_point(|&other| !compare(model, order, other, row).is_gt());
                self.rows.insert(at, row);
                self.list.splice(at..at, 1);
            }
        } else {
            self.rows.extend(start..end);
            self.list.splice(start..start, end - start);
        }
    }

    // For a replacement that cannot affect order, totals, actions or an identity
    // anchor, keep virtualized rows and their layout caches in place.
    pub fn can_replace_cells(&self, old: &Model, page: &Model, indices: &[usize]) -> bool {
        !self.local_filter && self.order.is_none() && self.totals.iter().all(Option::is_none)
            && self.anchor_rows().is_empty() && self.rows.len() == old.rows.len()
            && indices.iter().enumerate().all(|(i, &r)| old.row_actions[r].len() == page.row_actions[i].len())
    }

    pub fn replace_cells(&mut self, indices: &[usize]) {
        self.failed = None;
        for &row in indices {
            if let Some(fields) = self.fields.get_mut(row) {
                fields.take();
            }
            self.forms.remeasure_items(row..row + 1);
            self.list.remeasure_items(row..row + 1);
        }
    }

    pub fn anchor_rows(&self) -> BTreeSet<usize> {
        let mut rows = self.selected.clone();
        rows.extend(self.collapsed.iter().map(|&(row, _, _)| row));
        let forms = self.forms.logical_scroll_top();
        if forms.item_ix > 0 || forms.offset_in_item > px(0.) {
            rows.insert(forms.item_ix);
        }
        let list = self.list.logical_scroll_top();
        if (list.item_ix > 0 || list.offset_in_item > px(0.)) && let Some(row) = self.rows.get(list.item_ix) {
            rows.insert(*row);
        }
        rows
    }

    fn position(&self) -> Position {
        let list = self.list.logical_scroll_top();
        Position {
            top: self.rows.get(list.item_ix).copied(),
            list,
            forms: self.forms.logical_scroll_top(),
            selected: self.selected.clone(),
            collapsed: self.collapsed.clone(),
        }
    }

    fn apply_position(&mut self, model: &Model, position: Position, remap: &BTreeMap<usize, usize>) {
        let Position { mut list, top, mut forms, selected, collapsed } = position;
        self.selected = selected.iter().filter_map(|r| remap.get(r).copied().filter(|&row| !model.deleted(row))).collect();
        self.update_selection(model);
        self.collapsed = collapsed.into_iter().filter_map(|(r, b, i)| Some((*remap.get(&r)?, b, i))).collect();
        if let Some(row) = top.and_then(|r| remap.get(&r)).and_then(|top| self.rows.iter().position(|r| r == top)) {
            list.item_ix = row;
        }
        if let Some(row) = remap.get(&forms.item_ix) {
            forms.item_ix = *row;
        }
        self.list.scroll_to(list);
        self.forms.scroll_to(forms);
    }

    pub fn rebase(&mut self, model: &Model, query: &PageQuery, remap: &BTreeMap<usize, usize>) {
        let position = self.position();
        self.replace(None, model, query, false, None);
        self.apply_position(model, position, remap);
    }

    // Back and Save replace the model before the response arrives. Keep only the
    // column preferences, anchors and unique identities needed for a fresh read.
    pub fn remember(&self, model: &Model, detail: Option<usize>) -> Box<SavedGrid> {
        let mut wanted = self.anchor_rows();
        wanted.extend(detail);
        Box::new(SavedGrid {
            rows: model.save_rows(&wanted),
            position: self.position(),
            detail: detail.map(|row| model.save_detail(row)),
            columns: self.columns.clone(),
            order: self.order,
            horizontal: self.scroll.offset(),
        })
    }

    pub fn restore(&mut self, model: &Model, query: &PageQuery, events: Option<super::special::Events>, saved: SavedGrid) -> Option<usize> {
        self.columns = saved.columns;
        let compatible = self.columns.reconcile(model);
        self.scroll = ScrollHandle::new();
        self.order = None;
        if compatible {
            self.order = saved.order;
            self.scroll.set_offset(saved.horizontal);
        }
        self.replace(None, model, query, false, events);
        if !compatible {
            return None;
        }
        let remap = model.map_rows(&saved.rows);
        self.apply_position(model, saved.position, &remap);
        model.map_detail(saved.detail?, &remap)
    }

    fn sort(&mut self, model: &Model, col: usize) {
        self.order = match self.order {
            Some((prev, true)) if prev == col => None,
            Some((prev, false)) if prev == col => Some((col, true)),
            _ => Some((col, false)),
        };
        self.refresh(model);
    }
}

impl Model {
    pub(super) fn table_media_height(&self, row: usize, col: usize) -> f32 {
        self.control_height(row, col).unwrap_or(36.).min(48.)
    }
}

fn width(view: &View, model: &Model, col: usize) -> f32 {
    if let Some(w) = view.grid_at(model.scope).columns.width(col) {
        return w;
    }
    let name = model.column_info[col]["name"].as_str().unwrap_or("");
    let custom = view.design.cards().then(|| model.attrs["editorial_column_widths"][name].as_f64()).flatten();
    custom
        .or_else(|| model.column_attrs[col]["column_width"].as_f64())
        .filter(|v| *v > 0.)
        .unwrap_or(200.)
        .clamp(50., 4096.) as f32
}

fn right(model: &Model, col: usize) -> bool {
    let info = &model.column_info[col];
    let kind = info.get("punType").unwrap_or(&info["valueType"]);
    match model.column_attrs[col]["text_align"].as_str() {
        Some(align) => align == "right" || align == "end",
        None => matches!(kind["type"].as_str(), Some("int" | "decimal")),
    }
}

impl Workbench {
    fn ozma_check(&self, view: &View, model: &Model, row: Option<usize>, cx: &mut Context<Self>) -> AnyElement {
        let id = row.map_or_else(|| "ozma-check-all".to_owned(), |r| format!("ozma-check-{r}"));
        let p = self.ozma_palette();
        let scope = model.scope;
        let id = model.ui_id(id);
        let grid = view.grid_at(scope);
        let selected = row.map_or(!grid.selected.is_empty(), |row| grid.selected.contains(&row));
        let partly = row.is_none() && grid.selected.len() != grid.rows.len();
        let selector = id.clone();
        div()
            .id(id)
            .debug_selector(move || selector.clone())
            .role(Role::CheckBox)
            .aria_label(if row.is_some() { "Select Row" } else { "Select All Rows" })
            .tab_index(0)
            .flex_none()
            .w(px(SELECT))
            .h_full()
            .flex()
            .items_center()
            .justify_center()
            .cursor_pointer()
            .on_click(self.ozma_listener(cx, move |wb, _: &ClickEvent, _, cx| {
                if let Some(view) = wb.ozma.as_mut().filter(|v| v.idle())
                    && let Some((model, grid)) = view.grid_data(scope)
                {
                    if let Some(r) = row {
                        if !model.deleted(r) && !grid.selected.remove(&r) {
                            grid.selected.insert(r);
                        }
                    } else {
                        let rows = grid.rows.iter().copied().filter(|r| !model.deleted(*r)).collect::<BTreeSet<_>>();
                        if grid.selected == rows {
                            grid.selected.clear();
                        } else {
                            grid.selected = rows;
                        }
                    }
                    grid.update_selection(model);
                    cx.notify();
                }
            }))
            .child(
                div()
                    .size(px(16.))
                    .rounded(px(4.))
                    .flex()
                    .items_center()
                    .justify_center()
                    .border_1()
                    .border_color(if selected { p.accent } else { p.control })
                    .when(selected, |el| {
                        el.bg(p.accent).child(self.icon(if partly { "dash" } else { "check" }, 14., 13., p.on_accent))
                    }),
            )
            .into_any_element()
    }

    fn ozma_table_cell(&self, view: &View, model: &Model, row: Option<usize>, col: usize, footer: bool, window: &Window, cx: &mut Context<Self>) -> AnyElement {
        let p = self.ozma_palette();
        let w = width(view, model, col);
        let base = div()
            .flex_none()
            .w(px(w))
            .h_full()
            .flex()
            .items_center()
            .px(px(12.))
            .when(right(model, col), |el| el.justify_end().text_right())
            .when(model.column_attrs[col]["text_align"] == "center", |el| el.justify_center().text_center());
        if footer {
            return base.child(view.grid_at(model.scope).totals[col].as_ref().map(Total::label).unwrap_or_default()).into_any_element();
        }
        if let Some(row) = row {
            if model.attr(row, col, "visible") == false {
                return base.into_any_element();
            }
            let cell = &model.rows[row][col];
            let (background, fg) = self.ozma_cell_colors(model, row, col, &p);
            return base
                .when_some(background, |el, color| el.bg(color))
                .when_some(fg, |el, color| el.text_color(color))
                .when(view.grid_at(model.scope).changed.contains(&(row, col)), |el| el.bg(p.selected).border_b_2().border_color(p.link))
                .when(cell.dirty, |el| el.border_b_2().border_color(p.accent))
                .child(self.ozma_widget(view, model, row, col, false, false, window, cx))
                .into_any_element();
        }
        let caption = label(&model.column_attrs[col]["caption"]).unwrap_or(&model.columns[col]).to_owned();
        let scope = model.scope;
        let selector = model.ui_id(format!("ozma-column-{col}"));
        base.id(("ozma-column", col))
            .relative()
            .debug_selector(move || selector.clone())
            .role(Role::Button)
            .aria_label(caption.clone())
            .cursor_pointer()
            .gap(px(6.))
            .hover(|el| el.bg(p.selected))
            .on_click(self.ozma_listener(cx, move |wb, _: &ClickEvent, _, cx| {
                if let Some(view) = wb.ozma.as_mut().filter(|v| v.idle())
                    && let Some((model, grid)) = view.grid_data(scope)
                {
                    grid.sort(model, col);
                    cx.notify();
                }
            }))
            .child(div().min_w_0().when(model.column_attrs[col]["caption_lines"] != true, |el| el.truncate()).child(caption))
            .child(self.ozma_resize_column(view, scope, col, w, cx))
            .when_some(view.grid_at(scope).order.filter(|(i, _)| *i == col), |el, (_, desc)| {
                el.child(self.icon(if desc { "arrow-down" } else { "arrow-up" }, 14., 13., p.link))
            })
            .into_any_element()
    }

    fn ozma_table_line(&self, view: &View, model: &Model, row: Option<usize>, footer: bool, window: &Window, cx: &mut Context<Self>) -> Div {
        let p = self.ozma_palette();
        let grid = view.grid_at(model.scope);
        let selected = row.is_some_and(|r| grid.selected.contains(&r));
        let deleted = row.is_some_and(|r| model.deleted(r));
        let mut bg = if row.is_none() {
            p.header
        } else if selected {
            p.selected
        } else {
            p.surface
        };
        let mut height = view.design.row_height(row.is_none(), view.compact);
        if let Some(r) = row {
            let attr = |key: &str| model.row_attrs[r].get(key).unwrap_or(&model.attrs[key]);
            if !selected && !self.theme.kind.is_high_contrast() {
                if let Some(color) = super::variant(attr("row_variant"))
                    .0
                    .or_else(|| attr("row_color").as_str().and_then(crate::workbench::editor_view::parse_css_color))
                {
                    bg = if view.design.native() { p.status_fill(color) } else { color };
                }
            }
            if let Some(h) = attr("row_height").as_f64() {
                height = h.clamp(26., 640.) as f32;
            } else if let Some(h) = attr("min_row_height").as_f64() {
                height = height.max(h.clamp(26., 640.) as f32);
            }
        }
        let mut line = div()
            .flex()
            .flex_none()
            .relative()
            .w_full()
            .items_center()
            .bg(bg)
            .border_b_1()
            .border_color(p.border)
            .when(row.is_none(), |el| el.font_weight(FontWeight::SEMIBOLD).text_color(p.muted).text_size(px(12.)))
            .when(deleted, |el| {
                el.text_color(p.muted).bg(crate::theme::color_mix(self.color("errorForeground"), 0.08, p.surface))
            });
        let x = grid.scroll.offset().x;
        let mut fixed = div().flex().h_full().flex_none().items_center().bg(bg);
        let mut fixed_width = if model.attrs["disable_selection_column"] == true { 0. } else { SELECT };
        if fixed_width == 0. {
            fixed = fixed.w(px(0.));
        } else if footer {
            fixed = fixed.child(div().w(px(SELECT)));
        } else if deleted {
            fixed = fixed.child(self.icon("trash", SELECT, 15., self.color("errorForeground")));
        } else {
            fixed = fixed.child(self.ozma_check(view, model, row, cx));
        }
        let visible_width = grid.scroll.bounds().size.width;
        let mut offset = 0.;
        for &col in &grid.cols {
            if let Some(r) = row
                && model.rows[r][col].media.is_some()
                && model.attr(r, col, "visible") != false
            {
                height = height.max(model.table_media_height(r, col) + 4.);
            }
            if let Some(h) = row.and_then(|r| view.frames.height(model.scope, r, col)) {
                height = height.max(h + 42.);
            }
            let w = width(view, model, col);
            if model.column_attrs[col]["fixed"] == true && (visible_width <= px(1.) || px(fixed_width + w + 80.) < visible_width) {
                fixed = fixed.child(self.ozma_table_cell(view, model, row, col, footer, window, cx));
                fixed_width += w;
            } else {
                // Avoid constructing off-screen controls in wide queries.
                let from = px(fixed_width + offset) + x;
                if visible_width <= px(1.) || (from < visible_width + px(100.) && from + px(w) > px(fixed_width - 100.)) {
                    line = line.child(self.ozma_table_cell(view, model, row, col, footer, window, cx));
                } else {
                    line = line.child(div().w(px(w)).flex_none());
                }
                offset += w;
            }
        }
        if let Some(r) = row
            && !model.row_actions[r].is_empty()
            && view.idle()
            && view.allows_actions_at(model.scope)
            && !deleted
        {
            line = line.child(self.ozma_actions(Some(r), &model.row_actions[r], cx));
        }
        line = line.pl(px(fixed_width)).child(fixed.absolute().left(-x).top_0().border_r_1().border_color(p.border));
        let tools = div()
            .flex()
            .items_center()
            .justify_end()
            .w(px(68.))
            .pr(px(5.))
            .h_full()
            .bg(bg)
            .when(!view.design.cards(), |d| d.border_l_1().border_color(p.border))
            .when(visible_width > px(1.), |el| el.absolute().left(visible_width - x - px(68.)).top_0())
            .when_some(row, |el, r| el.child(self.ozma_row_tools_at(model.scope, r, cx)));
        line.h(px(height)).child(tools)
    }

    pub(super) fn ozma_table(&self, view: &View, model: &Model, window: &Window, cx: &mut Context<Self>) -> AnyElement {
        let p = self.ozma_palette();
        let scope = model.scope;
        let grid = view.grid_at(scope);
        let width = if model.attrs["disable_selection_column"] == true { 0. } else { SELECT }
            + grid.cols.iter().map(|&i| width(view, model, i)).sum::<f32>()
            + 68.
            + grid.action_count as f32 * 160.;
        let mut table = div()
            .flex()
            .flex_col()
            .min_w_full()
            .w(px(width))
            .h_full()
            .child(self.ozma_table_line(view, model, None, false, window, cx));
        if grid.rows.is_empty() {
            table = table.child(
                div()
                    .p(px(20.))
                    .text_color(p.muted)
                    .child(if model.rows.is_empty() { "No records" } else { "No matching rows" }),
            );
        } else {
            let rows = list(
                grid.list.clone(),
                self.ozma_processor(cx, move |wb, index: usize, window, cx| {
                    let Some(view) = wb.ozma.as_ref() else { return div().into_any_element() };
                    let Some(model) = view.model_at(scope) else { return div().into_any_element() };
                    let grid = view.grid_at(scope);
                    let Some(&r) = grid.rows.get(index) else { return div().into_any_element() };
                    let selector = model.ui_id(format!("ozma-table-row-{r}"));
                    let line = wb.ozma_table_line(view, model, Some(r), false, window, cx);
                    div()
                        .id(("ozma-table-row", r))
                        .group("ozma-row")
                        .debug_selector(move || selector.clone())
                        .role(Role::Row)
                        .hover(|el| el.bg(p.hover))
                        .child(line)
                        .into_any_element()
                }),
            )
            .size_full();
            table = table.child(div().flex_1().min_h_0().child(rows));
        }
        if grid.totals.iter().any(Option::is_some) {
            table = table.child(self.ozma_table_line(view, model, None, true, window, cx));
        }
        div()
            .id(model.ui_id("ozma-table"))
            .role(Role::Table)
            .aria_label(label(&model.attrs["title"]).unwrap_or(&view.title).to_owned())
            .flex_1()
            .min_w_0()
            .min_h_0()
            .when(!view.design.cards(), |d| d.rounded(px(2.)).border_1().border_color(p.border))
            .bg(p.surface)
            .overflow_x_scroll()
            .track_scroll(&grid.scroll)
            .child(table)
            .into_any_element()
    }
}
