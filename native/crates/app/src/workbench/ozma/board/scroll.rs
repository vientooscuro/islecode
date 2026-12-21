//! Board.vue keys columns by their value. Keep GPUI handles on the owning Grid,
//! and only logical positions in navigation history.
use super::{Board, Model};
use gpui::{ListAlignment, ListOffset, ListState, ScrollHandle, point, px};
use serde_json::Value;
use std::{cell::{OnceCell, Ref, RefCell}, collections::HashMap, sync::Arc};

pub(super) const GAP: f32 = 10.;

#[derive(Clone)]
pub(in crate::workbench::ozma) struct Position {
    scope: usize,
    main: Value,
    group: usize,
    first: Option<(Value, f32)>,
    cards: HashMap<Value, ListOffset>,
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
    lanes: Vec<(Value, Option<ListState>)>,
}

impl Scroll {
    pub(in crate::workbench::ozma) fn remember(&self, model: &Model) -> Option<Box<Position>> {
        self.0.get()?.borrow().position(model)
    }

    pub(in crate::workbench::ozma) fn restore(&mut self, model: &Model, position: Option<Box<Position>>) {
        if let Some(position) = position.filter(|p| p.scope == model.scope && p.main == model.main
            && model.column_attrs.get(p.group).is_some_and(|a| a["board_group"] == true))
        {
            self.0.get_or_init(Default::default).borrow_mut().pending = Some(position);
        }
    }

    pub(super) fn viewport(&self, model: &Model, board: &Board, padding: f32) -> Ref<'_, Viewport> {
        let cell = self.0.get_or_init(Default::default);
        let mut viewport = cell.borrow_mut();
        if !viewport.generation.as_ref().is_some_and(|g| Arc::ptr_eq(g, &board.generation)) {
            viewport.reconcile(model, board, padding);
        } else if viewport.padding != padding {
            let x = viewport.horizontal.offset().x;
            if x < px(0.) {
                let shifted = (x + px(viewport.padding - padding)).min(px(0.));
                viewport.horizontal.set_offset(point(shifted, px(0.)));
            }
            viewport.padding = padding;
        }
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
            self.lanes.get(index).map(|(key, _)| (key.clone(), left - self.stride * index as f32))
        } else {
            None
        };
        let cards: HashMap<_, _> = self.lanes.iter().filter_map(|(key, list)| {
            let top = list.as_ref()?.logical_scroll_top();
            (top != ListOffset::default()).then(|| (key.clone(), top))
        }).collect();
        (first.is_some() || !cards.is_empty()).then(|| Box::new(Position {
            scope: model.scope, main: model.main.clone(), group: self.group, first, cards,
        }))
    }

    fn reconcile(&mut self, model: &Model, board: &Board, padding: f32) {
        let saved = self.pending.take().or_else(|| self.position(model)).filter(|p| p.group == board.group);
        self.generation = Some(board.generation.clone());
        self.group = board.group;
        self.padding = padding;
        self.stride = board.width + GAP;
        let mut x = 0.;
        self.lanes.clear();
        self.lanes = board.lanes.iter().enumerate().map(|(index, lane)| {
            if let Some((key, inset)) = saved.as_ref().and_then(|p| p.first.as_ref())
                && *key == lane.value
            {
                x = padding + index as f32 * self.stride + inset.min(board.width);
            }
            let list = (!lane.cards.is_empty()).then(|| {
                let state = ListState::new(lane.cards.len(), ListAlignment::Top, px(100.));
                if let Some(top) = saved.as_ref().and_then(|p| p.cards.get(&lane.value)) {
                    // ListState clamps the index and fills backwards for a shorter lane.
                    state.scroll_to(*top);
                }
                state
            });
            (lane.value.clone(), list)
        }).collect();
        self.horizontal.set_offset(point(px(-x.max(0.)), px(0.)));
    }
}
