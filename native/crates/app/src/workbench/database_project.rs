//! A database project: a folder IsleCode makes and manages, whose `.islecode/database.json` names its connections.
//! The Databases extension owns that file. To the workbench the project is a folder like any other, with the
//! database's objects where the files are.
use std::io;
use std::path::{Path, PathBuf};

use config::workspace::Workspace;
use gpui::{Context, Window};

use super::Workbench;
use super::workspace_actions::{OpenConfig, Openable};
use crate::commands::Outcome;
use crate::quick_input::{Kind, Look, Popover, QuickInput};

#[cfg(test)]
mod tests;

pub(crate) const NEW: &str = "rscode.projects.newDatabase";
pub(super) const VIEW: &str = "rscode.databases.project";
const MARKER: &str = ".islecode/database.json";
/// Under the user data folder.
const HOME: &str = "DatabaseProjects";
const MAX_NAME: usize = 60;

fn is_project(folder: &Path) -> bool {
    folder.join(MARKER).is_file()
}

/// A single folder with the marker: the extension reads the first folder's file only.
pub(super) fn is_workspace(workspace: &Workspace) -> bool {
    workspace.file.is_none() && workspace.folders.first().and_then(|folder| folder.local_path()).is_some_and(is_project)
}

/// The name as one folder's name on every platform, `None` when nothing is left of it.
fn folder_name(name: &str) -> Option<String> {
    let safe: String = name.chars().map(|c| if c.is_control() || "/\\:*?\"<>|".contains(c) { ' ' } else { c }).collect();
    let words = safe.split_whitespace().collect::<Vec<_>>().join(" ");
    let short: String = words.chars().take(MAX_NAME).collect();
    // No hidden folder and no `..`; Windows drops the dots at an end.
    let name = short.trim_matches(|c| c == '.' || c == ' ');
    (!name.is_empty()).then(|| name.to_owned())
}

/// Makes the project under `home`. A taken name gets a number, so no other project is touched.
fn create(home: &Path, name: &str) -> io::Result<PathBuf> {
    let name = folder_name(name).ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "Enter a name with letters or digits."))?;
    std::fs::create_dir_all(home)?;
    let mut number = 1;
    let folder = loop {
        let folder = home.join(if number == 1 { name.clone() } else { format!("{name} {number}") });
        match std::fs::create_dir(&folder) {
            Ok(()) => break folder,
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => number += 1,
            Err(error) => return Err(error),
        }
    };
    std::fs::create_dir(folder.join(".islecode"))?;
    std::fs::write(folder.join(MARKER), "{\n\t\"version\": 1,\n\t\"connections\": []\n}\n")?;
    Ok(folder)
}

impl Workbench {
    pub(super) fn register_database_projects(&mut self) {
        self.commands.register(NEW, |workbench, args, window, cx| {
            let new_tab = args.first().is_none_or(|args| args["newTab"] != false);
            workbench.ask_database_project(new_tab, window, cx);
            Outcome::done()
        });
    }

    /// Asks for the name only. The new project opens with the connection form of the Databases extension.
    pub(super) fn ask_database_project(&mut self, new_tab: bool, window: &mut Window, cx: &mut Context<Self>) {
        let mut input = QuickInput::new(0, Kind::InputBox);
        input.title = Some("New Database Project".into());
        input.placeholder = Some("Project name, for example Sales CRM".into());
        if self.islands_design() {
            input.popover = Some(Popover { look: Look::Projects, anchor: Some(("islands-title", if new_tab { "islands-project-add" } else { "islands-project" })) });
        }
        let name = self.ask_input(input, window, cx);
        let home = cx.try_global::<crate::AppState>().map(|app| app.user_data.join(HOME));
        cx.spawn_in(window, async move |workbench, cx| {
            let Ok(Ok(name)) = name.await else { return };
            let Some(name) = name.as_str().map(str::to_owned) else { return };
            let _ = workbench.update_in(cx, |workbench, window, cx| {
                let Some(home) = home else { return workbench.notify_error("Database projects need a user data folder.") };
                workbench.open_new_database_project(&home, &name, new_tab, window, cx);
            });
        })
        .detach();
    }

    fn open_new_database_project(&mut self, home: &Path, name: &str, new_tab: bool, window: &mut Window, cx: &mut Context<Self>) {
        match create(home, name) {
            Ok(folder) => {
                // IsleCode made this folder a moment ago and nothing else is in it.
                self.set_trusted_folders(std::slice::from_ref(&folder), true, window, cx);
                let config = OpenConfig { project_tab: new_tab, ..OpenConfig::default() };
                self.open_window_with(vec![Openable::of(folder)], None, config, window, cx);
            }
            Err(error) => self.notify_error(&format!("The project could not be created: {error}")),
        }
    }
}
