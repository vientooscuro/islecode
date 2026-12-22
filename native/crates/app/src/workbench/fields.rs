//! The look of a text field. In the Islands design a field is a quiet fill: no line around it at rest, a thin one in
//! the accent while it has the focus, the full color only for an error. Fields under each other then read as one
//! group and not as a stack of frames. Upstream's design and the high contrast themes keep upstream's borders.

use gpui::{Rgba, Styled, px};

use super::Workbench;

/// The share of the text color in the fill, over whatever the field stands on.
const REST: f32 = 0.06;
const FOCUSED: f32 = 0.09;
/// On a light surface a darker fill reads as disabled, so the focus takes some of it away.
const FOCUSED_LIGHT: f32 = 0.03;
/// How much of the focus and error colors the line has.
const FOCUS_LINE: f32 = 0.5;
const ERROR_LINE: f32 = 0.8;
/// Between two fields that belong together, such as Find and Replace.
pub(super) const GROUP_GAP: f32 = 1.;

/// A field's place in a group whose fields stand under each other.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Place {
    Alone,
    First,
    Last,
}

impl Workbench {
    pub(super) fn quiet_fields(&self) -> bool {
        self.islands_layout() && !self.theme.kind.is_high_contrast()
    }

    /// The 1px border: always there, so nothing moves when it gets its color. `resting` is upstream's color of a field
    /// without the focus.
    pub(super) fn field_border(&self, focused: bool, error: Option<Rgba>, resting: Rgba) -> Rgba {
        if !self.quiet_fields() {
            return error.unwrap_or_else(|| if focused { self.color("focusBorder") } else { resting });
        }
        let line = |color: Rgba, share: f32| Rgba { a: color.a * share, ..color };
        match (error, focused) {
            (Some(error), _) => line(error, ERROR_LINE),
            (None, true) => line(self.color("focusBorder"), FOCUS_LINE),
            (None, false) => gpui::transparent_black().into(),
        }
    }

    /// `field_border` for a field that upstream gives `input.border`.
    pub(super) fn input_border(&self, focused: bool) -> Rgba {
        self.field_border(focused, None, self.theme.color("input.border").unwrap_or_else(|| self.color("input.background")))
    }

    pub(super) fn field_fill(&self, focused: bool) -> Rgba {
        self.field_fill_or(focused, self.color("input.background"))
    }

    /// `field_fill` for a field whose fill has another color, `classic`, in upstream's design.
    pub(super) fn field_fill_or(&self, focused: bool, classic: Rgba) -> Rgba {
        if !self.quiet_fields() {
            return classic;
        }
        let share = match focused {
            true if self.theme.kind.is_light() => FOCUSED_LIGHT,
            true => FOCUSED,
            false => REST,
        };
        Rgba { a: share, ..self.foreground_or("foreground") }
    }

    /// The corners of a field: those between two fields of a group are nearly square.
    pub(super) fn field_corners<E: Styled>(&self, field: E, place: Place, classic: f32) -> E {
        let (round, inner) = (px(self.ui_radius(classic)), px(2.));
        match place {
            Place::First if self.quiet_fields() => field.rounded_t(round).rounded_b(inner),
            Place::Last if self.quiet_fields() => field.rounded_t(inner).rounded_b(round),
            _ => field.rounded(round),
        }
    }

    /// The space between two fields of a group, `classic` in upstream's design.
    pub(super) fn field_gap(&self, classic: f32) -> f32 {
        if self.quiet_fields() { GROUP_GAP } else { classic }
    }
}
