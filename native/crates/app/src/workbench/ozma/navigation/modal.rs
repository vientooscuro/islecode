//! OzmaCRM links.ts::linkHandler and state/query.ts::closeWindow. A window is a
//! boundary in this tab's Back history. Only the current UserView owns a live UI.
use super::super::{Layout, Phase, model::Model, view};
use super::{Location, Route, View, Workbench};
use crate::workbench::dialog_view::DialogButton;
use gpui::{Context, SharedString, TextAlign, Window};
use serde_json::Value;

const MAX_WINDOWS: usize = 8;

pub(in crate::workbench::ozma) struct Modal {
    parent: usize,
    caption: String,
    rights: u64,
}

/// The visible part of the table a window was opened from. Its page moves to the cache or goes
/// away, so the rows behind the window are plain text and keep nothing of the model.
pub(in crate::workbench::ozma) struct Backdrop {
    pub title: SharedString,
    pub columns: Vec<(SharedString, f32, TextAlign)>,
    pub rows: Vec<Vec<SharedString>>,
    pub leading: f32,
    pub row_height: f32,
}

impl Backdrop {
    const ROWS: usize = 48;
    const COLUMNS: usize = 24;

    fn of(view: &View, model: &Model, title: &str) -> Self {
        let table = view.layout == Layout::Table;
        let columns = if table { super::super::table::backdrop_columns(view, model, Self::COLUMNS) } else { Vec::new() };
        let grid = &view.grid;
        let text = |row: usize, col: usize| {
            let cell = &model.rows[row][col];
            if cell.kind["type"] == "bool" && cell.select_allowed {
                return if model.value(row, col) == true { "✓".into() } else { SharedString::default() };
            }
            super::super::model::table_preview(&cell.display).chars().take(80).collect::<String>().into()
        };
        let rows = if columns.is_empty() { Vec::new() } else {
            grid.rows.iter().skip(grid.list.logical_scroll_top().item_ix).take(Self::ROWS)
                .map(|&row| columns.iter().map(|(col, _)| text(row, *col)).collect()).collect()
        };
        Self {
            title: title.to_owned().into(),
            columns: columns.into_iter().map(|(col, width)| (model.column_caption(col).to_owned().into(), width, model.column_align(col))).collect(),
            rows,
            leading: super::super::table::leading_width(view, model),
            row_height: view.design.row_height(false, view.compact),
        }
    }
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
    // links.ts::attrToQueryLink. A link the user clicks opens in a window unless it names
    // another target. Action results, redirects and menu items stay in the page.
    pub(in crate::workbench::ozma) fn click_target(&self, scope: usize, link: &Value, target: &mut WindowTarget) {
        let named = matches!(link["target"].as_str(), Some("top" | "root" | "modal" | "blank" | "modal-auto"));
        if !named && self.layout_at(scope) != Layout::Menu {
            *target = WindowTarget::Auto;
        }
    }

    /// Open Record: a row of this page in a window over it. Its changes stay staged in the page.
    pub(in crate::workbench::ozma) fn detail_window(&self) -> bool {
        self.detail.is_some() && self.modals.is_empty() && self.design.native() && self.parent.is_none()
            && !self.detail_in_page && self.layout != Layout::Form && !self.route.metadata_only()
    }

    pub(in crate::workbench::ozma) fn windowed(&self) -> bool {
        !self.modals.is_empty() || self.detail_window()
    }

    // Only the page under the first window is drawn.
    pub(in crate::workbench::ozma) fn picture_page(&mut self) {
        if !self.modals.is_empty() {
            return;
        }
        if !self.detail_window() {
            self.cache.set_backdrop(None);
        } else if self.cache.backdrop().is_none() && !self.cache.stale {
            let picture = self.model.as_ref().map(|model| Backdrop::of(self, model, self.page_title()));
            self.cache.set_backdrop(picture);
        }
    }

    // A window with one record is as tall as the record. Everything that owns a scroll area
    // or a popup of its own takes the whole height.
    pub(in crate::workbench::ozma) fn fits_window(&self) -> bool {
        self.windowed() && self.design.native() && self.expanded_scope().is_none() && !self.expanded_note()
            && self.selection.is_none() && self.inspector.is_none() && !self.filters_active()
            && !matches!(self.phase, Phase::Choosing(_))
            && self.model.as_ref().is_some_and(|m| self.detail.is_some() || m.rows.len() == 1 && self.layout == Layout::Form)
    }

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
        if self.modals.is_empty() && self.cache.backdrop().is_none() {
            let backdrop = self.model.as_ref().filter(|_| parent == self.history.len() && !self.cache.stale).map(|m| Backdrop::of(self, m, &caption));
            self.cache.set_backdrop(backdrop);
        }
        self.modals.push(Modal { parent, caption, rights: self.cache.rights });
    }

    pub(in crate::workbench::ozma) fn modal_path(&self) -> String {
        let mut path = String::new();
        if self.detail_window() {
            path.push_str(self.page_title());
        }
        for frame in &self.modals {
            if !path.is_empty() {
                path.push_str("  ›  ");
            }
            path.push_str(if frame.rights == self.cache.rights { &frame.caption } else { "UserView" });
        }
        path
    }

    pub(in crate::workbench::ozma) fn at_modal_start(&self) -> bool {
        self.modals.last().is_some_and(|m| m.parent + 1 == self.history.len())
    }

    pub(super) fn pop_location(&mut self) -> Option<Location> {
        if self.at_modal_start() {
            self.modals.pop();
            if self.modals.is_empty() {
                self.cache.set_backdrop(None);
            }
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
            self.cache.set_backdrop(None);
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
        !self.history.is_empty() && self.settled() && !self.dirty()
    }

    fn settled(&self) -> bool {
        self.visible() && self.idle() && self.reply.is_some() && self.live.inflight.is_none()
            && self.input.view.marked.is_none() && self.calendar.is_none()
    }

    // Save in the question of ozma_close_modal. The committed write already asks for a read,
    // so the page behind the window takes it with its own position.
    pub(in crate::workbench::ozma) fn close_saved_window(&mut self) -> bool {
        if !std::mem::take(&mut self.close_saved) {
            return false;
        }
        let Some(parent) = self.modals.last().map(|m| m.parent) else { return false };
        self.discard_inner_routes(parent);
        self.restore_location();
        self.reset_navigation();
        self.status.clear();
        true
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
        if !self.route.metadata_only() && (!self.dirty() || self.detail_window()) && self.detail.is_some() {
            self.set_detail(0, None);
            self.frames.hide();
            return true;
        }
        false
    }
}

impl Workbench {
    pub(in crate::workbench::ozma) fn ozma_close_modal(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if !self.workspace_trust.is_trusted() || self.ozma.draining() {
            return;
        }
        let Some(view) = self.ozma.as_mut() else { return };
        if view.text_edit.is_some() && !view.apply_input(false, cx) {
            window.focus(&view.input.focus, cx);
            cx.notify();
            return;
        }
        if view.detail_window() {
            // Nothing is lost: the row keeps its changes, and the page offers to save them.
            if view.settled() {
                view.set_detail(0, None);
                view.frames.hide();
                window.focus(&self.editor_focus, cx);
                cx.notify();
            }
            return;
        }
        if view.parent.is_none() && view.settled() && view.dirty() && !view.modals.is_empty() {
            self.ozma_ask_to_close(window, cx);
            return;
        }
        let Some(view) = self.ozma.as_ref().filter(|v| v.can_go_back()) else { return };
        if !self.ozma.selected(view.tab) {
            return;
        }
        let Some(parent) = view.modals.last().map(|m| m.parent) else { return };
        self.ozma.as_mut().unwrap().discard_inner_routes(parent);
        window.focus(&self.editor_focus, cx);
        self.ozma_back(cx);
    }

    fn ozma_ask_to_close(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let view = self.ozma.as_ref().expect("an open window");
        let ticket = view.ticket();
        let title = view.page_title().to_owned();
        let (message, detail) = crate::workbench::actions::save_confirm_text(&[title]);
        let mut prompt = view::dialog(message, detail, None, "Save");
        prompt.icon = "warning";
        prompt.buttons.insert(1, DialogButton {
            label: crate::nls::localize_key(Some("vs/workbench/services/dialogs/browser/abstractFileDialogService#dontSave"), "Do&&n't Save").into_owned(),
            detail: None,
        });
        prompt.cancel = Some(2);
        let answer = self.show_custom_dialog(prompt, cx);
        cx.spawn_in(window, async move |wb, cx| {
            let Ok(answer) = answer.await else { return };
            let saved = wb.update_in(cx, |wb, window, cx| {
                let view = wb.ozma.as_mut().filter(|v| v.matches(&ticket) && !v.modals.is_empty())?;
                match answer.button {
                    0 => {
                        view.close_saved = true;
                        window.focus(&wb.editor_focus, cx);
                        return Some(wb.save_ozma(cx));
                    }
                    1 => {
                        let windows = view.modals.len();
                        wb.discard_ozma(cx);
                        // Discarding a draft already leaves its window.
                        if wb.ozma.as_ref().is_some_and(|v| v.modals.len() == windows) {
                            wb.ozma_close_modal(window, cx);
                        }
                    }
                    _ => {}
                }
                None
            });
            let Ok(Some(saved)) = saved else { return };
            let _ = saved.await;
            let _ = wb.update(cx, |wb, _| {
                if let Some(view) = wb.ozma.get_mut(ticket.tab) {
                    view.close_saved = false;
                }
            });
        }).detach();
    }

    // The page stays in the Back history, with its draft and its position.
    pub(in crate::workbench::ozma) fn ozma_expand_modal(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(view) = self.ozma.as_mut().filter(|v| v.idle()) {
            view.detail_in_page = view.detail_window();
            view.modals.clear();
            view.cache.set_backdrop(None);
            view.frames.hide();
            window.focus(&self.editor_focus, cx);
            cx.notify();
        }
    }
}
