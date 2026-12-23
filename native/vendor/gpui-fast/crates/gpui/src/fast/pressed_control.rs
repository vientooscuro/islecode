//! The control of the last press, for what a click opens.
//!
//! A menu or a picker hangs from the control that opened it, but the code
//! that opens it often runs far from the click listener: behind a command, a
//! task or another process. The window remembers the bounds of the innermost
//! element with click listeners under the last mouse down, so one place can
//! ask for them instead of every listener passing them on. The next press
//! and any key forget it: what a key opens hangs from nothing.

use std::time::Instant;

use crate::{App, Bounds, Pixels, PlatformInput, Point, Size, Window};

/// The control the pointer pressed last.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct PressedControl {
    /// The bounds of the control in the window.
    pub bounds: Bounds<Pixels>,
    /// Where the pointer was.
    pub position: Point<Pixels>,
    /// The size of the window's content at the press: a resize moves the control.
    pub viewport: Size<Pixels>,
    /// When it was pressed, on the executor's clock.
    pub at: Instant,
}

impl Window {
    /// The control the pointer pressed last, unless a key was pressed since.
    pub fn pressed_control(&self) -> Option<PressedControl> {
        self.pressed_control
    }

    /// Makes `bounds` the control pressed last, as for an item of a menu,
    /// which is gone when what it opens shows, or forgets it.
    pub fn set_pressed_control(&mut self, bounds: Option<Bounds<Pixels>>, cx: &App) {
        self.pressed_control = bounds.map(|bounds| PressedControl {
            bounds,
            position: bounds.center(),
            viewport: self.viewport_size(),
            at: cx.background_executor().now(),
        });
    }
}

/// Forgets the control before a press or a key goes to the listeners.
pub(crate) fn forget(window: &mut Window, event: &PlatformInput) {
    if matches!(event, PlatformInput::MouseDown(_) | PlatformInput::KeyDown(_)) {
        window.pressed_control = None;
    }
}

/// A press on an element with click listeners. The innermost one hears it
/// first, and keeps it.
pub(crate) fn note(window: &mut Window, bounds: Bounds<Pixels>, position: Point<Pixels>, cx: &App) {
    if window.pressed_control.is_none() {
        window.pressed_control = Some(PressedControl {
            bounds,
            position,
            viewport: window.viewport_size(),
            at: cx.background_executor().now(),
        });
    }
}
