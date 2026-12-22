//! Build, Run, Debug and Stop of the title bar (`rscode.project.*`), the same in every project: Build only builds, Run
//! builds and launches without a debugger, Debug under one. Run and Debug are debug sessions, so Stop and Restart have
//! one owner. The Xcode extension and `rscode.project-runner` do the work of a project without a launch.json.

use std::path::Path;

use futures::channel::oneshot;
use futures::future::{Either, select};
use gpui::{Context, Window};
use serde_json::{Value, json};

use super::Workbench;
use super::debug_service::on_workbench;
use super::debug_task_runner::DebugTasks;
use super::task_service::find_task;
use crate::commands::Outcome;
use crate::debug::session::Session;
use crate::keybindings::{Item as Keybinding, parse_keybinding};
use crate::project_kind::{Found, find, is_marker};
use crate::tasks::configuration::Task;

#[cfg(test)]
mod tests;

pub(super) const BUILD: &str = "rscode.project.build";
pub(super) const RUN: &str = "rscode.project.run";
pub(super) const DEBUG: &str = "rscode.project.debug";
pub(super) const STOP: &str = "rscode.project.stop";
const XCODE: &str = "rscode-xcode";
const PROJECT: &str = "rscode-project";
/// The type SweetPad's session on a device has; the Xcode extension starts it.
const XCODE_DEVICE: &str = "sweetpad-lldb";
const XCODE_ACTIVE: &str = "rscode.xcode.active";
/// How long a session gets to end by itself.
const END_LIMIT: std::time::Duration = std::time::Duration::from_secs(5);
/// Set by the two extensions while they build.
const XCODE_BUILDING: &str = "rscode.xcode.building";
const PROJECT_BUILDING: &str = "rscode.projects.building";

#[derive(Default)]
pub(super) struct ProjectRun {
    found: Found,
    /// The one default build task, then the tasks it depends on, by id.
    build_tasks: Vec<String>,
    scan: Option<gpui::Task<()>>,
    starting: Option<Start>,
    /// Pressed while another start prepares: it follows once that one gave up.
    next: Option<(bool, Vec<Value>)>,
}

struct Start {
    no_debug: bool,
    cancelled: bool,
    /// The sessions it takes the place of. A cancel stops them again, which disconnects one that ignores `terminate`.
    replaced: Vec<String>,
}

/// What Run and Debug start.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Target {
    Xcode,
    /// The selected launch configuration, or upstream's guess from the active file.
    Configured,
    Project,
}

/// After every extension's keys, under the user's. Ctrl+D is Debug in every keymap on macOS; a terminal keeps it as the
/// end of input, and a text box as Delete Right. IDEA's Run keys reach a project without a launch.json too.
pub(super) fn keybindings() -> Vec<Keybinding> {
    let free = "!terminalFocus && !inQuickOpen && (editorTextFocus || !inputFocus)";
    let key = |key: &str, command: &str, when: &str| Keybinding::new(parse_keybinding(key), command, None, crate::contextkey::Expr::deserialize(when), true);
    let idea = format!("config.rscode.keymap == 'idea' && {free}");
    if cfg!(target_os = "macos") { vec![key("ctrl+d", DEBUG, free), key("ctrl+r", RUN, &idea)] } else { vec![key("shift+f9", DEBUG, &idea), key("shift+f10", RUN, &idea)] }
}

pub(super) fn add_palette_items(menu: &mut Vec<crate::command_palette::MenuItem>) {
    for (id, title) in [(BUILD, "Build Project"), (RUN, "Run Project Without Debugging"), (DEBUG, "Debug Project"), (STOP, "Stop Project")] {
        // The menu comes again with each profile.
        menu.retain(|item| item.id != id);
        menu.push(crate::command_palette::MenuItem { id: id.into(), title: title.into(), category: None, description: None, when: None, precondition: None, source: None });
    }
}

impl Workbench {
    pub(super) fn register_project_run_commands(&mut self) {
        self.commands.register(BUILD, |workbench, _, window, cx| workbench.build_project(window, cx));
        self.commands.register(RUN, |workbench, args, window, cx| workbench.start_project(true, args, window, cx));
        self.commands.register(DEBUG, |workbench, args, window, cx| workbench.start_project(false, args, window, cx));
        self.commands.register(STOP, |workbench, _, window, cx| workbench.stop_project(window, cx));
    }

    /// Looks for a project again: the folders or one of their markers changed.
    pub(super) fn find_projects(&mut self, cx: &mut Context<Self>) {
        self.find_default_build_task(cx);
        let folders = self.workspace_folders();
        self.project_run.scan = Some(cx.spawn(async move |workbench, cx| {
            let found = cx.background_executor().spawn(async move { find(&folders) }).await;
            let _ = workbench.update(cx, |workbench, cx| {
                if workbench.project_run.found != found {
                    workbench.project_run.found = found;
                    cx.notify();
                }
            });
        }));
    }

    pub(super) fn project_markers_changed<'a>(&mut self, mut paths: impl Iterator<Item = &'a Path>, cx: &mut Context<Self>) {
        // A build floods the watcher, so the names go first.
        let folders = self.workspace_folders();
        let near = |path: &Path| path.parent().is_some_and(|folder| folders.iter().any(|root| folder == root || folder.parent() == Some(root)));
        if paths.any(|path| is_marker(path) && near(path)) {
            self.find_projects(cx);
        }
    }

    pub(super) fn find_default_build_task(&mut self, cx: &mut Context<Self>) {
        let all = self.configured_tasks();
        let defaults: Vec<&Task> = all.iter().filter(|task| super::task_quick_pick::is_default_build(task)).collect();
        let mut build = if let [task] = defaults[..] { vec![task] } else { Vec::new() };
        let mut next = 0;
        while let Some(task) = build.get(next).copied() {
            next += 1;
            for dependency in task.depends_on.iter().filter_map(|reference| find_task(&all, reference)) {
                if let Some(dependency) = all.iter().find(|task| task.id == dependency.id)
                    && build.iter().all(|known| known.id != dependency.id)
                {
                    build.push(dependency);
                }
            }
        }
        let build: Vec<String> = build.into_iter().map(|task| task.id.clone()).collect();
        if self.project_run.build_tasks != build {
            self.project_run.build_tasks = build;
            cx.notify();
        }
    }

    /// The extension host is gone, and with it who would end these builds and programs.
    pub(super) fn project_host_disposed(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        for key in [XCODE_BUILDING, PROJECT_BUILDING] {
            self.context_keys.remove(key);
        }
        let orphans: Vec<Task> = self.running_tasks().into_iter().filter(|task| task.definition["type"] == PROJECT).collect();
        for task in orphans {
            self.terminate_task(&task, window, cx);
        }
    }

    fn context_is_true(&self, key: &str) -> bool {
        self.context_keys.get(key) == Some(&Value::Bool(true))
    }

    pub(super) fn can_build_project(&self) -> bool {
        self.xcode_active() || !self.project_run.build_tasks.is_empty() || self.project_run.found.build
    }

    pub(super) fn is_building_project(&self) -> bool {
        self.context_is_true(XCODE_BUILDING) || self.context_is_true(PROJECT_BUILDING) || self.running_build_tasks().next().is_some()
    }

    /// The default build at work: its dependencies run before the task itself does, and a watcher that waits is no build.
    fn running_build_tasks(&self) -> impl Iterator<Item = &Task> {
        self.tasks.active.iter().filter(|active| (active.busy || !active.task.is_background) && self.project_run.build_tasks.contains(&active.task.id)).map(|active| &active.task)
    }

    /// Whether Run (`no_debug`) or Debug has a session or prepares one.
    pub(super) fn is_project_running(&self, no_debug: bool) -> bool {
        self.project_run.starting.as_ref().is_some_and(|start| start.no_debug == no_debug) || self.target_sessions(self.project_target(&[])).any(|session| session.no_debug() == no_debug)
    }

    pub(super) fn is_starting_project(&self) -> bool {
        self.project_run.starting.is_some() || self.debug.initializing
    }

    pub(super) fn can_stop_project(&self) -> bool {
        self.is_starting_project() || !self.debug.sessions.is_empty() || self.is_building_project()
    }

    fn build_project(&mut self, window: &mut Window, cx: &mut Context<Self>) -> Outcome {
        if self.xcode_title_enabled() || (self.context_is_true(XCODE_ACTIVE) && self.project_run.build_tasks.is_empty()) {
            return self.execute_command("rscode.xcode.build", Vec::new(), window, cx);
        }
        self.terminate_build(window, cx);
        if !self.project_run.build_tasks.is_empty() || !self.project_run.found.build {
            return self.execute_command("workbench.action.tasks.build", Vec::new(), window, cx);
        }
        // The extension is off in Restricted Mode, so the question comes first.
        self.with_task_trust(window, cx, |workbench, window, cx| workbench.execute_command("rscode.projects.build", Vec::new(), window, cx))
    }

    fn terminate_build(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let builds: Vec<Task> = self.running_build_tasks().cloned().collect();
        for task in builds {
            self.terminate_task(&task, window, cx);
        }
    }

    fn project_target(&self, args: &[Value]) -> Target {
        let selected_xcode = self.selected_dynamic().is_some_and(|(_, _, debug_type)| debug_type == XCODE);
        if args.first().is_some_and(|arg| arg["type"] == XCODE) || self.xcode_title_enabled() || selected_xcode {
            Target::Xcode
        } else if self.selected_launch().1.is_none() && self.project_run.found.run {
            Target::Project
        } else {
            Target::Configured
        }
    }

    fn start_project(&mut self, no_debug: bool, args: Vec<Value>, window: &mut Window, cx: &mut Context<Self>) -> Outcome {
        if self.project_run.starting.is_some() {
            self.cancel_project_start(window, cx);
            self.project_run.next = Some((no_debug, args));
            return Outcome::done();
        }
        // F5 or an extension prepares a session.
        if self.debug.initializing {
            return Outcome::done();
        }
        self.debug.start_cancelled = false;
        let target = self.project_target(&args);
        let replaced: Vec<String> = self.target_sessions(target).map(|session| session.id.clone()).collect();
        let focused = self.debug.focused_session().map(|session| session.id.clone()).and_then(|id| self.root_session(&id));
        // One session of a launch configuration restarts as upstream's does. Xcode's and a project's keep what they
        // built, so only a new one builds again.
        let restart = target == Target::Configured
            && replaced.len() == 1
            && focused.as_ref() == replaced.first()
            && self.debug.session(&replaced[0]).is_some_and(|session| session.no_debug() == no_debug);
        let ended: Vec<_> = if restart { Vec::new() } else { replaced.iter().cloned().map(|id| (id.clone(), self.stop_session_and_wait(id, window, cx))).collect() };
        self.project_run.starting = Some(Start { no_debug, cancelled: false, replaced });
        cx.notify();
        let (reply, receiver) = oneshot::channel();
        cx.spawn_in(window, async move |this, cx| {
            for (id, end) in ended {
                let limit = cx.background_executor().timer(END_LIMIT);
                if let Either::Right((_, end)) = select(end, limit).await {
                    // It ignored `terminate`: a second stop disconnects it.
                    let _ = on_workbench(&this, cx, |workbench, window, cx| drop(workbench.stop_session(Some(id), false, false, window, cx)));
                    let _ = end.await;
                }
            }
            let mut before = Vec::new();
            let started = on_workbench(&this, cx, |workbench, window, cx| {
                before = workbench.root_sessions();
                let go = workbench.project_run.starting.as_ref().is_some_and(|start| !start.cancelled);
                go.then(|| match restart {
                    true => workbench.execute_command("workbench.action.debug.restart", vec![json!({ "noDebug": no_debug })], window, cx),
                    false => workbench.launch_project(target, no_debug, window, cx),
                })
            });
            let result = match started {
                Ok(Some(Outcome::Pending(started))) => started.await.unwrap_or(Ok(Value::Null)),
                Ok(Some(Outcome::Ready(result))) => result,
                _ => Ok(Value::Null),
            };
            let _ = on_workbench(&this, cx, |workbench, window, cx| {
                if workbench.project_run.starting.take().is_some_and(|start| start.cancelled) {
                    // It got through after the cancel.
                    for id in workbench.root_sessions().into_iter().filter(|id| !before.contains(id)) {
                        drop(workbench.stop_session(Some(id), false, false, window, cx));
                    }
                }
                cx.notify();
                if let Some((no_debug, args)) = workbench.project_run.next.take() {
                    drop(workbench.start_project(no_debug, args, window, cx));
                }
            });
            let _ = reply.send(result);
        })
        .detach();
        Outcome::Pending(receiver)
    }

    /// The root sessions that Run and Debug of `target` started, or F5 with the same configuration: the ones a new start
    /// takes the place of.
    fn target_sessions(&self, target: Target) -> impl Iterator<Item = &Session> {
        // `None` takes every name: nothing is selected, so upstream guessed.
        let names = match target {
            Target::Configured => match self.selected_launch() {
                (folder, Some(name)) => {
                    let compound = folder.and_then(|folder| self.folder_launch(&folder).compound(&name).cloned());
                    Some(match compound.as_ref().and_then(|compound| compound["configurations"].as_array()) {
                        Some(members) => members.iter().filter_map(|member| member.as_str().or(member["name"].as_str()).map(str::to_owned)).collect(),
                        None => vec![name],
                    })
                }
                (_, None) => None,
            },
            Target::Xcode | Target::Project => Some(Vec::new()),
        };
        self.debug.sessions.iter().filter(move |session| {
            session.parent.is_none()
                && match (target, &names) {
                    (Target::Configured, Some(names)) => names.iter().any(|name| session.configuration["name"] == name.as_str()),
                    (Target::Configured, None) => true,
                    _ => [XCODE, PROJECT].iter().any(|kind| session.unresolved_configuration["type"] == *kind) || session.session_type() == XCODE_DEVICE,
                }
        })
    }

    fn root_sessions(&self) -> Vec<String> {
        self.debug.sessions.iter().filter(|session| session.parent.is_none()).map(|session| session.id.clone()).collect()
    }

    fn launch_project(&mut self, target: Target, no_debug: bool, window: &mut Window, cx: &mut Context<Self>) -> Outcome {
        let (debug_type, name) = match target {
            Target::Xcode => (XCODE, "Xcode: Run and Debug"),
            Target::Project => (PROJECT, "Run Project"),
            Target::Configured => return self.execute_command(if no_debug { "workbench.action.debug.run" } else { "workbench.action.debug.start" }, Vec::new(), window, cx),
        };
        let folder = self.workspace_folders().into_iter().next();
        let config = json!({ "type": debug_type, "request": "launch", "name": name });
        Outcome::Pending(self.start_debugging(folder, config, json!({ "noDebug": no_debug, "startedByUser": true }), DebugTasks::PreLaunch, window, cx))
    }

    fn root_session(&self, id: &str) -> Option<String> {
        let mut session = self.debug.session(id)?;
        while let Some(parent) = session.parent.as_deref().and_then(|parent| self.debug.session(parent)) {
            session = parent;
        }
        Some(session.id.clone())
    }

    /// Gives up a start that still builds or resolves; its reply then settles.
    fn cancel_project_start(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.project_run.next = None;
        self.debug.start_cancelled = true;
        let mut sessions = Vec::new();
        if let Some(start) = &mut self.project_run.starting {
            start.cancelled = true;
            sessions.clone_from(&start.replaced);
        }
        self.cancel_debug_tasks();
        // A Run that still builds is a session already.
        sessions.extend(self.target_sessions(Target::Xcode).map(|session| session.id.clone()).filter(|id| !sessions.contains(id)).collect::<Vec<_>>());
        for id in sessions {
            drop(self.stop_session(Some(id), false, false, window, cx));
        }
        if self.context_is_true(XCODE_ACTIVE) {
            drop(self.execute_command("rscode.xcode.cancel", Vec::new(), window, cx));
        }
        if self.project_run.found != Found::default() {
            drop(self.execute_command("rscode.projects.stop", Vec::new(), window, cx));
        }
    }

    fn stop_project(&mut self, window: &mut Window, cx: &mut Context<Self>) -> Outcome {
        if !self.can_stop_project() {
            return Outcome::done();
        }
        self.terminate_build(window, cx);
        if self.is_starting_project() || self.is_building_project() {
            self.cancel_project_start(window, cx);
        }
        if self.debug.sessions.is_empty() {
            return Outcome::done();
        }
        self.execute_command("workbench.action.debug.stop", Vec::new(), window, cx)
    }
}
