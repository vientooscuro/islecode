//! The shape of a page while its first read is in flight, so the rows land where the bars were.
//! Nothing moves: a pulse would repaint the window for as long as a server is slow.
use super::design::{CONTROL, EDGE, FIELD_RADIUS, FieldLook, HAIR, LOOSE, SMALL, TIGHT};
use super::{View, Workbench};
use crate::theme::color_mix;
use gpui::{Div, IntoElement, Role, Stateful, div, prelude::*, px, relative};

const FIELDS: usize = 6;
const ROWS: usize = 9;
// Uneven lengths read as text. Each line starts at another place of the list.
const LENGTHS: [f32; 7] = [0.62, 0.41, 0.74, 0.35, 0.55, 0.47, 0.68];

impl Workbench {
    fn ozma_bar(&self, index: usize, fade: f32) -> Div {
        let p = self.ozma_palette();
        div().h(px(SMALL)).w(relative(LENGTHS[index % LENGTHS.len()])).rounded(px(TIGHT)).bg(color_mix(p.skeleton(), fade, p.surface))
    }

    /// `status` names what the page waits for.
    pub(super) fn ozma_skeleton(&self, view: &View, status: impl IntoElement) -> Stateful<Div> {
        let p = self.ozma_palette();
        // A link opens a record in a window. Back returns to the layout it left.
        let form = view.return_to.as_ref().map_or(view.windowed(), |(layout, _)| *layout == super::Layout::Form);
        let bars = !self.theme.kind.is_high_contrast();
        div()
            .id("ozma-skeleton")
            .role(Role::Group)
            .relative()
            .flex()
            .flex_col()
            .min_h_0()
            .min_w_0()
            .when(!form, |d| d.flex_1())
            .card_look(&p)
            .when(bars && form, |d| d.child(self.ozma_form_skeleton()))
            .when(bars && !form, |d| d.child(self.ozma_table_skeleton(view, ROWS)))
            .when(!bars, |d| d.min_h(px(120.)))
            .child(
                div().absolute().inset_0().flex().items_center().justify_center()
                    .child(div().px(px(EDGE)).py(px(TIGHT)).rounded(px(FIELD_RADIUS)).bg(p.surface).child(status)),
            )
    }

    fn ozma_form_skeleton(&self) -> Div {
        let p = self.ozma_palette();
        div().w_full().flex().flex_col().gap(px(self.field_gap(TIGHT))).px(px(EDGE)).py(px(SMALL)).children((0..FIELDS).map(|row| {
            div().flex().items_center().gap(px(LOOSE)).h(px(CONTROL))
                .child(div().w(relative(0.3)).child(self.ozma_bar(row * 3, 1.)))
                .child(div().flex_1().h_full().rounded(px(HAIR)).bg(p.input))
        }))
    }

    pub(super) fn ozma_table_skeleton(&self, view: &View, rows: usize) -> Div {
        let p = self.ozma_palette();
        div().w_full().flex().flex_col().children((0..=rows).map(|row| {
            let fade = 1. - row as f32 / (ROWS + 2) as f32;
            div().flex_none().flex().items_center().px(px(EDGE)).gap(px(LOOSE)).h(px(view.design.row_height(row == 0, view.compact)))
                .border_b_1().border_color(color_mix(p.border, 0.6 * fade, p.surface)).when(row == 0, |d| d.bg(p.header))
                .children((0..5).map(|col| div().flex_1().min_w_0().child(self.ozma_bar(row * 3 + col, fade))))
        }))
    }
}
