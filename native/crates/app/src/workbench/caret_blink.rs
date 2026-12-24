//! The blink of the native inputs' carets and of the terminal's cursor. A frame that draws a caret keeps the timer
//! going, so nothing wakes the renderer without one: Metal's driver holds hundreds of MB until about a second passes
//! without a frame (`port/notes.md`, "Memory of an idle window").

use std::cell::{Cell, RefCell};
use std::rc::Rc;
use std::time::Duration;

use gpui::{App, Entity, EntityId, Task, Window};

/// Half of a native caret's 1s blink.
pub(super) const CARET_BLINK_INTERVAL: Duration = Duration::from_millis(500);

#[derive(Clone, Default)]
pub(super) struct CaretBlink(Rc<State>);

#[derive(Default)]
struct State {
    /// Whether a blinking caret drew since the last tick; the timer stops once none does.
    drawn: Cell<bool>,
    /// What draws the caret's last frame again.
    view: RefCell<Option<CaretView>>,
    running: Cell<bool>,
    timer: RefCell<Option<Task<()>>>,
}

#[derive(Clone)]
enum CaretView {
    Part(EntityId),
    /// The Workbench without its cached parts, through its `root_ping` (`redraw_root`).
    Root(Entity<()>),
}

impl CaretView {
    fn draw_again(&self, cx: &mut App) {
        match self {
            CaretView::Part(view) => cx.notify(*view),
            CaretView::Root(ping) => ping.update(cx, |_, cx| cx.notify()),
        }
    }
}

impl CaretBlink {
    /// The focused input drew its caret, in either half of the blink: the view draws again every half until it stops
    /// drawing one. `root` is the Workbench and its `root_ping`.
    pub(super) fn painted(&self, root: &(EntityId, Entity<()>), window: &Window, cx: &mut App) {
        let view = window.current_view();
        *self.0.view.borrow_mut() = Some(if view == root.0 { CaretView::Root(root.1.clone()) } else { CaretView::Part(view) });
        self.0.drawn.set(true);
        if self.0.running.replace(true) {
            return;
        }
        let state = Rc::downgrade(&self.0);
        *self.0.timer.borrow_mut() = Some(cx.spawn(async move |cx| {
            loop {
                cx.background_executor().timer(CARET_BLINK_INTERVAL).await;
                let Some(state) = state.upgrade() else { return };
                let Some(view) = state.view.borrow().clone().filter(|_| state.drawn.take()) else {
                    state.running.set(false);
                    return;
                };
                cx.update(|cx| view.draw_again(cx));
            }
        }));
    }

    /// The caret moved: the next frame that draws it starts the blink again.
    pub(super) fn restart(&self) {
        *self.0.timer.borrow_mut() = None;
        self.0.running.set(false);
    }

    /// The window's (de)activation hides or shows the caret of its focused input.
    pub(super) fn window_activation_changed(&self, cx: &mut App) {
        let view = self.0.view.borrow().clone();
        if let Some(view) = view {
            view.draw_again(cx);
        }
    }

    #[cfg(test)]
    pub(super) fn in_root(&self) -> bool {
        matches!(*self.0.view.borrow(), Some(CaretView::Root(_)))
    }

    #[cfg(test)]
    pub(super) fn running(&self) -> bool {
        self.0.running.get()
    }
}
