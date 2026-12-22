//! Clean Build Folder (`rscode.cleanBuildFolder`), RSCode's own: `clean_build.rs` finds the project and what cleans it on
//! the background. A tool's own clean runs as a task, an Xcode project goes to its extension, and folders go after a question.

use std::path::{Path, PathBuf};

use futures::channel::oneshot;
use gpui::{AsyncWindowContext, Context, PromptLevel, WeakEntity, Window};
use serde_json::{Value, json};

use super::Workbench;
use crate::clean_build::{CleanCommand, Plan, changed, plan, remove};
use crate::commands::Outcome;
use crate::dialog::InTests;
use crate::keybindings::Item as Keybinding;
use crate::notifications::{Notification, Severity};
use crate::tasks::configuration::Task;

#[cfg(test)]
mod tests;

pub(super) const CLEAN: &str = "rscode.cleanBuildFolder";
/// The Xcode extension's half. It asks by itself, and answers whether the clean went through.
const XCODE: &str = "rscode.xcode.cleanBuildFolder";
/// A message box does not scroll.
const LISTED: usize = 20;

/// Over every extension's keys and Delete Line, under the user's. Only macOS has the key, after Xcode.
pub(super) fn keybindings() -> Vec<Keybinding> {
    let key = || Keybinding::new(crate::keybindings::parse_keybinding("shift+cmd+k"), CLEAN, None, crate::contextkey::Expr::deserialize("!terminalFocus"), true);
    cfg!(target_os = "macos").then(key).into_iter().collect()
}

pub(super) fn add_palette_item(menu: &mut Vec<crate::command_palette::MenuItem>) {
    // The menu comes again with each profile.
    menu.retain(|item| item.id != CLEAN);
    menu.push(crate::command_palette::MenuItem { id: CLEAN.into(), title: "Clean Build Folder".into(), category: None, description: None, when: None, precondition: None, source: None });
}

/// The folder a message names.
fn name(path: &Path) -> String {
    path.file_name().unwrap_or(path.as_os_str()).to_string_lossy().into_owned()
}

fn listed(lines: &[String]) -> String {
    let more = lines.len().saturating_sub(LISTED);
    let shown = lines[..lines.len() - more].join("\n");
    if more == 0 { shown } else { format!("{shown}\nand {more} more") }
}

fn task(command: &CleanCommand) -> Task {
    let line = command.line();
    Task {
        id: format!("{CLEAN}:{}:{line}", command.folder.display()),
        label: line.clone(),
        name: line,
        definition: json!({ "type": "shell" }),
        execution: Some(json!({ "command": command.program, "args": command.args, "options": { "cwd": command.folder } })),
        source: json!({ "label": "Clean Build Folder" }),
        presentation: json!({ "showReuseMessage": false, "clear": true }),
        run_options: json!({}),
        workspace_folder: Some(command.folder.clone()),
        ..Task::default()
    }
}

impl Workbench {
    pub(super) fn register_clean_build_command(&mut self) {
        self.commands.register(CLEAN, |workbench, _, window, cx| workbench.with_task_trust(window, cx, |workbench, window, cx| workbench.clean_build_folder(window, cx)));
    }

    /// The workspace folder to clean in and the active file inside it.
    fn clean_target(&self) -> Result<(PathBuf, Option<PathBuf>), &'static str> {
        let folders = self.workspace_folders();
        let file = self.editors.active().filter(|editor| editor.document().scheme == "file").map(|editor| editor.document().path.clone());
        if let Some(file) = file
            && let Some(folder) = folders.iter().filter(|folder| file.starts_with(folder)).max_by_key(|folder| folder.components().count())
        {
            return Ok((folder.clone(), Some(file)));
        }
        match folders.as_slice() {
            [] => Err("Open a folder to clean its build."),
            [folder] => Ok((folder.clone(), None)),
            _ => Err("The workspace has several folders. Open a file of the project to clean."),
        }
    }

    fn clean_build_folder(&mut self, window: &mut Window, cx: &mut Context<Self>) -> Outcome {
        let target = if self.tasks.cleaning { Err("A clean is running already.") } else { self.clean_target() };
        let (root, file) = match target {
            Ok(target) => target,
            Err(reason) => {
                self.notify_warning(reason);
                cx.notify();
                return Outcome::done();
            }
        };
        self.tasks.cleaning = true;
        let git = self.git_program();
        let (reply, receiver) = oneshot::channel();
        cx.spawn_in(window, async move |workbench, cx| {
            let notification = clean(&workbench, cx, root, file, git).await;
            let _ = workbench.update(cx, |workbench, cx| {
                workbench.tasks.cleaning = false;
                if let Some((severity, message)) = notification {
                    workbench.notify(Notification::new(severity, message));
                }
                cx.notify();
            });
            let _ = reply.send(Ok(Value::Null));
        })
        .detach();
        Outcome::Pending(receiver)
    }
}

/// Runs the whole plan and gives what the user should know, or nothing after a Cancel or when the terminal shows it.
async fn clean(workbench: &WeakEntity<Workbench>, cx: &mut AsyncWindowContext, root: PathBuf, file: Option<PathBuf>, git: String) -> Option<(Severity, String)> {
    let found = {
        let (root, git) = (root.clone(), git.clone());
        cx.background_executor().spawn(async move { plan(&root, file.as_deref(), &git) }).await
    };
    let Some(plan) = found else {
        return Some((Severity::Info, format!("Found no project in {} that Clean Build Folder knows how to clean.", name(&root))));
    };
    let trusted = |cx: &mut AsyncWindowContext| workbench.read_with(cx, |workbench, _| workbench.workspace_trust.is_trusted()).unwrap_or(false);
    let project = name(&plan.folder);
    let kept = if plan.kept.is_empty() { String::new() } else { format!(" Kept:\n{}", listed(&plan.kept)) };
    if plan.remove.is_empty() && plan.xcode.is_empty() && plan.commands.is_empty() {
        let severity = if kept.is_empty() { Severity::Info } else { Severity::Warning };
        return Some((severity, format!("{project} has no build output to remove.{kept}")));
    }
    let mut failed = Vec::new();
    let Plan { xcode, commands, .. } = &plan;
    let (xcode, commands) = (xcode.clone(), commands.clone());
    let removed = plan.remove.len();
    if removed > 0 {
        let paths: Vec<String> = plan.remove.iter().map(|path| path.display().to_string()).collect();
        let answer = cx.update(|window, cx| {
            // Extension tests answer no dialog: nothing goes without a person.
            crate::dialog::show_message_box(window, InTests::Refuse, PromptLevel::Warning, &format!("Delete the build output of {project}?"), Some(&format!("{}\n\nThis cannot be undone.", listed(&paths))), &["Delete", "Cancel"], None, cx)
        });
        if !matches!(answer.ok()?.await, Ok((0, _))) || !trusted(cx) {
            return None;
        }
        failed = cx.background_executor().spawn(async move { remove(&plan, &git) }).await;
    }
    if !xcode.is_empty() {
        let outcome = workbench.update_in(cx, |workbench, window, cx| workbench.execute_command(XCODE, vec![json!(xcode)], window, cx)).ok()?;
        let answer = match outcome {
            Outcome::Ready(answer) => answer,
            Outcome::Pending(answer) => answer.await.unwrap_or(Ok(Value::Null)),
        };
        match answer {
            Ok(Value::Bool(true)) => {}
            // The extension has said why, or the user chose Cancel.
            Ok(_) => return (!failed.is_empty()).then(|| (Severity::Error, format!("Could not delete:\n{}", listed(&failed)))),
            Err(error) => {
                let message = error["message"].as_str().unwrap_or_default();
                failed.push(if message.ends_with("not found") { "The Xcode extension is not running, so the Xcode project was not cleaned.".into() } else { message.to_owned() });
            }
        }
    }
    for command in &commands {
        if !trusted(cx) {
            return None;
        }
        if !command.asks.is_empty() {
            let paths: Vec<String> = command.asks.iter().map(|path| path.display().to_string()).collect();
            let message = format!("Let {} clean delete a folder that may not be the build output of {project}?", command.program);
            let detail = format!("{}\n\nIt is not the target folder of a project inside of {}. This cannot be undone.", listed(&paths), root.display());
            let answer = cx.update(|window, cx| crate::dialog::show_message_box(window, InTests::Refuse, PromptLevel::Warning, &message, Some(&detail), &["Delete", "Cancel"], None, cx));
            if !matches!(answer.ok()?.await, Ok((0, _))) || !trusted(cx) {
                return None;
            }
        }
        let checked = command.clone();
        if let Some(reason) = cx.background_executor().spawn(async move { changed(&checked) }).await {
            failed.push(format!("{} did not run: {reason}", command.program));
            continue;
        }
        let ended = workbench.update_in(cx, |workbench, window, cx| workbench.run_task(task(command), window, cx)).ok()?;
        match ended.await {
            Ok(Some(0)) => {}
            Ok(Some(code)) => failed.push(format!("{} ended with exit code {code}. The terminal has its output.", command.line())),
            // The user closed the terminal.
            _ => break,
        }
    }
    if !failed.is_empty() {
        return Some((Severity::Error, format!("Clean Build Folder did not finish in {project}:\n{}", listed(&failed))));
    }
    if !kept.is_empty() {
        return Some((Severity::Warning, format!("Cleaned {project}.{kept}")));
    }
    (removed > 0).then(|| (Severity::Info, format!("Deleted the build output of {project}.")))
}
