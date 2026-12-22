//! The design system of the UserView surfaces, on top of Palette. Sizes sit on a 4pt grid.
//! A surface insets its text by EDGE, so a card's title, chips, search box, first cell and
//! form labels share a left edge. Write a new surface with these names, not with numbers.
use super::palette::Palette;
use crate::theme::color_mix;
use gpui::{FontWeight, InteractiveElement, Rgba, StatefulInteractiveElement, Styled, px};

// Spacing.
pub(super) const HAIR: f32 = 2.;
pub(super) const TIGHT: f32 = 4.;
pub(super) const SMALL: f32 = 8.;
pub(super) const EDGE: f32 = crate::workbench::islands::TREE_ROW_INSET;
pub(super) const LOOSE: f32 = 16.;
pub(super) const WIDE: f32 = 24.;

// Heights. MIN_HIT is the smallest target a pointer has to reach.
pub(super) const MIN_HIT: f32 = 24.;
pub(super) const CONTROL: f32 = 28.;
pub(super) const PANEL_HEADER: f32 = 36.;
pub(super) const TOOLBAR: f32 = crate::workbench::islands::HEADER_HEIGHT;
/// A table's check and link slots: the 16px glyph of the first one starts at EDGE.
pub(super) const GLYPH_SLOT: f32 = EDGE * 2. + 16.;

// Corners: a control, a panel inside a card, a card or a window.
pub(super) const FIELD_RADIUS: f32 = 6.;
pub(super) const PANEL_RADIUS: f32 = 8.;
pub(super) const CARD_RADIUS: f32 = crate::workbench::islands::CARD_RADIUS;

// Type, as (size, line height). Nothing is smaller than CAPTION.
pub(super) const CAPTION: (f32, f32) = (12., 16.);
pub(super) const BODY: (f32, f32) = (13., 18.);
pub(super) const SUBTITLE: (f32, f32) = (14., 20.);
pub(super) const TITLE: (f32, f32) = (16., 21.);
/// Section, panel and column headings. Values and labels keep the regular weight.
pub(super) const STRONG: FontWeight = FontWeight::SEMIBOLD;
pub(super) const DISABLED_OPACITY: f32 = 0.5;

pub(super) trait Typeset: Styled + Sized {
    fn type_size(self, (size, line): (f32, f32)) -> Self {
        self.text_size(px(size)).line_height(px(line))
    }
}
impl<T: Styled> Typeset for T {}

/// The states of a clickable control. A border has to exist before the focus ring colors it,
/// otherwise the control grows by two pixels on focus.
pub(super) trait States: StatefulInteractiveElement + Styled + Sized {
    fn pressable(self, p: &Palette) -> Self {
        let (hover, pressed) = (p.hover, p.pressed());
        self.cursor_pointer().hover(move |d| d.bg(hover)).active(move |d| d.bg(pressed))
    }

    fn focus_ring(self, p: &Palette) -> Self {
        let focus = p.focus_line;
        self.border_1().focus_visible(move |d| d.border_color(focus))
    }
}
impl<T: StatefulInteractiveElement + Styled> States for T {}

/// Which corners of a field stay round. Fields right under each other read as one group.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) struct Edges {
    pub top: bool,
    pub bottom: bool,
}

impl Edges {
    pub(super) const ALONE: Self = Self { top: true, bottom: true };

    pub(super) fn round<E: Styled>(self, field: E) -> E {
        let radius = |round: bool| px(if round { FIELD_RADIUS } else { HAIR });
        field.rounded_t(radius(self.top)).rounded_b(radius(self.bottom))
    }
}

/// A surface for text or a choice, in the quiet look of workbench/fields.rs: a fill, and a
/// line only for focus and errors. High contrast themes keep the line at rest.
pub(super) trait FieldLook: InteractiveElement + Styled + Sized {
    fn field_look(self, p: &Palette) -> Self {
        self.min_h(px(CONTROL)).px(px(SMALL)).rounded(px(FIELD_RADIUS)).border_1().border_color(p.field_line).bg(p.input)
    }

    fn card_look(self, p: &Palette) -> Self {
        self.rounded(px(CARD_RADIUS)).border_1().border_color(p.card_border).bg(p.surface).overflow_hidden()
    }
}
impl<T: InteractiveElement + Styled> FieldLook for T {}

impl Palette {
    pub(super) fn pressed(&self) -> Rgba {
        color_mix(self.text, 0.12, self.surface)
    }

    /// The outline of a checked glyph. The accent of a high contrast theme can be transparent.
    pub(super) fn checked_line(&self) -> Rgba {
        if self.accent.a > 0. { self.accent } else { self.control }
    }

    /// Placeholder bars of a page that is loading.
    pub(super) fn skeleton(&self) -> Rgba {
        color_mix(self.text, 0.07, self.surface)
    }
}
