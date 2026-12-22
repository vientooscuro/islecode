//! The shape of a page while its first read is in flight, so the rows land where the bars were.
//! The bars do not move: a pulse would repaint the window for as long as a server is slow.
use super::design::{CONTROL, EDGE, FIELD_RADIUS, FieldLook, HAIR, LOOSE, SMALL, TIGHT};
use super::{View, Workbench};
use gpui::{Div, div, prelude::*, px, relative};

const PARTS: [f32; 6] = [0.5, 0.34, 0.62, 0.42, 0.55, 0.3];

impl Workbench {
    fn ozma_bar(&self, part: f32) -> Div {
        div().h(px(EDGE)).w(relative(part)).rounded(px(TIGHT)).bg(self.ozma_palette().skeleton())
    }

    pub(super) fn ozma_skeleton(&self, view: &View) -> Div {
        // A link opens a record in a window. Back returns to the layout it left.
        let form = view.return_to.as_ref().map_or(!view.modals.is_empty(), |(layout, _)| *layout == super::Layout::Form);
        if form { self.ozma_form_skeleton() } else { self.ozma_table_skeleton(view, usize::MAX) }
    }

    fn ozma_form_skeleton(&self) -> Div {
        let p = self.ozma_palette();
        div().w_full().flex().flex_col().gap(px(self.field_gap(TIGHT))).px(px(EDGE)).py(px(SMALL)).card_look(&p).children(PARTS.map(|part| {
            div().flex().items_center().gap(px(LOOSE)).h(px(CONTROL))
                .child(div().w(relative(0.3)).child(self.ozma_bar(part)))
                .child(div().flex_1().h_full().rounded(px(FIELD_RADIUS)).bg(p.skeleton()))
        }))
    }

    /// `rows` limits a nested panel. A page fills what it has and clips the rest.
    pub(super) fn ozma_table_skeleton(&self, view: &View, rows: usize) -> Div {
        const MOST: usize = 40;
        let p = self.ozma_palette();
        let nested = rows < MOST;
        let line = |header: bool, index: usize| {
            div().flex_none().flex().items_center().px(px(EDGE)).gap(px(EDGE)).h(px(view.design.row_height(header, view.compact)))
                .border_b_1().border_color(p.border).when(header, |d| d.bg(p.header))
                .children([0, 1, 2, 3].map(|col| div().flex_1().child(self.ozma_bar(PARTS[(index + col) % PARTS.len()]))))
        };
        div().w_full().flex().flex_col().overflow_hidden()
            .when(!nested, |d| d.flex_1().min_h_0().card_look(&p))
            .when(nested, |d| d.pb(px(HAIR)))
            .child(line(true, 0))
            .children((0..rows.min(MOST)).map(|index| line(false, index)))
    }
}
