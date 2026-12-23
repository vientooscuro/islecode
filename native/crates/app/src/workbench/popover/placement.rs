//! Where a popover goes: hanging from the control that opened it, or in the middle of the window. One place decides it
//! for every quick input, so no caller passes its button on.

use std::time::Duration;

use gpui::{App, Bounds, Pixels, PressedControl, Size, Window, point, px, size};

/// The space between a control and its popover, and the least one to the window's edges.
pub(super) const GAP: f32 = 6.;
pub(super) const EDGE: f32 = 8.;
/// A popover opens below its control while this much room is there, however much more there is above.
const ENOUGH: f32 = 320.;
/// How long after the press, or after the step before it, a quick input still belongs to the control. An extension may
/// have to start first.
const FRESH: Duration = Duration::from_secs(5);
/// A wider control is a row: the popover hangs from it where the pointer was.
const ROW_WIDTH: f32 = 320.;
/// Larger than this both ways is no control but a surface that hears clicks, such as an editor.
const SURFACE: (f32, f32) = (480., 80.);

/// The control a quick input hangs from, while the window keeps its size.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(in crate::workbench) struct Origin {
    pub control: Bounds<Pixels>,
    pub beside: bool,
    viewport: Size<Pixels>,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) enum Edge {
    Top(f32),
    /// The popover grows up from here.
    Bottom(f32),
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) struct Place {
    pub left: f32,
    pub edge: Edge,
    /// The most height it can take.
    pub room: f32,
}

impl Origin {
    /// The control that was just pressed. `bar` is the activity bar, whose popovers open beside it.
    pub(in crate::workbench) fn of_press(window: &Window, bar: Option<Bounds<Pixels>>, cx: &App) -> Option<Origin> {
        let press = window.pressed_control()?;
        let fresh = cx.background_executor().now().saturating_duration_since(press.at) <= FRESH;
        if !fresh || press.viewport != window.viewport_size() {
            return None;
        }
        let control = control_of(&press)?;
        Some(Origin { control, beside: bar.is_some_and(|bar| bar.size.height > bar.size.width && bar.contains(&control.center())), viewport: press.viewport })
    }

    pub(in crate::workbench) fn holds(&self, window: &Window) -> bool {
        self.viewport == window.viewport_size()
    }
}

fn control_of(press: &PressedControl) -> Option<Bounds<Pixels>> {
    let bounds = press.bounds;
    let (width, height) = (f32::from(bounds.size.width), f32::from(bounds.size.height));
    if width > SURFACE.0 && height > SURFACE.1 {
        return None;
    }
    if width <= ROW_WIDTH {
        return Some(bounds);
    }
    let left = f32::from(press.position.x - bounds.left() - px(EDGE)).clamp(0., width - 2. * EDGE);
    Some(Bounds::new(point(bounds.left() + px(left), bounds.top()), size(px(2. * EDGE), bounds.size.height)))
}

/// The place of a popover `width` wide at its control.
pub(super) fn beside_or_below(control: Bounds<Pixels>, beside: bool, width: f32, viewport: Size<Pixels>) -> Place {
    let (window_width, window_height) = (f32::from(viewport.width), f32::from(viewport.height));
    let [left, top, right, bottom] = [control.left(), control.top(), control.right(), control.bottom()].map(f32::from);
    let last = (window_width - EDGE - width).max(EDGE);
    if beside {
        let left = if right + GAP <= last { right + GAP } else { left - GAP - width };
        let (edge, room) = match (top + bottom) / 2. < window_height / 2. {
            true => (Edge::Top(top.max(EDGE)), window_height - top.max(EDGE) - EDGE),
            false => (Edge::Bottom(bottom.min(window_height - EDGE)), bottom.min(window_height - EDGE) - EDGE),
        };
        return Place { left: left.clamp(EDGE, last).round(), edge, room };
    }
    // From the control's left edge, else to its right one, else as far right as it goes.
    let left = if left <= last { left } else { right - width };
    let (above, below) = (top - GAP - EDGE, window_height - bottom - GAP - EDGE);
    let (edge, room) = match below >= ENOUGH || below >= above {
        true => (Edge::Top(bottom + GAP), below),
        false => (Edge::Bottom(top - GAP), above),
    };
    Place { left: left.clamp(EDGE, last).round(), edge, room }
}

#[cfg(test)]
mod tests {
    use super::*;

    const WINDOW: Size<Pixels> = Size { width: px(1000.), height: px(700.) };

    fn control(left: f32, top: f32, width: f32, height: f32) -> Bounds<Pixels> {
        Bounds::new(point(px(left), px(top)), size(px(width), px(height)))
    }

    fn press(bounds: Bounds<Pixels>, x: f32) -> PressedControl {
        PressedControl { bounds, position: point(px(x), bounds.center().y), viewport: WINDOW, at: std::time::Instant::now() }
    }

    #[test]
    fn a_popover_goes_below_its_control_with_its_left_edge() {
        assert_eq!(beside_or_below(control(100., 6., 80., 30.), false, 300., WINDOW), Place { left: 100., edge: Edge::Top(42.), room: 650. });
    }

    #[test]
    fn a_popover_of_the_status_bar_goes_above_its_item() {
        assert_eq!(beside_or_below(control(100., 678., 60., 22.), false, 300., WINDOW), Place { left: 100., edge: Edge::Bottom(672.), room: 664. });
    }

    #[test]
    fn a_control_low_in_the_window_keeps_its_popover_below_while_there_is_room() {
        assert_eq!(beside_or_below(control(100., 330., 60., 22.), false, 300., WINDOW).edge, Edge::Top(358.));
        assert_eq!(beside_or_below(control(100., 360., 60., 22.), false, 300., WINDOW).edge, Edge::Bottom(354.));
    }

    #[test]
    fn a_popover_stays_in_the_window() {
        assert_eq!(beside_or_below(control(900., 678., 60., 22.), false, 300., WINDOW).left, 660., "to the right edge of its item");
        assert_eq!(beside_or_below(control(980., 678., 60., 22.), false, 300., WINDOW).left, 692., "an item past the edge");
        assert_eq!(beside_or_below(control(250., 6., 60., 22.), false, 984., WINDOW).left, 8., "as wide as the window");
    }

    #[test]
    fn a_popover_of_the_activity_bar_goes_beside_it() {
        assert_eq!(beside_or_below(control(4., 40., 40., 40.), true, 300., WINDOW), Place { left: 50., edge: Edge::Top(40.), room: 652. });
        assert_eq!(beside_or_below(control(4., 650., 40., 40.), true, 300., WINDOW), Place { left: 50., edge: Edge::Bottom(690.), room: 682. });
        assert_eq!(beside_or_below(control(956., 40., 40., 40.), true, 300., WINDOW).left, 650., "a bar on the right");
    }

    #[test]
    fn a_row_gives_the_place_of_the_pointer_and_a_surface_none() {
        assert_eq!(control_of(&press(control(10., 10., 60., 22.), 20.)), Some(control(10., 10., 60., 22.)));
        assert_eq!(control_of(&press(control(10., 100., 600., 22.), 200.)), Some(control(192., 100., 16., 22.)));
        assert_eq!(control_of(&press(control(10., 100., 600., 22.), 609.)), Some(control(594., 100., 16., 22.)));
        assert_eq!(control_of(&press(control(10., 100., 600., 500.), 200.)), None);
    }
}
