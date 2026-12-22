//! The shape of a table while its first page loads. Nothing moves, so waiting costs no frames.
use super::super::{Workbench, design::{EDGE, FIELD_RADIUS, FieldLook, LOOSE, SMALL, TIGHT}};
use crate::theme::color_mix;
use gpui::{Div, Stateful, IntoElement, div, prelude::*, px, relative};

const ROWS: usize = 9;
// Uneven lengths read as text. Each row starts at another place of the list.
const LENGTHS: [f32; 7] = [0.62, 0.41, 0.74, 0.35, 0.55, 0.47, 0.68];

impl Workbench {
    pub(in crate::workbench::ozma) fn ozma_skeleton(&self, status: impl IntoElement) -> Stateful<Div> {
        let p = self.ozma_palette();
        let high_contrast = self.theme.kind.is_high_contrast();
        let line = |row: usize| {
            let fade = 1. - row as f32 / (ROWS + 2) as f32;
            let bar = color_mix(p.skeleton(), fade, p.surface);
            div().flex().flex_none().items_center().gap(px(LOOSE)).h(px(if row == 0 { 32. } else { 40. })).px(px(EDGE))
                .border_b_1().border_color(color_mix(p.border, 0.6 * fade, p.surface))
                .when(row == 0, |el| el.bg(p.header))
                .children((0..5).map(|col| {
                    div().flex_1().min_w_0().child(div().h(px(SMALL)).rounded(px(TIGHT)).bg(bar).w(relative(LENGTHS[(row * 3 + col) % LENGTHS.len()])))
                }))
        };
        div()
            .relative()
            .flex()
            .flex_col()
            .flex_1()
            .min_h_0()
            .min_w_0()
            .id("ozma-skeleton")
            .card_look(&p)
            .when(!high_contrast, |el| el.children((0..=ROWS).map(line)))
            .child(
                div().absolute().inset_0().flex().items_center().justify_center()
                    .child(div().px(px(EDGE)).py(px(TIGHT)).rounded(px(FIELD_RADIUS)).bg(p.surface).child(status)),
            )
    }
}
