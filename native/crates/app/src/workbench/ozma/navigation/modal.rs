//! OzmaCRM links.ts::linkHandler and state/query.ts::closeWindow. A window is a
//! boundary in this tab's Back history. Only the current UserView owns a live UI.
use super::{Location, Route, View, Workbench};
use gpui::{Context, Window};
use serde_json::Value;

const MAX_WINDOWS: usize = 8;

pub(in crate::workbench::ozma) struct Modal {
    parent: usize,
    caption: String,
    generation: u64,
}

// One-shot presentation intent. Keep it out of the worker's named query and
// consume it before a route can become a history entry.
#[derive(Clone, Copy, Default, PartialEq, Eq)]
pub(in crate::workbench::ozma) enum WindowTarget {
    #[default]
    Current,
    Modal,
    Auto,
    Top,
}

impl WindowTarget {
    pub(in crate::workbench::ozma) fn from_link(link: &Value) -> Self {
        match link["target"].as_str() {
            Some("modal") => Self::Modal,
            Some("modal-auto") => Self::Auto,
            Some("top") => Self::Top,
            _ => Self::Current,
        }
    }

    pub(in crate::workbench::ozma) fn inherit(&mut self, previous: Self) {
        if *self == Self::Current || previous == Self::Top || *self == Self::Auto && previous == Self::Modal {
            *self = previous;
        }
    }

    fn opens(self, view: &View) -> bool {
        self == Self::Modal || self == Self::Auto && view.modals.is_empty()
    }
}

impl View {
    // No record bodies or arguments in the path. Don't retain an unbounded
    // server caption or show an old title after access or schema changes.
    fn mark_window(&mut self, parent: usize) {
        let title = if let Some(place) = self.history.get(parent) {
            place.route.target.as_ref().and_then(|t| t["name"].as_str())
        } else {
            self.model.as_ref().filter(|_| !self.cache.stale)
                .and_then(|m| m.user_label(&m.attrs["title"]))
                .or_else(|| self.route.target.as_ref()?.get("name")?.as_str())
        };
        let title = title.filter(|s| !s.trim().is_empty()).unwrap_or(&self.title).trim().lines().next().unwrap_or("UserView");
        let caption = match title.char_indices().nth(48) {
            Some((end, _)) => format!("{}…", &title[..end]),
            None => title.to_owned(),
        };
        self.modals.push(Modal { parent, caption, generation: self.cache.generation });
    }

    pub(in crate::workbench::ozma) fn modal_path(&self) -> String {
        let mut path = String::new();
        for frame in &self.modals {
            if !path.is_empty() {
                path.push_str("  ›  ");
            }
            path.push_str(if frame.generation == self.cache.generation { &frame.caption } else { "UserView" });
        }
        path
    }

    pub(super) fn at_modal_start(&self) -> bool {
        self.modals.last().is_some_and(|m| m.parent + 1 == self.history.len())
    }

    pub(super) fn pop_location(&mut self) -> Option<Location> {
        if self.at_modal_start() {
            self.modals.pop();
        }
        self.history.pop()
    }

    fn discard_inner_routes(&mut self, parent: usize) {
        for place in self.history.drain(parent + 1..) {
            self.cache.remove(place.cached);
        }
    }

    // Both direct navigation and committed action results use the same boundary.
    // The caller still decides how to save the parent (snapshot or fresh read).
    pub(super) fn window_navigation(&mut self, route: &mut Route, replace: bool) -> Option<bool> {
        let target = std::mem::take(&mut route.window);
        if target == WindowTarget::Top && let Some(first) = self.modals.first() {
            self.discard_inner_routes(first.parent);
            self.modals.clear();
            return Some(true);
        }
        if !target.opens(self) {
            return Some(replace);
        }
        if self.modals.len() >= MAX_WINDOWS {
            self.note("Close a window first or open the link in a new tab.");
            return None;
        }
        self.mark_window(self.history.len());
        Some(false)
    }

    // The parent of a redirecting panel is already loaded. A root redirect
    // instead replaces an intermediate query that must never be replayed.
    pub(in crate::workbench::ozma) fn redirected_route(
        &mut self, mut route: Route, scope: usize, cx: &mut Context<Workbench>,
    ) -> Result<(), &'static str> {
        if route.window.opens(self) {
            if scope != 0 {
                if self.modals.len() >= MAX_WINDOWS {
                    return Err("Close a window before opening another one.");
                }
                if self.dirty() || self.input.view.marked.is_some() {
                    return Err("Save or discard changes before following the UserView link.");
                }
                if !self.defer_modal_panel(scope) {
                    return Err("This panel is no longer available.");
                }
                self.mark_window(self.history.len());
                route.window = WindowTarget::Current;
                self.push_route(route, cx);
                self.reset_navigation();
                return Ok(());
            }
            if !self.at_modal_start() && self.modals.len() < MAX_WINDOWS && let Some(parent) = self.history.len().checked_sub(1) {
                self.mark_window(parent);
            }
            route.window = WindowTarget::Current;
        }
        self.result_route(route, true);
        Ok(())
    }

    pub(in crate::workbench::ozma) fn can_go_back(&self) -> bool {
        !self.history.is_empty() && self.visible() && self.idle() && self.reply.is_some() && self.live.inflight.is_none()
            && self.input.view.marked.is_none() && self.calendar.is_none() && !self.dirty()
    }

    // The first Escape belongs to a local toolbar or record, even when the
    // editor focus is on the page instead of an input.
    pub(in crate::workbench::ozma) fn dismiss_modal_control(&mut self) -> bool {
        let toolbar = self.models().map(|m| m.scope).find(|&scope| {
            let grid = self.grid_at(scope);
            grid.columns.open || grid.columns.layouts || grid.sizes_open
        });
        if let Some((_, grid)) = toolbar.and_then(|scope| self.grid_data(scope)) {
            grid.columns.open = false;
            grid.columns.layouts = false;
            grid.sizes_open = false;
            return true;
        }
        if !self.route.metadata_only() && !self.dirty() && self.detail.is_some() {
            self.set_detail(0, None);
            self.frames.hide();
            return true;
        }
        false
    }
}

impl Workbench {
    pub(in crate::workbench::ozma) fn ozma_close_modal(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(view) = self.ozma.as_ref().filter(|v| v.can_go_back()) else { return };
        if !self.workspace_trust.is_trusted() || self.ozma.draining() || !self.ozma.selected(view.tab) {
            return;
        }
        let Some(parent) = view.modals.last().map(|m| m.parent) else { return };
        self.ozma.as_mut().unwrap().discard_inner_routes(parent);
        window.focus(&self.editor_focus, cx);
        self.ozma_back(cx);
    }
}
