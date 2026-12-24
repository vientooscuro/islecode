//! Islands project tabs keep the same per-project lifetime as separate windows in
//! windowsMainService.ts. Only the active workbench owns the other entities.
use std::path::Path;

use gpui::{App, Context, Entity, EntityId, FocusHandle, ScrollHandle, Window, WindowHandle, WindowOptions};

use super::Workbench;
use crate::commands::Outcome;

#[derive(Default)]
pub(super) struct ProjectTabs {
    entries: Vec<ProjectEntry>,
    pub(super) scroll: ScrollHandle,
    pub(super) marks: super::project_mark::ProjectMarks,
}

pub(super) struct ProjectEntry {
    pub(super) id: EntityId,
    pub(super) label: String,
    pub(super) path: String,
    // The window root owns the selected entry. A strong reference here would form a cycle.
    parked: Option<Entity<Workbench>>,
    focus: Option<FocusHandle>,
}

impl ProjectTabs {
    pub(super) fn entries(&self) -> &[ProjectEntry] {
        &self.entries
    }
}

impl Workbench {
    fn project_entry(&self, id: EntityId) -> ProjectEntry {
        let label = self.workspace().map(|workspace| workspace.label()).filter(|name| !name.is_empty()).unwrap_or_else(|| "Empty Window".to_owned());
        let path = self.workspace_location().map(|path| path.display().to_string()).unwrap_or_else(|| label.clone());
        ProjectEntry { id, label, path, parked: None, focus: None }
    }

    pub(super) fn inactive_projects(&self) -> impl Iterator<Item = &Entity<Workbench>> {
        self.project_tabs.entries.iter().filter_map(|entry| entry.parked.as_ref())
    }

    pub(super) fn owns_window_focus(window: &Window, cx: &Context<Self>) -> bool {
        window.root::<Workbench>().flatten().is_none_or(|root| root.entity_id() == cx.entity_id())
    }

    pub(super) fn project_on(&self, location: &Path, cx: &App) -> Option<EntityId> {
        self.inactive_projects().find(|project| project.read(cx).workspace_location().is_some_and(|path| super::host::same_location(&path, location))).map(Entity::entity_id)
    }

    fn hide_project_webviews(&self) {
        for view in self.webview_panels.panels.iter().filter_map(|panel| panel.webview.as_ref()) {
            view.hide();
        }
        for inset in &self.webview_panels.insets {
            inset.hide_for_project_switch();
        }
        self.hide_extension_editors();
        self.hide_notebook_views();
        self.hide_ozma_frame_for_project_switch();
        self.hide_welcome_media();
    }

    pub(super) fn register_project_tabs(&mut self) {
        self.commands.register("workbench.action.switchProjectTab", |workbench, args, window, cx| {
            if let Some(index) = args.first().and_then(|arg| arg.as_u64())
                && let Some(entry) = workbench.project_tabs.entries.get(index as usize)
            {
                workbench.activate_project_tab(entry.id, window, cx);
            }
            Outcome::done()
        });
    }

    pub(super) fn activate_project_tab(&mut self, id: EntityId, window: &mut Window, cx: &mut Context<Self>) {
        if self.lifecycle.shutting_down || id == cx.entity_id() {
            return;
        }
        let Some(index) = self.project_tabs.entries.iter().position(|entry| entry.id == id) else { return };
        self.select_project(index, false, window, cx);
    }

    pub(super) fn detach_project_tab(&mut self, window: &mut Window, cx: &mut Context<Self>) -> bool {
        let Some(index) = self.project_tabs.entries.iter().position(|entry| entry.id == cx.entity_id()) else { return false };
        self.project_tabs.entries.remove(index);
        self.select_project(index.min(self.project_tabs.entries.len() - 1), true, window, cx);
        true
    }

    fn select_project(&mut self, index: usize, closing: bool, window: &mut Window, cx: &mut Context<Self>) {
        let mut tabs = std::mem::take(&mut self.project_tabs);
        if !closing {
            let current = tabs.entries.iter_mut().find(|entry| entry.id == cx.entity_id()).expect("selected project");
            current.parked = Some(cx.entity());
            current.focus = window.focused(cx);
        }
        let entry = &mut tabs.entries[index];
        let next = entry.parked.take().expect("inactive project");
        let focus = entry.focus.take();
        if tabs.entries.len() == 1 {
            tabs.entries.clear();
        } else {
            tabs.scroll.scroll_to_item(index);
        }
        self.menubar_update = None;
        self.installed_menubar = None;
        self.cancel_keybinding_repeat();
        self.hide_project_webviews();
        self.host.send("ExtHostWindow", "$onDidChangeWindowFocus", vec![false.into()]);
        window.set_root_view(next.clone());
        if !closing {
            self.schedule_host_sleep(window, cx);
        }
        next.update(cx, |workbench, cx| {
            workbench.project_tabs = tabs;
            // These caches describe the physical window, whose title still belongs to the previous tab.
            workbench.lifecycle.title = std::mem::take(&mut self.lifecycle.title);
            workbench.lifecycle.document_edited = self.lifecycle.document_edited;
            workbench.lifecycle.represented_filename = self.lifecycle.represented_filename.take();
            workbench.host.send("ExtHostWindow", "$onDidChangeWindowFocus", vec![window.is_window_active().into()]);
            workbench.window_activated(None, cx);
            window.focus(focus.as_ref().unwrap_or(&workbench.editor_focus), cx);
            workbench.wake_host(window, cx);
            cx.notify();
        });
    }
}

#[derive(Clone, Copy)]
pub(crate) struct TabTarget {
    pub handle: WindowHandle<Workbench>,
    pub index: Option<usize>,
}

pub(crate) fn open_workbench(
    target: Option<TabTarget>,
    options: WindowOptions,
    cx: &mut App,
    build: impl FnOnce(&mut Window, &mut App) -> Entity<Workbench>,
) -> anyhow::Result<WindowHandle<Workbench>> {
    let Some(TabTarget { handle, index }) = target else { return cx.open_window_sync(options, build) };
    handle.update(cx, |current, window, cx| {
        anyhow::ensure!(!current.lifecycle.shutting_down, "Project is closing");
        let focus = window.focused(cx);
        window.blur(cx);
        let next = build(window, cx);
        let mut entry = next.read(cx).project_entry(next.entity_id());
        entry.focus = window.focused(cx);
        entry.parked = Some(next);
        if let Some(focus) = focus {
            window.focus(&focus, cx);
        }
        if current.project_tabs.entries.is_empty() {
            let first = current.project_entry(cx.entity_id());
            current.project_tabs.entries.push(first);
        }
        let len = current.project_tabs.entries.len();
        let index = index.unwrap_or(len).min(len);
        current.project_tabs.entries.insert(index, entry);
        current.select_project(index, false, window, cx);
        Ok(handle)
    })?
}
