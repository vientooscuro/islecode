//! Table.vue and styles/editorial_table_list.scss. Project the loaded page only on change.
//! Variable-height rows are virtualized. The header and footer share the horizontal scroll.
mod columns;
mod fit;
pub(super) use fit::{may_clip, title_width};
pub(super) mod range;
use super::colors::Tint;
use super::design::{self, Typeset};
use super::{Model, PageQuery, View, Workbench, model::label, pages::PageMove};
use crate::workbench::hover::HoverOptions;
use crate::theme::make_opaque;
use gpui::{AnyElement, ClickEvent, Context, ListAlignment, ListState, Role, ScrollHandle, TextAlign, Window, div, list, prelude::*, px};

use indexmap::IndexSet;
use serde_json::Value;
use std::{
    collections::{BTreeMap, BTreeSet},
    rc::Rc,
};

const TECHNICAL: f32 = design::GLYPH_SLOT;

pub(super) fn compact_cell(view: &View, width: f32) -> bool {
    width <= if view.design.native() { 80. } else { 64. }
}

pub(super) fn row_link_enabled(link: &Value) -> bool {
    (link.get("ref").unwrap_or(link)["name"].is_string() || link["action"].is_object() || link["href"].is_string() || link.is_string()
        || super::links::interactive(link))
        && super::widgets::enabled_link(link)
        && link["display"] != "mobile"
}

pub(super) struct Grid {
    pub timeline: super::special::Timeline,
    // OzmaCRM iterates its Set in insertion order for both CSV and bulk actions.
    pub selected: IndexSet<usize>,
    pub changed: BTreeSet<(usize, usize)>,
    pub changed_token: Option<String>,
    pub can_delete_selected: bool,
    pub rows: Vec<usize>,
    pub list: ListState,
    pub forms: ListState,
    pub fields: Vec<std::cell::OnceCell<Vec<super::form::geometry::Block>>>,
    pub detail_scroll: ScrollHandle,
    // Written at prepaint. A form plans its blocks from the width and a window follows the height.
    pub form_size: std::rc::Rc<std::cell::Cell<gpui::Size<gpui::Pixels>>>,
    pub board_scroll: super::board::scroll::Scroll,
    pub collapsed: BTreeSet<(usize, usize, usize)>,
    pub scroll: ScrollHandle,
    pub filter: String,
    pub local_filter: bool,
    pub pending_search: bool,
    pub failed: Option<PageMove>,
    pub sizes_open: bool,
    action_count: usize,
    epoch: u64,
    pub columns: columns::Columns,
    cols: Vec<usize>,
    fitted: Vec<u16>,
    label_widths: Vec<(usize, u16)>,
    resizing: std::rc::Weak<Projection>,
    order: Option<(usize, bool)>,
    totals: Vec<Option<Total>>,
}

pub(super) struct Position {
    board: Option<Box<super::board::scroll::Position>>,
    list: gpui::ListOffset,
    top: Option<usize>,
    forms: gpui::ListOffset,
    selected: Vec<usize>,
    collapsed: BTreeSet<(usize, usize, usize)>,
}

pub(super) struct SavedGrid {
    rows: super::model::records::SavedRows,
    position: Position,
    detail: Option<(super::model::records::SavedDetail, gpui::Point<gpui::Pixels>)>,
    columns: columns::Columns,
    order: Option<(usize, bool)>,
    horizontal: gpui::Point<gpui::Pixels>,
}

enum Total {
    Sum(f64),
    Count(usize),
}

impl Total {
    fn label(&self, model: &Model, col: usize) -> String {
        match self {
            Self::Sum(v) => {
                let style = model.column_attr(col, "number_format").and_then(Value::as_str).unwrap_or_default();
                if let Some(region) = super::model::Region::of(model.locale()).for_number(style) {
                    let digits = model.column_attr(col, "fraction_digits").and_then(Value::as_u64);
                    return format!("Σ {}", super::model::number(*v, region, digits, false));
                }
                format!("Σ {}", (v * 1000000.).round() / 1000000.)
            }
            Self::Count(n) => n.to_string(),
        }
    }

    fn add(totals: &mut [Option<Self>], model: &Model, rows: impl Iterator<Item = usize> + Clone) {
        for (col, slot) in totals.iter_mut().enumerate() {
            let Some(total) = slot else { continue };
            let values = rows.clone().filter(|&r| model.rows[r][col].select_allowed && !model.deleted(r)).map(|r| model.value(r, col));
            match total {
                Self::Sum(sum) => *sum += values.filter_map(|v| v.as_f64()).sum::<f64>(),
                Self::Count(count) => *count += values.filter(|v| !v.is_null()).count(),
            }
        }
    }
}

fn compare(model: &Model, (col, desc): (usize, bool), a: usize, b: usize) -> std::cmp::Ordering {
    use std::cmp::Ordering::{Greater, Less};
    // Classify each cell independently. Mixing pairwise numeric and lexical
    // comparisons would make 2, 10 and the public caption "15" form a cycle.
    let number = |row: usize| {
        let cell = &model.rows[row][col];
        if cell.select_allowed && cell.kind["type"] != "reference" {
            model.value(row, col).as_f64()
        } else {
            None
        }
    };
    let cmp = match (number(a), number(b)) {
        (Some(x), Some(y)) => x.total_cmp(&y),
        (Some(_), None) => if model.rows[b][col].display.is_empty() { Greater } else { Less },
        (None, Some(_)) => if model.rows[a][col].display.is_empty() { Less } else { Greater },
        (None, None) => model.rows[a][col].display.cmp(&model.rows[b][col].display),
    };
    if desc { cmp.reverse() } else { cmp }
}

// Mark a contiguous batch in one GPUI tree update. A sorted grid can also
// supply non-contiguous positions, each of which keeps its own scroll anchor.
fn remeasure_rows(list: &ListState, indices: impl Iterator<Item = usize>) {
    let mut span = 0..0;
    for i in indices {
        if i != span.end {
            if !span.is_empty() { list.remeasure_items(span); }
            span = i..i;
        }
        span.end += 1;
    }
    if !span.is_empty() { list.remeasure_items(span); }
}

impl Default for Grid {
    fn default() -> Self {
        Self {
            timeline: Default::default(),
            selected: IndexSet::new(),
            changed: BTreeSet::new(),
            changed_token: None,
            can_delete_selected: false,
            rows: Vec::new(),
            cols: Vec::new(),
            fitted: Vec::new(),
            label_widths: Vec::new(),
            resizing: Default::default(),
            totals: Vec::new(),
            order: None,
            list: ListState::new(0, ListAlignment::Top, px(96.)),
            forms: ListState::new(0, ListAlignment::Top, px(100.)),
            fields: Vec::new(),
            detail_scroll: ScrollHandle::new(),
            form_size: Default::default(),
            board_scroll: Default::default(),
            scroll: ScrollHandle::new(),
            filter: String::new(),
            local_filter: false,
            pending_search: false,
            failed: None,
            sizes_open: false,
            action_count: 0,
            epoch: 0,
            columns: Default::default(),
            collapsed: BTreeSet::new(),
        }
    }
}

impl Grid {
    pub(super) fn resizing(&self) -> bool {
        self.resizing.strong_count() > 0
    }

    pub(super) fn visible_columns(&self) -> &[usize] {
        &self.cols
    }

    pub(super) fn shows_cell(&self, row: usize, col: usize) -> bool {
        self.cols.contains(&col) && self.rows.contains(&row)
    }

    pub fn reset(&mut self, model: &Model) {
        self.replace(None, model, &PageQuery::default(), false, None);
    }

    pub fn replace(&mut self, old: Option<&Model>, model: &Model, query: &PageQuery, same_page: bool, events: Option<super::special::Events>) {
        let mut columns = std::mem::take(&mut self.columns);
        let compatible = columns.reconcile(model);
        let mut next = Self { epoch: self.epoch, columns, filter: query.search.clone(), ..Default::default() };
        if compatible {
            next.order = self.order;
            next.scroll = self.scroll.clone();
        }
        next.project(model);
        if compatible && same_page && let Some(old) = old {
            let (wanted, position) = self.anchor_rows(old);
            let remap = model.restored_rows(old, &wanted);
            next.apply_position(model, position, &remap);
        }
        if let Some(events) = events && !model.dirty() {
            next.timeline.install(events);
        }
        *self = next;
    }

    fn update_selection(&mut self, model: &Model) {
        self.can_delete_selected = !self.selected.is_empty() && self.selected.iter().all(|&r| model.can_delete(r));
    }

    pub fn clear_selection(&mut self) {
        self.selected.clear();
        self.can_delete_selected = false;
    }

    pub(super) fn footer_label(&self, model: &Model, col: usize) -> String {
        self.totals[col].as_ref().map(|total| total.label(model, col)).unwrap_or_default()
    }

    fn refresh_totals(&mut self, model: &Model) {
        self.totals = (0..model.columns.len()).map(|_| None).collect();
        for &col in &self.cols {
            if crate::contextkey::truthy(model.column_attr(col, "footer_sum")) {
                self.totals[col] = Some(Total::Sum(0.));
            } else if crate::contextkey::truthy(model.column_attr(col, "footer_count")) {
                self.totals[col] = Some(Total::Count(0));
            }
        }
        Total::add(&mut self.totals, model, self.rows.iter().copied());
    }

    pub fn refresh(&mut self, model: &Model) {
        self.epoch += 1;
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
                    || self.cols.iter().any(|&col| model.rows[row][col].display.to_lowercase().contains(&filter))
            })
            .collect();
        // Check membership before sorting the projection so filtering never reorders a selection.
        self.selected.retain(|&r| r < model.rows.len() && !model.deleted(r) && (filter.is_empty() || self.rows.binary_search(&r).is_ok()));
        if let Some(order) = self.order {
            self.rows.sort_by(|&a, &b| compare(model, order, a, b));
        }
        self.update_selection(model);
        self.refresh_totals(model);
        self.fitted.clear();
        self.fitted.resize(model.columns.len(), 0);
        self.fit_page(model, 0);
        self.sample_labels(model);
        for (state, count) in [(&self.list, self.rows.len()), (&self.forms, model.rows.len())] {
            if state.item_count() != count {
                state.reset(count);
            } else {
                state.remeasure();
            }
        }
    }

    // Directory reads change display strings only. Filter the affected source rows
    // against the *current* predicate and merge them into the existing stable order.
    pub(super) fn labels_changed(&mut self, model: &Model, changes: super::model::references::Updates) {
        let mut rows = BTreeSet::new();
        let mut widths: BTreeMap<usize, (u16, bool)> = BTreeMap::new();
        let mut sort_changed = false;
        for &(row, col, before) in &changes.cells {
            rows.insert(row);
            sort_changed |= self.order.is_some_and(|(sort, _)| sort == col);
            if model.fits_content(col) && !model.deleted(row) {
                let (largest, lost_maximum) = widths.entry(col).or_default();
                *largest = (*largest).max(model.rows[row][col].fitted_width);
                *lost_maximum |= before == self.fitted[col];
            }
        }
        if rows.is_empty() {
            return;
        }
        let mut resized = false;
        for (col, (width, lost_maximum)) in widths {
            let old = self.fitted[col];
            let width = if width < old && lost_maximum {
                model.rows.iter().enumerate().filter(|(r, _)| !model.deleted(*r)).map(|(_, row)| row[col].fitted_width).max().unwrap_or(0)
            } else { width.max(old) };
            if old != width {
                self.fitted[col] = width;
                resized |= self.columns.width(col).is_none();
            }
        }
        for &row in &rows {
            if let Some(fields) = self.fields.get_mut(row) { fields.take(); }
        }
        remeasure_rows(&self.forms, rows.iter().copied());
        self.timeline.remeasure_labels(model, &rows);
        let filter = if self.local_filter { self.filter.trim().to_lowercase() } else { String::new() };
        if sort_changed || !filter.is_empty() {
            let before = self.epoch;
            self.merge_label_rows(model, std::mem::take(&mut rows), &filter, resized);
            if self.epoch != before {
                self.sample_labels(model);
            }
        }
        resized |= self.widen_fitted_labels(model, &changes.cells);
        if resized {
            self.list.remeasure();
        } else if !rows.is_empty() {
            // A stable order lets us find just the changed slots, without a row scan.
            remeasure_rows(&self.list, rows.into_iter().filter_map(|row| {
                if let Some(order) = self.order {
                    self.rows.binary_search_by(|&other| compare(model, order, other, row).then(other.cmp(&row))).ok()
                } else {
                    Some(row)
                }
            }));
        }
    }

    // A single ID can label thousands of rows. Sort only the changed subset,
    // merge once, and invalidate a selection only when its coordinates moved.
    fn merge_label_rows(&mut self, model: &Model, rows: BTreeSet<usize>, filter: &str, resized: bool) {
        let mut eligible = rows.iter().copied().filter(|&row| {
            filter.is_empty() || model.is_new(row)
                || self.cols.iter().any(|&col| model.rows[row][col].display.to_lowercase().contains(filter))
        }).collect::<Vec<_>>();
        let changed = rows.into_iter().collect::<std::collections::HashSet<_>>();
        if !filter.is_empty() {
            self.selected.retain(|row| !changed.contains(row) || eligible.binary_search(row).is_ok());
        }
        let by_order = |a: usize, b: usize| {
            self.order.map_or(std::cmp::Ordering::Equal, |order| compare(model, order, a, b)).then(a.cmp(&b))
        };
        if self.order.is_some() {
            eligible.sort_unstable_by(|&a, &b| by_order(a, b));
        }
        let mut kept = self.rows.iter().copied().filter(|r| !changed.contains(r)).peekable();
        let mut next = Vec::with_capacity(self.rows.len().max(eligible.len()));
        // Reuse the allocation for positions needing a new height measurement.
        for row in &mut eligible {
            while let Some(other) = kept.next_if(|&other| by_order(other, *row).is_lt()) {
                next.push(other);
            }
            let pos = next.len();
            next.push(*row);
            *row = pos;
        }
        next.extend(kept);

        if self.rows != next {
            let mut anchor = self.list.logical_scroll_top();
            let top = self.rows.get(anchor.item_ix).copied();
            let start = self.rows.iter().zip(&next).take_while(|(a, b)| a == b).count();
            let tail = self.rows[start..].iter().rev().zip(next[start..].iter().rev()).take_while(|(a, b)| a == b).count();
            let end = next.len() - tail;
            self.list.splice(start..self.rows.len() - tail, end - start);
            self.rows = next;
            eligible.retain(|&pos| pos < start || pos >= end);
            if let Some(pos) = top.and_then(|row| self.rows.iter().position(|&r| row == r)) {
                anchor.item_ix = pos;
                self.list.scroll_to(anchor);
            }
            self.epoch += 1;
            if !filter.is_empty() {
                self.update_selection(model);
                self.refresh_totals(model);
            }
        }
        if !resized { remeasure_rows(&self.list, eligible.into_iter()); }
    }

    // Splice retains measured heights and moves the viewport anchor with the same row,
    // including when a sorted insertion lands before it.
    pub fn append(&mut self, model: &Model, start: usize) {
        self.epoch += 1;
        self.changed.clear();
        self.changed_token = None;
        let end = model.rows.len();
        self.failed = None;
        self.timeline.invalidate();
        self.fields.resize_with(end, std::cell::OnceCell::new);
        self.action_count = self.action_count.max(model.row_actions[start..].iter().map(Vec::len).max().unwrap_or_default());
        Total::add(&mut self.totals, model, start..end);
        let resized = self.fit_page(model, start);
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
        if start < fit::LABEL_SAMPLE || self.order.is_some() {
            self.sample_labels(model);
        }
        if resized {
            self.list.remeasure();
        }
    }

    // For a replacement that cannot affect order, totals, actions or an identity
    // anchor, keep virtualized rows and their layout caches in place.
    pub fn can_replace_cells(&self, old: &Model, page: &Model, indices: &[usize]) -> bool {
        !self.local_filter && self.order.is_none() && self.totals.iter().all(Option::is_none)
            && self.anchors().next().is_none() && self.rows.len() == old.rows.len()
            && indices.iter().enumerate().all(|(i, &r)| old.row_actions[r].len() == page.row_actions[i].len())
    }

    // Sparse replacements normally need just the new widths. Inspect the old column
    // only if the patch removed a maximum, stopping at the first untouched tie.
    pub fn replacement_widths(&self, old: &Model, page: &Model, patch: &super::realtime::Patch) -> Vec<(usize, u16)> {
        let mut changes = Vec::new();
        for &col in &self.cols {
            if !old.fits_content(col) {
                continue;
            }
            let previous = self.fitted[col];
            let Some(mut width) = page.rows.iter().map(|row| row[col].fitted_width).max() else { continue };
            if width < previous {
                if !patch.indices.iter().any(|&row| old.rows[row][col].fitted_width == previous) {
                    continue;
                }
                for (row, cells) in old.rows.iter().enumerate() {
                    if patch.reverse[row].is_some() {
                        width = width.max(cells[col].fitted_width);
                        if width == previous {
                            break;
                        }
                    }
                }
            }
            if width != previous {
                changes.push((col, width));
            }
        }
        changes
    }

    pub fn replace_cells(&mut self, model: &Model, indices: &[usize], widths: Vec<(usize, u16)>) {
        self.epoch += 1;
        self.failed = None;
        // The visible rows are laid out on every paint. A hint for single-line text
        // must not invalidate all offscreen heights, especially when the table is full.
        if indices.iter().any(|&row| row < fit::LABEL_SAMPLE) {
            self.sample_labels(model);
        }
        let mut resized = false;
        for (col, width) in widths {
            self.fitted[col] = width;
            resized |= self.columns.width(col).is_none();
        }
        if resized {
            self.list.remeasure();
        }
        for &row in indices {
            if let Some(fields) = self.fields.get_mut(row) {
                fields.take();
            }
            self.forms.remeasure_items(row..row + 1);
            if !resized {
                self.list.remeasure_items(row..row + 1);
            }
        }
    }

    fn anchors(&self) -> impl Iterator<Item = usize> + '_ {
        let forms = self.forms.logical_scroll_top();
        let list = self.list.logical_scroll_top();
        self.selected.iter().copied()
            .chain(self.collapsed.iter().map(|&(row, _, _)| row))
            .chain((forms.item_ix > 0 || forms.offset_in_item > px(0.)).then_some(forms.item_ix))
            .chain(self.rows.get(list.item_ix).copied().filter(move |_| list.item_ix > 0 || list.offset_in_item > px(0.)))
    }

    pub fn anchor_rows(&self, model: &Model) -> (BTreeSet<usize>, Position) {
        let board = self.board_scroll.remember(model);
        let wanted = self.anchors().chain(board.iter().flat_map(|p| p.rows())).collect();
        let list = self.list.logical_scroll_top();
        (wanted, Position {
            board,
            top: self.rows.get(list.item_ix).copied(),
            list,
            forms: self.forms.logical_scroll_top(),
            selected: self.selected.iter().copied().collect(),
            collapsed: self.collapsed.clone(),
        })
    }

    fn apply_position(&mut self, model: &Model, position: Position, remap: &BTreeMap<usize, usize>) {
        let Position { mut list, top, mut forms, selected, collapsed, board } = position;
        self.board_scroll.restore(model, board, |row| remap.get(&row).copied());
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

    pub fn rebase(&mut self, model: &Model, query: &PageQuery, position: Position, remap: &BTreeMap<usize, usize>) {
        self.replace(None, model, query, false, None);
        self.apply_position(model, position, remap);
    }

    // Back and Save replace the model before the response arrives. Keep only the
    // column preferences, anchors and unique identities needed for a fresh read.
    pub fn remember(&self, model: &Model, detail: Option<usize>) -> Box<SavedGrid> {
        let (mut wanted, position) = self.anchor_rows(model);
        wanted.extend(detail);
        Box::new(SavedGrid {
            rows: model.save_rows(&wanted),
            position,
            detail: detail.map(|row| (model.save_detail(row), self.detail_scroll.offset())),
            columns: self.columns.clone(),
            order: self.order,
            horizontal: self.scroll.offset(),
        })
    }

    pub fn restore(&mut self, model: &Model, query: &PageQuery, events: Option<super::special::Events>, saved: SavedGrid) -> Option<usize> {
        self.restore_moved(model, query, events, saved, None)
    }

    pub fn restore_moved(
        &mut self, model: &Model, query: &PageQuery, events: Option<super::special::Events>, saved: SavedGrid,
        retained: Option<&[Option<usize>]>,
    ) -> Option<usize> {
        self.columns = saved.columns;
        let compatible = self.columns.reconcile(model);
        if !compatible {
            self.scroll = ScrollHandle::new();
            self.order = None;
            self.replace(None, model, query, false, events);
            return None;
        }
        // A live reorder keeps the viewport size already measured for this table.
        self.order = saved.order;
        self.scroll.set_offset(saved.horizontal);
        let mut remap = model.map_rows(&saved.rows);
        // Only an unchanged wire row has a reverse edge. A replacement at the same
        // position cannot supply an anonymous identity, even when its values match.
        if let Some(retained) = retained {
            let board = saved.position.board.iter().flat_map(|p| p.rows());
            for from in self.anchors().chain(board).chain(saved.detail.as_ref().map(|(detail, _)| detail.row)) {
                if let Some(&Some(to)) = retained.get(from) && model.main_id(to).is_none() {
                    remap.insert(from, to);
                }
            }
        }
        self.replace(None, model, query, false, events);
        self.apply_position(model, saved.position, &remap);
        let (detail, offset) = saved.detail?;
        let row = model.map_detail(detail, &remap)?;
        self.detail_scroll.set_offset(offset);
        Some(row)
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

// Digits of one width, so that the numbers of a column line up.
pub(super) fn tabular() -> gpui::FontFeatures {
    static FEATURES: std::sync::LazyLock<gpui::FontFeatures> = std::sync::LazyLock::new(|| gpui::FontFeatures::new([(gpui::FontFeatureTag::expect_valid(*b"tnum"), 1)]));
    FEATURES.clone()
}

impl Model {
    pub(super) fn table_media_height(&self, row: usize, col: usize) -> f32 {
        self.control_height(row, col).unwrap_or(36.).min(48.)
    }
}

fn declared_width(model: &Model, col: usize, cards: bool) -> f32 {
    let name = model.column_info[col]["name"].as_str().unwrap_or("");
    let custom = cards.then(|| model.attrs["editorial_column_widths"][name].as_f64()).flatten();
    custom
        .or_else(|| {
            let width = model.column_attr(col, "column_width")?;
            width.as_f64().or_else(|| width.as_str()?.trim().parse().ok())
        })
        .filter(|v| v.is_finite() && *v > 0.)
        .unwrap_or(200.)
        .clamp(50., 4096.) as f32
}

fn width(view: &View, model: &Model, col: usize) -> f32 {
    view.grid_at(model.scope).columns.width(col).unwrap_or_else(|| {
        declared_width(model, col, view.design.cards()).max(view.fitted_width(model, col))
    })
}

pub(super) fn backdrop_columns(view: &View, model: &Model, most: usize) -> Vec<(usize, f32)> {
    view.grid.cols.iter().take(most).map(|&col| (col, width(view, model, col))).collect()
}

pub(super) fn leading_width(view: &View, model: &Model) -> f32 {
    TECHNICAL * (u8::from(model.attrs["disable_selection_column"] != true) + u8::from(model.has_row_links && view.allows_actions_at(model.scope))) as f32
}

impl Model {
    // TableRow.vue::getRowAttr falls back to the view for an empty value too.
    fn row_attr(&self, row: usize, key: &str) -> &Value {
        self.row_attrs[row].get(key).filter(|v| crate::contextkey::truthy(Some(v))).unwrap_or(&self.attrs[key])
    }

    pub(super) fn table_disabled(&self, row: usize, col: usize) -> bool {
        [&self.attrs, &self.row_attrs[row], &self.column_attrs[col], &self.rows[row][col].attrs].iter().any(|a| a["soft_disabled"] == true)
    }

    pub(super) fn column_align(&self, col: usize) -> TextAlign {
        let info = &self.column_info[col];
        let kind = info.get("punType").filter(|kind| !kind.is_null()).unwrap_or(&info["valueType"]);
        text_align(self.column_attr(col, "text_align").and_then(Value::as_str), matches!(kind["type"].as_str(), Some("int" | "decimal")))
    }
}

pub(super) fn text_align(setting: Option<&str>, numeric: bool) -> TextAlign {
    match setting {
        Some("left") => TextAlign::Left,
        Some("center") => TextAlign::Center,
        Some("right") => TextAlign::Right,
        _ if numeric => TextAlign::Right,
        _ => TextAlign::Left,
    }
}

struct Column {
    index: usize,
    width: f32,
    align: TextAlign,
    pinned: bool,
    visible: bool,
}

// Resolve the same geometry once for the header, visible rows and footer. Sticky cells are
// laid out with the row so even a fixed multiline column contributes to its measured height.
struct Projection {
    columns: Vec<Column>,
    selection: bool,
    links: bool,
    fixed: f32,
    // Room kept beside the last column, or the width of tools that float over it on hover.
    tools: f32,
    floating: f32,
    width: f32,
    viewport: f32,
    scroll: f32,
    first: usize,
    heights: Vec<gpui::Pixels>,
}

impl Projection {
    fn new(view: &View, model: &Model, islands: bool, floats: bool, dragging: bool) -> Self {
        let grid = view.grid_at(model.scope);
        let mut scroll = f32::from(grid.scroll.offset().x);
        let viewport = f32::from(grid.scroll.bounds().size.width);
        let selection = model.attrs["disable_selection_column"] != true;
        let links = model.has_row_links && view.parent.is_none() && view.allows_actions_at(model.scope);
        let mut fixed = TECHNICAL * (u8::from(selection) + u8::from(links)) as f32;
        let tools = if !view.can_edit_at(model.scope) || view.parent.is_some() || model.blank || model.attrs["soft_disabled"] == true {
            0.
        } else {
            match (model.has_open_rows, model.has_delete_action()) {
                (false, false) => 0.,
                (true, true) => 68.,
                _ => 36.,
            }
        };
        let (tools, floating) = if floats { (0., tools) } else { (tools, 0.) };
        let in_view = |left: f32, width: f32, fixed: f32| viewport <= 1. || (left < viewport + 100. && left + width > fixed - 100.);
        let mut columns = Vec::with_capacity(grid.cols.len());
        let mut offset = 0.;
        for &index in &grid.cols {
            let width = width(view, model, index);
            let pinned = offset == 0. && model.fixed(index) && (viewport <= 1. || fixed + width + tools + 12. < viewport);
            let left = fixed + offset + scroll;
            let visible = pinned || in_view(left, width, fixed);
            columns.push(Column { index, width, align: model.column_align(index), pinned, visible });
            if pinned {
                fixed += width;
            } else {
                offset += width;
            }
        }
        let mut width = fixed + offset + tools + super::buttons::row_width(grid.action_count);
        let frozen = if dragging { grid.resizing.upgrade() } else { None };
        if islands && (width < viewport || frozen.is_some()) {
            for &(position, wanted) in &grid.label_widths {
                let column = &mut columns[position];
                if grid.columns.width(column.index).is_some() {
                    continue;
                }
                let extra = if let Some(layout) = &frozen {
                    layout.columns.get(position).filter(|c| c.index == column.index).map_or(0., |c| c.width - column.width)
                } else {
                    (f32::from(wanted) - column.width).min(viewport - width).floor()
                };
                // Leaving compact mode needs room for the full padding and hover button.
                if extra > 0. && (column.width > 80. || column.width + extra >= 108.) {
                    column.width += extra;
                    width += extra;
                }
            }
        }
        if islands && width < viewport && frozen.is_none() {
            let mut widths: Vec<_> = columns.iter().map(|c| {
                let set = grid.columns.width(c.index).is_some() || model.fits_content(c.index);
                (c.width, !c.pinned && !set && c.width > 80. && model.stretches(c.index))
            }).collect();
            fit::share(&mut widths, viewport - width);
            for (column, (wide, _)) in columns.iter_mut().zip(widths) {
                width += wide - column.width;
                column.width = wide;
            }
        } else if let Some(layout) = &frozen {
            // The other columns keep their share while one is dragged.
            for (column, before) in columns.iter_mut().zip(&layout.columns) {
                if column.index == before.index && !column.pinned && grid.columns.width(column.index).is_none() && before.width > column.width {
                    width += before.width - column.width;
                    column.width = before.width;
                }
            }
        }
        // A narrower table can invalidate the previous offset. GPUI clamps it in
        // prepaint, after projection, so match that position for sticky cells and hit tests now.
        let end = (viewport - width).min(0.);
        if viewport > 1. && scroll < end {
            scroll = end;
            let mut left = fixed + scroll;
            for column in columns.iter_mut().filter(|c| !c.pinned) {
                column.visible = in_view(left, column.width, fixed);
                left += column.width;
            }
        }
        // The list mutably borrows its state while rendering a row. Read the previous
        // viewport's measurements here so clipping a column cannot shrink existing rows.
        // Editing, resizing or replacing the page already invalidates the list measurements.
        let mut heights = Vec::new();
        let mut first = 0;
        if columns.iter().any(|column| !column.visible) {
            first = grid.list.logical_scroll_top().item_ix;
            let bottom = grid.list.viewport_bounds().bottom();
            for index in first..grid.rows.len() {
                let Some(bounds) = grid.list.bounds_for_item(index) else { break };
                if bounds.top() >= bottom {
                    break;
                }
                heights.push(bounds.size.height);
            }
        }
        Self { columns, selection, links, fixed, tools, floating, width, viewport, scroll, first, heights }
    }
}

impl Workbench {
    /// Tools that only show on hover take no room from the columns at rest.
    fn ozma_tools_float(&self, view: &View) -> bool {
        view.design.cards() && !self.theme.kind.is_high_contrast()
    }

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
            .w(px(TECHNICAL))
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
                        if !model.deleted(r) && !grid.selected.shift_remove(&r) {
                            grid.selected.insert(r);
                        }
                    } else {
                        let rows = grid.rows.iter().copied().filter(|r| !model.deleted(*r));
                        if rows.clone().all(|r| grid.selected.contains(&r)) {
                            grid.selected.clear();
                        } else {
                            grid.selected.extend(rows);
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
                    .border_color(if selected { p.check } else { self.ozma_box_line(row.map(|row| self.ozma_row_tint(model, row)), &p) })
                    .when(selected, |el| {
                        el.bg(p.check).child(self.icon(if partly { "dash" } else { "check" }, 14., 13., p.on_check))
                    }),
            )
            .into_any_element()
    }

    fn ozma_table_cell(&self, view: &View, model: &Model, row: Option<usize>, projection: &Rc<Projection>, column: &Column, footer: bool, around: &Tint, highlight: Option<bool>, window: &Window, cx: &mut Context<Self>) -> AnyElement {
        let p = self.ozma_palette();
        let col = column.index;
        let w = column.width;
        let align = column.align;
        // Leave the leading gutter for range selection, even at the 50px minimum.
        let (left, right) = if !compact_cell(view, w) {
            (design::EDGE, design::EDGE)
        } else if view.design.native() {
            ((w - 49.).clamp(5., 6.), ((w - 60.) * 0.5).clamp(1., 6.))
        } else {
            let pad = ((w - 48.) * 0.5).min(4.);
            (pad, pad)
        };
        let base = div()
            .flex_none()
            .w(px(w))
            .overflow_hidden()
            .flex()
            .items_center()
            .pl(px(left))
            .pr(px(right))
            .text_align(align)
            .when(align == TextAlign::Right, |el| el.justify_end().font_features(tabular()))
            .when(align == TextAlign::Center, |el| el.justify_center());
        if footer {
            return base.child(view.grid_at(model.scope).footer_label(model, col)).into_any_element();
        }
        if let Some(row) = row {
            let cell = &model.rows[row][col];
            let tint = self.ozma_cell_tint(model, row, col);
            let selected = view.grid_at(model.scope).selected.contains(&row);
            // The row already has the color its cells inherit. A cell without a color stays plain in a colored row.
            let (background, hover) = if tint.fill == around.fill {
                (None, None)
            } else if tint.fill.is_none() {
                (Some(if selected { make_opaque(p.selected, p.surface) } else { p.surface }), Some(p.surface.blend(p.hover)))
            } else {
                (if selected { tint.selected } else { tint.fill }, tint.hover)
            };
            let attr = |name: &str| model.row_attr(row, name);
            let vertical = attr("vertical_alignment").as_str();
            let padding = attr("vertical_padding").as_f64().map_or(if view.compact { 1. } else { 3. }, |v| v.clamp(0., 64.) as f32);
            return base
                .py(px(padding))
                .when(vertical == Some("top"), |d| d.items_start())
                .when(vertical == Some("bottom"), |d| d.items_end())
                .when_some(background, |el, color| el.bg(color))
                .when_some(hover.filter(|_| !selected), |el, color| el.group_hover("ozma-row", move |el| el.bg(color)))
                .map(|el| tint.text(el))
                .when(view.grid_at(model.scope).changed.contains(&(row, col)), |el| el.bg(p.selected).border_b_2().border_color(p.link))
                .when(cell.dirty, |el| el.border_b_2().border_color(p.accent))
                .when(highlight.is_some(), |el| el.relative().bg(tint.selected.unwrap_or(p.selected)).group_hover("ozma-row", |el| el.bg(tint.selected.unwrap_or(p.selected))))
                .child(self.ozma_widget(view, model, row, col, Some(w), false, window, cx))
                .when(highlight == Some(true), |el| el.child(div().absolute().inset_0().border_2().border_color(p.focus).rounded(px(3.))))
                .into_any_element();
        }
        let caption = model.column_caption(col).to_owned();
        let scope = model.scope;
        let selector = model.ui_id(format!("ozma-column-{col}"));
        let lines = model.column_attr(col, "caption_lines")
            .or_else(|| model.attrs.get("caption_lines_number"))
            .and_then(|v| v.as_u64().or_else(|| v.as_str()?.parse().ok()))
            .unwrap_or(1);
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
            .group("ozma-heading")
            .child(
                div()
                    .relative()
                    .min_w_0()
                    .when(lines == 1, |el| {
                        el.truncate().child(div().absolute().inset_0().child(self.cut_off_text_hover(("ozma-heading", col), caption.clone().into(), HoverOptions::mouse())))
                    })
                    .when(lines > 1, |el| el.line_clamp(lines.min(14) as usize).text_ellipsis())
                    .child(caption),
            )
            .when(!compact_cell(view, w) && view.grid_at(scope).order.is_none_or(|(i, _)| i != col), |el| {
                // Shows that the heading sorts, without taking width from the caption.
                let hint = self.icon("arrow-up", 16., 13., p.muted).absolute().top_0().bottom_0().my_auto().opacity(0.).group_hover("ozma-heading", |el| el.opacity(1.)).rounded(px(4.)).bg(p.selected);
                el.child(if align == TextAlign::Right { hint.left(px(6.)) } else { hint.right(px(8.)) })
            })
            .child(self.ozma_resize_column(view, scope, col, w, projection, cx))
            .when_some(view.grid_at(scope).order.filter(|(i, _)| *i == col), |el, (_, desc)| {
                el.child(self.icon(if desc { "arrow-down" } else { "arrow-up" }, 14., 13., p.link))
            })
            .into_any_element()
    }

    fn ozma_table_line(&self, view: &View, model: &Model, projection: &Rc<Projection>, index: Option<usize>, footer: bool, window: &Window, cx: &mut Context<Self>) -> AnyElement {
        let p = self.ozma_palette();
        let grid = view.grid_at(model.scope);
        let row = index.map(|i| grid.rows[i]);
        let selected = row.is_some_and(|r| grid.selected.contains(&r));
        let deleted = row.is_some_and(|r| model.deleted(r));
        let mut bg = if row.is_none() && !footer && view.design.native() && !self.theme.kind.is_high_contrast() {
            crate::theme::color_mix(p.text, 0.07, p.surface)
        } else if row.is_none() {
            p.header
        } else if selected {
            make_opaque(p.selected, p.surface)
        } else {
            p.surface
        };
        let mut height = view.design.row_height(row.is_none(), view.compact);
        let mut tint = Tint::default();
        if let Some(r) = row {
            let attr = |key: &str| model.row_attr(r, key);
            tint = self.ozma_row_tint(model, r);
            if let Some(fill) = if selected { tint.selected } else { tint.fill } {
                bg = fill;
            }
            if let Some(h) = attr("row_height").as_f64() {
                height = h.clamp(26., 640.) as f32;
            } else if let Some(h) = attr("min_row_height").as_f64() {
                height = height.max(h.clamp(26., 640.) as f32);
            }
        }
        if let Some(measured) = index.and_then(|i| i.checked_sub(projection.first)).and_then(|i| projection.heights.get(i)) {
            height = height.max(f32::from(*measured));
        }
        let hoverable = row.is_some() && !selected && !deleted;
        // Keep sticky columns opaque even when the theme supplies a translucent hover.
        let hover = tint.hover.unwrap_or_else(|| bg.blend(p.hover));
        let sticky_surface = || div().bg(bg).when(hoverable, |d| d.group_hover("ozma-row", |d| d.bg(hover)));
        let mut line = div()
            .when(!hoverable, |d| d.bg(bg))
            .flex()
            .flex_row_reverse()
            .flex_none()
            .relative()
            .w_full()
            .items_stretch()
            .border_b_1()
            .border_color(if row.is_some() && !self.theme.kind.is_high_contrast() { crate::theme::color_mix(p.border, 0.6, bg) } else { p.border })
            .map(|el| tint.text(el))
            .when(row.is_none(), |el| el.font_weight(design::STRONG).text_color(p.muted).type_size(design::CAPTION))
            .when(row.is_none() && !footer && view.design.native(), |el| el.text_color(p.text))
            .when(deleted, |el| {
                el.text_color(p.muted).bg(crate::theme::color_mix(self.color("errorForeground"), 0.08, p.surface))
            });
        let mut scrolling = div().flex().flex_1().min_w_0().items_stretch();
        let mut fixed = sticky_surface()
            .flex()
            .flex_none()
            .relative()
            .left(px(-projection.scroll))
            .w(px(projection.fixed))
            .items_stretch()
            .block_mouse_except_scroll();
        if projection.selection {
            fixed = if footer {
                fixed.child(div().w(px(TECHNICAL)).flex_none())
            } else if deleted {
                fixed.child(self.icon("trash", TECHNICAL, 15., self.color("errorForeground")).self_center())
            } else {
                fixed.child(self.ozma_check(view, model, row, cx))
            };
        }
        if projection.links {
            let mut slot = div().w(px(TECHNICAL)).flex_none().flex().items_center().justify_center();
            if let Some(row) = row
                && !deleted && !model.is_new(row)
                && view.idle()
                && let Some((source, link)) = model.row_link_source(row)
                && !model.table_disabled(row, source) && row_link_enabled(&link)
            {
                let scope = model.scope;
                let ticket = view.ticket();
                let role = if link["action"].is_object() { Role::Button } else { Role::Link };
                let icon = self.ozma_icon_face(model.ui_id(format!("ozma-row-link-{row}")), "edit", "Open Linked Record").role(role);
                // The source column has already resolved the ID. Computed links can open a list.
                slot = slot.child(self.ozma_link_control(icon, scope, None, move |v| {
                    (v.matches(&ticket) && v.allows_actions_at(scope)).then(|| link.clone())
                }, cx));
            }
            fixed = fixed.child(slot);
        }
        let range = view.table_range(model.scope).filter(|r| r.focus.is_focused(window));
        for (visual, column) in projection.columns.iter().enumerate() {
            let col = column.index;
            if let Some(r) = row && model.rows[r][col].media.is_some() {
                height = height.max(model.table_media_height(r, col) + 4.);
            }
            if let Some(h) = row.and_then(|r| view.frames.height(model.scope, r, col)) {
                height = height.max(h + 42.);
            }
            if !column.visible {
                scrolling = scrolling.child(div().w(px(column.width)).flex_none());
                continue;
            }
            let highlight = range.and_then(|range| range.highlight(index?, visual));
            let cell = self.ozma_table_cell(view, model, row, projection, column, footer, &tint, highlight, window, cx);
            if column.pinned {
                fixed = fixed.child(cell);
            } else {
                scrolling = scrolling.child(cell);
            }
        }
        if let Some(r) = row
            && !model.row_actions[r].is_empty()
            && view.idle()
            && view.allows_actions_at(model.scope)
            && !deleted
        {
            scrolling = scrolling.child(self.ozma_row_actions(view, model, r, cx));
        }
        line = line.child(scrolling);
        if projection.fixed > 0. {
            // The sticky hitbox blocks the table's pointer listeners along with the cells underneath.
            if row.is_some() && projection.columns.first().is_some_and(|c| c.pinned) {
                fixed = self.ozma_range_pointer(fixed, model.scope, projection.clone(), cx);
            }
            line = line.child(fixed.border_r_1().border_color(p.border));
        }
        // A header and a footer have no tools to show, and a restored row keeps its Undo in sight.
        let width = match row {
            Some(row) if !deleted && !model.can_delete(row) && model.row_attrs[row]["soft_disabled"] == true => projection.tools,
            Some(_) => projection.tools + projection.floating,
            None => projection.tools,
        };
        if width > 0. {
            let sticky = projection.viewport > projection.fixed + width;
            let resting = projection.floating > 0. && !deleted;
            let surface = if resting { div().group_hover("ozma-row", move |d| d.bg(if hoverable { hover } else { bg })) } else { sticky_surface() };
            let tools = surface
                .flex()
                .items_center()
                .justify_end()
                .block_mouse_except_scroll()
                .w(px(width))
                .pr(px(super::design::TIGHT))
                .absolute()
                .top_0()
                .bottom_0()
                .when(!view.design.cards(), |d| d.border_l_1().border_color(p.border))
                .when(sticky, |el| el.left(px(projection.viewport - projection.scroll - width)))
                .when(!sticky, |el| el.right_0())
                .when_some(row, |el, r| el.child(self.ozma_row_tools_at(model.scope, r, cx)));
            line = line.child(tools);
        }
        let line = line.min_h(px(height));
        let Some(row) = row else { return line.into_any_element() };
        let selector = model.ui_id(format!("ozma-table-row-{row}"));
        // A selected row stays marked where its cells have colors of their own.
        let line = line.when(selected, |el| el.child(div().absolute().left_0().top_0().bottom_0().w(px(3.)).bg(p.link)));
        div()
            .id(("ozma-table-row", row))
            .group("ozma-row")
            .debug_selector(move || selector.clone())
            .role(Role::Row)
            .when(hoverable, |d| d.when(tint.fill.is_some(), |d| d.bg(bg)).hover(|d| d.bg(hover)))
            .child(line)
            .into_any_element()
    }

    fn ozma_flexible_table(&self, view: &View) -> bool {
        view.design.native() && self.islands_design()
    }

    pub(super) fn ozma_table(&self, view: &View, model: &Model, window: &Window, cx: &mut Context<Self>) -> AnyElement {
        let p = self.ozma_palette();
        let scope = model.scope;
        let grid = view.grid_at(scope);
        let islands = self.ozma_flexible_table(view);
        let projection = Rc::new(Projection::new(view, model, islands, self.ozma_tools_float(view), cx.has_active_drag()));
        let previous = projection.viewport;
        let mut table = div()
            .flex()
            .flex_col()
            .min_w_full()
            .w(px(projection.width))
            .h_full()
            .child(self.ozma_table_line(view, model, &projection, None, false, window, cx));
        let empty = grid.rows.is_empty() && scope == 0 && view.design.native();
        if grid.rows.is_empty() {
            table = if empty {
                table.child(div().flex_1().min_h_0())
            } else {
                table.child(
                    div()
                        .p(px(super::design::EDGE))
                        .text_color(p.muted)
                        .child(if model.rows.is_empty() { "No records" } else { "No matching rows" }),
                )
            };
        } else {
            let projection = projection.clone();
            let rows = list(
                grid.list.clone(),
                self.ozma_processor(cx, move |wb, index: usize, window, cx| {
                    let Some(view) = wb.ozma.as_ref() else { return div().into_any_element() };
                    let Some(model) = view.model_at(scope) else { return div().into_any_element() };
                    if index >= view.grid_at(scope).rows.len() {
                        return div().into_any_element();
                    }
                    wb.ozma_table_line(view, model, &projection, Some(index), false, window, cx)
                }),
            )
            .size_full();
            table = table.child(div().flex_1().min_h_0().child(rows));
        }
        let totals = grid.totals.iter().any(Option::is_some);
        if totals {
            table = table.child(self.ozma_table_line(view, model, &projection, None, true, window, cx));
        }
        let pane = div()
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
            .when(islands, |d| {
                d.child(gpui::canvas(
                    move |bounds, window, cx| {
                        if (f32::from(bounds.size.width) - previous).abs() > 0.5 {
                            crate::workbench::part_view::redraw_after_frame(window, cx);
                        }
                    },
                    |_, _, _, _| (),
                ).absolute().inset_0())
            })
            .map(|d| self.ozma_range_events(d, view, scope, projection, cx))
            .child(table);
        if !empty {
            return pane.into_any_element();
        }
        // A new scroll handle has no bounds until prepaint. Center the message
        // in the unscrolled pane in the same layout pass as the column headings.
        let header = px(view.design.row_height(true, view.compact));
        div()
            .relative()
            .flex()
            .flex_col()
            .flex_1()
            .min_h_0()
            .min_w_0()
            .child(pane)
            .child(self.ozma_empty(view, true).absolute().left_0().right_0().top(header).bottom(if totals { header } else { px(0.) }))
            .into_any_element()
    }
}

#[cfg(test)]
#[test]
fn label_fix_mass_sort_keeps_the_anchor_and_only_changes_the_epoch_for_actual_moves() {
    let mut page = super::model::records::tests::writable();
    page["info"]["columns"][2]["valueType"] = serde_json::json!({"type":"array","subtype":{"type":"reference","entity":{"schema":"crm","name":"teams"}}});
    page["result"]["rows"] = Value::Array((0..6000).map(|index| {
        let id = if index < 3000 { 1 } else { 2 };
        serde_json::json!({"values":[{},{},{"value":[id],"attributes":{"options_view":{"ref":{"name":"teams"},"args":{"team":id}}}}]})
    }).collect());
    let mut model = Model::parse(&page).unwrap();
    let mut grid = Grid::default();
    grid.reset(&model);
    grid.sort(&model, 2);
    grid.list.scroll_to(gpui::ListOffset { item_ix: 3200, offset_in_item: px(3.) });
    let before = grid.epoch;
    let first = model.first_labels("crm").unwrap().apply(&mut model, &serde_json::json!({"options":[{"id":1,"label":"10"}]}));
    grid.labels_changed(&model, first);
    assert_eq!(grid.epoch, before);
    assert_eq!(grid.list.logical_scroll_top().item_ix, 3200);
    let second = model.next_labels(&[]).unwrap().apply(&mut model, &serde_json::json!({"options":[{"id":2,"label":"0"}]}));
    grid.labels_changed(&model, second);
    assert_eq!(grid.epoch, before + 1);
    assert_eq!(grid.rows, (3000..6000).chain(0..3000).collect::<Vec<_>>());
    assert_eq!(grid.list.logical_scroll_top(), gpui::ListOffset { item_ix: 200, offset_in_item: px(3.) });
}
