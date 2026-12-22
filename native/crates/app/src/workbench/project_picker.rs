//! The project list under the Islands title bar's project chip and "+": the open projects, then the recent ones, each
//! able to open in this window, in a new tab or in a new window. A recent file is no project, so
//! `workbench.action.openRecent` keeps the list with files.

use std::path::Path;

use gpui::{Context, EntityId, Window};
use serde_json::Value;

use super::Workbench;
use super::workspace_actions::{OpenConfig, recent_openable, split_recent_label};
use crate::commands::Outcome;
use crate::main_thread_quick_open::Owner;
use crate::quick_input::{Button, Entry, Event, Item, Kind, Look, Popover, QuickInput, path_label};
use crate::recently_opened;

#[cfg(test)]
mod tests;

pub(crate) const SHOW: &str = "rscode.projects.show";
pub(crate) const ADD: &str = "rscode.projects.add";
const NEW_TAB_BUTTON: i64 = 0;

#[derive(Clone)]
enum Pick {
    OpenFolder,
    NewDatabase,
    /// A project of this window.
    Tab(EntityId),
    /// An entry of the recently opened list.
    Recent(Value),
}

pub struct ProjectPicker {
    /// "+": Enter opens a new tab, where the chip's list replaces the project.
    add: bool,
    picks: Vec<Pick>,
}

impl Workbench {
    pub(super) fn register_project_picker(&mut self) {
        for (id, add) in [(SHOW, false), (ADD, true)] {
            self.commands.register(id, move |workbench, _, window, cx| {
                workbench.show_projects(add, window, cx);
                Outcome::done()
            });
        }
    }

    fn show_projects(&mut self, add: bool, window: &mut Window, cx: &mut Context<Self>) {
        if !self.islands_design() {
            drop(self.execute_command("workbench.action.openRecent", Vec::new(), window, cx));
            return;
        }
        let mut picks = vec![Pick::OpenFolder, Pick::NewDatabase];
        let mut entries = vec![Entry::Item(Item { handle: 0, label: "Open Folder...".into(), icon: Some("folder-opened".into()), always_show: true, ..Item::default() })];
        entries.push(Entry::Item(Item { handle: 1, label: "New Database Project...".into(), icon: Some("database".into()), ..Item::default() }));

        // One project has no tabs, so its entry comes from the workbench itself.
        let current = cx.entity_id();
        let mut open: Vec<_> = self.project_tabs.entries().iter().map(|entry| (entry.id, entry.label.clone(), entry.path.clone())).collect();
        if open.is_empty() && let Some(location) = self.workspace_location() {
            let label = self.workspace().map(|workspace| workspace.label()).unwrap_or_default();
            open.push((current, label, location.display().to_string()));
        }
        if !open.is_empty() {
            entries.push(Entry::Separator(Some("Open Projects".into())));
        }
        for (id, label, path) in &open {
            let (_, parent) = split_recent_label(&path_label(Path::new(path), None));
            entries.push(Entry::Item(Item { handle: picks.len() as i64, id: Some(path.clone()), label: label.clone(), description: Some(parent), picked: *id == current, ..Item::default() }));
            picks.push(Pick::Tab(*id));
        }

        let recent = recently_opened::load(&mut self.shared_storage.lock().unwrap());
        entries.push(Entry::Separator(Some("Recent Projects".into())));
        let first_recent = picks.len() as i64;
        for entry in recent.workspaces {
            // Entries of other schemes (remote) are left out: the port opens `file` paths only.
            let Some(path) = recently_opened::path(&entry) else { continue };
            if open.iter().any(|(.., open)| super::host::same_location(Path::new(open), &path)) {
                continue;
            }
            let (label, parent) = split_recent_label(&recently_opened::label(&entry));
            let mut buttons = vec![Button { handle: 1, codicon: Some("close".into()), tooltip: Some("Remove from Recent Projects".into()), ..Button::default() }];
            if !add {
                buttons.insert(0, Button { handle: NEW_TAB_BUTTON, codicon: Some("add".into()), tooltip: Some("Open in New Tab".into()), ..Button::default() });
            }
            entries.push(Entry::Item(Item { handle: picks.len() as i64, id: Some(path.display().to_string()), label, description: Some(parent), buttons, ..Item::default() }));
            picks.push(Pick::Recent(entry));
        }

        let mut input = QuickInput::new(0, Kind::QuickPick);
        input.placeholder = Some(if add { "Add a project to this window" } else { "Search projects" }.into());
        input.title = add.then(|| "Open in New Tab".into());
        input.match_on_description = true;
        input.sort_by_label = false;
        input.popover = Some(Popover { look: Look::Projects, anchor: Some(("islands-title", if add { "islands-project-add" } else { "islands-project" })) });
        input.set_items(entries);
        if picks.len() as i64 > first_recent {
            input.set_active_items(&[first_recent]);
        }
        let id = self.quick_inputs.add(input, Owner::Projects(ProjectPicker { add, picks }));
        self.show_quick_input(id, window, cx);
        self.flush_quick_input_events(window, cx);
    }

    pub fn project_picker_event(&mut self, id: i64, event: Event, window: &mut Window, cx: &mut Context<Self>) {
        let Some(Owner::Projects(picker)) = self.quick_inputs.owner(id) else { return };
        let add = picker.add;
        let pick = |handle: i64| picker.picks.get(handle as usize).cloned();
        match event {
            Event::Accept(_) => {
                let Some(pick) = self.quick_inputs.get(id).and_then(|input| input.selected_handles().first().copied()).and_then(pick) else { return };
                let force_new_window = window.modifiers().platform;
                self.hide_quick_input_by_id(id, window, cx);
                match pick {
                    Pick::OpenFolder => {
                        let command = if add { "workbench.action.openProjectTab" } else { "workbench.action.files.openFolder" };
                        drop(self.execute_command(command, Vec::new(), window, cx));
                    }
                    Pick::NewDatabase => self.ask_database_project(add, window, cx),
                    Pick::Tab(project) => self.activate_project_tab(project, window, cx),
                    Pick::Recent(entry) => self.open_recent_project(&entry, add, force_new_window, window, cx),
                }
            }
            Event::TriggerItemButton(handle, button, _) => {
                let Some(Pick::Recent(entry)) = pick(handle) else { return };
                if button == NEW_TAB_BUTTON && !add {
                    self.hide_quick_input_by_id(id, window, cx);
                    self.open_recent_project(&entry, true, false, window, cx);
                    return;
                }
                let uri = recently_opened::location(&entry).to_string();
                recently_opened::remove(&mut self.shared_storage.lock().unwrap(), &[&uri]);
                if let Some(input) = self.quick_inputs.get_mut(id) {
                    input.remove_item(handle);
                }
                self.recently_opened_changed(window, cx);
            }
            Event::Hide => self.quick_inputs.remove(id),
            _ => {}
        }
    }

    fn open_recent_project(&mut self, entry: &Value, new_tab: bool, force_new_window: bool, window: &mut Window, cx: &mut Context<Self>) {
        let config = OpenConfig { force_new_window, project_tab: new_tab && !force_new_window, ..OpenConfig::default() };
        self.open_window_with(vec![recent_openable(entry)], None, config, window, cx);
    }
}
