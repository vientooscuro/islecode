//! Board.vue keys columns by their value. Keep GPUI handles on the owning Grid,
//! and only logical positions in navigation history.
use super::super::realtime::Patch;
use super::{Board, Lane, Model};
use gpui::{ListAlignment, ListOffset, ListState, ScrollHandle, point, px};
use serde_json::Value;
use std::{cell::{OnceCell, Ref, RefCell}, collections::{BTreeSet, HashMap}, sync::Arc};

pub(super) const GAP: f32 = super::super::design::SMALL;
const MAX_LANE: f32 = 420.;

#[derive(Clone)]
pub(in crate::workbench::ozma) struct Position {
    scope: usize,
    main: Value,
    group: usize,
    first: Option<(Value, f32)>,
    cards: HashMap<Value, CardPosition>,
}

impl Position {
    pub(in crate::workbench::ozma) fn rows(&self) -> impl Iterator<Item = usize> + '_ {
        self.cards.values().filter_map(|p| p.row)
    }

    // A replacement has no reverse edge. Resolve its identity only if a second
    // change can move another card across the viewport in the same patch.
    pub(in crate::workbench::ozma) fn include_replaced_rows(&self, old: &Model, page: &Model, patch: &Patch, wanted: &mut BTreeSet<usize>) {
        if patch.indices.len() < 2 || !self.rows().any(|row| patch.reverse[row].is_none()) {
            return;
        }
        if let Some(Ok(board)) = old.board.get() && patch.indices.iter().enumerate().all(|(index, &row)| {
            old.board_value(row, board.group) == page.board_value(index, board.group)
                && board.order.is_none_or(|col| old.board_value(row, col) == page.board_value(index, col))
        }) {
            return;
        }
        wanted.extend(self.rows().filter(|&row| patch.reverse[row].is_none()));
    }
}

#[derive(Clone)]
struct CardPosition {
    top: ListOffset,
    row: Option<usize>,
    rank: f64,
}

impl CardPosition {
    fn resolve(&self, lane: &Lane) -> ListOffset {
        // The stable rank sort breaks ties in source-row order. Look for the old
        // rank too, so a card moved to the bottom cannot pull the viewport along.
        let index = self.row.and_then(|row| lane.cards.binary_search_by(|card| {
            card.rank.unwrap_or(0.).total_cmp(&self.rank).then_with(|| card.row.cmp(&row))
        }).ok());
        ListOffset { item_ix: index.unwrap_or(self.top.item_ix), ..self.top }
    }
}

#[derive(Default)]
pub(in crate::workbench::ozma) struct Scroll(OnceCell<Box<RefCell<Viewport>>>);

#[derive(Default)]
pub(super) struct Viewport {
    generation: Option<Arc<()>>,
    pending: Option<Box<Position>>,
    group: usize,
    padding: f32,
    stride: f32,
    pub(super) horizontal: ScrollHandle,
    lanes: Vec<(Value, Option<ListState>, Arc<()>)>,
}

impl Scroll {
    pub(in crate::workbench::ozma) fn label_rows(&self, model: &Model) -> Vec<usize> {
        let (Some(state), Some(Ok(board))) = (self.0.get(), model.board.get()) else { return Vec::new() };
        let viewport = state.borrow();
        if !viewport.generation.as_ref().is_some_and(|g| Arc::ptr_eq(g, &board.generation)) { return Vec::new() }
        let first = ((-f32::from(viewport.horizontal.offset().x) - viewport.padding) / viewport.stride) as usize;
        let count = 1 + (f32::from(viewport.horizontal.bounds().size.width) / viewport.stride).ceil() as usize;
        let mut rows = Vec::new();
        for (lane, (_, list, _)) in board.lanes.iter().zip(&viewport.lanes).skip(first).take(count.min(16)) {
            if let Some(list) = list {
                rows.extend(lane.cards.iter().skip(list.logical_scroll_top().item_ix).take(16).map(|card| card.row));
            }
        }
        rows
    }

    pub(in crate::workbench::ozma) fn remember(&self, model: &Model) -> Option<Box<Position>> {
        self.0.get()?.borrow().position(model)
    }

    pub(in crate::workbench::ozma) fn restore(&mut self, model: &Model, position: Option<Box<Position>>, remap: impl Fn(usize) -> Option<usize>) {
        if let Some(mut position) = position.filter(|p| p.scope == model.scope && p.main == model.main
            && model.column_attrs.get(p.group).is_some_and(|a| a["board_group"] == true))
        {
            if let (Some(state), Some(Ok(board))) = (self.0.get(), model.board.get())
                && state.borrow().generation.as_ref().is_some_and(|g| Arc::ptr_eq(g, &board.generation))
            {
                return;
            }
            for card in position.cards.values_mut() {
                card.row = card.row.and_then(&remap);
            }
            self.0.get_or_init(Default::default).borrow_mut().pending = Some(position);
        }
    }

    /// The width of a lane: the declared one, or a share of a window that is wider than all of them, up to MAX_LANE.
    pub(super) fn lane_width(&self, board: &Board) -> f32 {
        let count = board.lanes.len() as f32;
        let window = self.0.get().map_or(0., |state| f32::from(state.borrow().horizontal.bounds().size.width));
        if board.width >= MAX_LANE { board.width } else { ((window - GAP * (count - 1.)) / count).floor().clamp(board.width, MAX_LANE) }
    }

    pub(super) fn viewport(&self, model: &Model, board: &Board, padding: f32, width: f32) -> Ref<'_, Viewport> {
        let cell = self.0.get_or_init(Default::default);
        let mut viewport = cell.borrow_mut();
        if !viewport.generation.as_ref().is_some_and(|g| Arc::ptr_eq(g, &board.generation)) {
            viewport.reconcile(model, board, padding, width);
        } else if viewport.padding != padding {
            let x = viewport.horizontal.offset().x;
            if x < px(0.) {
                let shifted = (x + px(viewport.padding - padding)).min(px(0.));
                viewport.horizontal.set_offset(point(shifted, px(0.)));
            }
            viewport.padding = padding;
        }
        viewport.stride = width + GAP;
        drop(viewport);
        cell.borrow()
    }
}

impl Viewport {
    pub(super) fn list(&self, index: usize) -> Option<ListState> {
        self.lanes[index].1.clone()
    }

    fn position(&self, model: &Model) -> Option<Box<Position>> {
        // Another clean read may finish while a detail still covers the board.
        if self.pending.is_some() {
            return self.pending.clone();
        }
        let x = -f32::from(self.horizontal.offset().x);
        let first = if x > 0. {
            // In the gap, anchor to the next lane with a negative inset.
            let left = x - self.padding;
            let index = ((left + GAP) / self.stride).floor() as usize;
            self.lanes.get(index).map(|(key, _, _)| (key.clone(), left - self.stride * index as f32))
        } else {
            None
        };
        // Only an already-rendered projection can resolve the list's old indices.
        let board = model.board.get().and_then(|result| result.as_ref().ok())
            .filter(|board| self.generation.as_ref().is_some_and(|g| Arc::ptr_eq(g, &board.generation)));
        let cards: HashMap<_, _> = self.lanes.iter().enumerate().filter_map(|(index, (key, list, _))| {
            let top = list.as_ref()?.logical_scroll_top();
            if top == ListOffset::default() {
                return None;
            }
            let card = board.and_then(|b| b.lanes[index].cards.get(top.item_ix));
            let row = card.map(|c| c.row);
            let rank = card.and_then(|c| c.rank).unwrap_or(0.);
            Some((key.clone(), CardPosition { top, row, rank }))
        }).collect();
        (first.is_some() || !cards.is_empty()).then(|| Box::new(Position {
            scope: model.scope, main: model.main.clone(), group: self.group, first, cards,
        }))
    }

    fn reconcile(&mut self, model: &Model, board: &Board, padding: f32, width: f32) {
        let saved = self.pending.take().or_else(|| self.position(model)).filter(|p| p.group == board.group);
        self.generation = Some(board.generation.clone());
        self.group = board.group;
        self.padding = padding;
        self.stride = width + GAP;
        let mut x = 0.;
        let mut previous = std::mem::take(&mut self.lanes).into_iter();
        self.lanes = board.lanes.iter().enumerate().map(|(index, lane)| {
            if let Some((key, inset)) = saved.as_ref().and_then(|p| p.first.as_ref())
                && *key == lane.value
            {
                x = padding + index as f32 * self.stride + inset.min(width);
            }
            if let Some(existing) = previous.next()
                && existing.0 == lane.value && Arc::ptr_eq(&existing.2, &lane.revision)
            {
                return existing;
            }
            let list = (!lane.cards.is_empty()).then(|| {
                let state = ListState::new(lane.cards.len(), ListAlignment::Top, px(100.));
                if let Some(top) = saved.as_ref().and_then(|p| p.cards.get(&lane.value)) {
                    // ListState clamps the index and fills backwards for a shorter lane.
                    state.scroll_to(top.resolve(lane));
                }
                state
            });
            (lane.value.clone(), list, lane.revision.clone())
        }).collect();
        self.horizontal.set_offset(point(px(-x.max(0.)), px(0.)));
    }
}
