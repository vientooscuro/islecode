//! What agents outside of IsleCode may do in a project (`crate::mcp` brings their requests). The user allows it in the
//! window of the project, once and for that project only: reading, with the debugger and the databases as a second
//! switch, and apart from it opening files and running tests. The grants are kept with the workspace, outside of the
//! project, and only the question and the picker here write them.
//!
//! Every call is checked twice: before it reads anything, and again before its answer leaves.

use std::collections::VecDeque;
use std::path::Path;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use futures::channel::oneshot;
use futures::future::{Either, select};
use gpui::{App, Context, Entity, EntityId, Task, Window, WindowHandle};
use serde_json::{Value, json};

use super::Workbench;
use crate::commands::Outcome;
use crate::mcp::tools::{Access, Grant, Tool};
use crate::mcp::{CLOSED, ENABLED, Place, Reply, Request, Root};
use crate::quick_input::{Entry, Item, Kind, QuickInput};

mod actions;
mod read;
pub(super) use read::{labelled, masked};
#[cfg(test)]
mod tests;

pub(crate) const COMMANDS: &[(&str, &str)] = &[(SHOW, "Outside Access...")];
const SHOW: &str = "islecode.agents.outside";
const READ: &str = "islecode.agents.mcpRead";
const ACTIONS: &str = "islecode.agents.mcpActions";
/// What the debugger can give away. The question and the picker both say it, else `debugger_state` may not.
const DEBUGGER: &str = "names of variables, and exception messages, which can hold values of your program";
/// The values of `READ`. Anything else is no grant.
const PROJECT: &str = "project";
const PROJECT_AND_DATA: &str = "project+data";
const YES: &str = "1";
/// Shorter than the time an agent gives a tool, which is a minute in Codex.
const DECIDE: Duration = Duration::from_secs(50);
const KEPT_CALLS: usize = 30;

const WAITS: &str = "The user has not answered yet. The question stays open in the window of IsleCode. Tell the user, and try again after they answered.";
const DECLINED: &str = "The user did not allow it. Do not ask again. They can allow it themselves with the command Agents: Outside Access... in IsleCode.";
const OFF: &str = "Agents outside of IsleCode are switched off there, in the setting rscode.agents.mcpServer.enabled.";
const UNTRUSTED: &str = "The user has not trusted this project in IsleCode.";

/// Who calls, from where, and whether the project is the one its window shows.
#[derive(Clone)]
struct Caller {
    client: String,
    root: Root,
    front: bool,
}

struct Call {
    tool: &'static str,
    client: String,
    at: i64,
    failed: bool,
}

#[derive(Default)]
pub(super) struct OutsideAccess {
    /// The question is on the screen.
    asking: bool,
    waiting: Vec<oneshot::Sender<bool>>,
    /// The user said no since the window opened, so nothing asks again.
    declined: bool,
    /// A question about running tests is on the screen.
    asking_tests: bool,
    /// The newest first, in memory only.
    calls: VecDeque<Call>,
}

pub(super) type Answer = Result<String, String>;

fn now() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |elapsed| elapsed.as_millis() as i64)
}

/// A name the client gave itself, fit for one line of a question.
fn client_name(name: &str) -> String {
    let mut name: String = name.chars().filter(|c| !c.is_control() && !super::agent_runtime::hidden(*c)).take(41).collect();
    if name.chars().count() > 40 {
        name.pop();
        name.push('…');
    }
    match name.trim() {
        "" => "An agent".into(),
        name => format!("\"{}\"", name.replace('"', "'")),
    }
}

/// The projects of every window, those of the front window first and in it the one that shows.
fn projects(cx: &mut App) -> Vec<(WindowHandle<Workbench>, Entity<Workbench>, bool)> {
    let mut windows = cx.window_stack().unwrap_or_default();
    windows.extend(cx.windows().into_iter().filter(|window| !windows.contains(window)).collect::<Vec<_>>());
    let mut projects = Vec::new();
    for window in windows.into_iter().filter_map(|window| window.downcast::<Workbench>()) {
        let Ok(shown) = window.update(cx, |_, _, cx| cx.entity()) else { continue };
        let parked: Vec<_> = shown.read(cx).inactive_projects().cloned().collect();
        projects.push((window, shown, true));
        projects.extend(parked.into_iter().map(|project| (window, project, false)));
    }
    projects
}

pub(crate) fn places(cx: &mut App) -> Vec<Place> {
    let place = |project: &Entity<Workbench>, cx: &App| {
        let workbench = project.read(cx);
        let folders = workbench.workspace_folders().into_iter().map(|folder| (folder.clone(), workbench.agent_root_trusted(&folder)));
        Place { id: project.entity_id(), folders: folders.collect() }
    };
    projects(cx).iter().map(|(_, project, _)| place(project, cx)).collect()
}

/// Lets the project answer, None when its window closed meanwhile.
pub(crate) fn request(id: EntityId, root: Root, client: String, request: Request, cx: &mut App) -> Option<Task<Reply>> {
    let (window, project, front) = projects(cx).into_iter().find(|(_, project, _)| project.entity_id() == id)?;
    let caller = Caller { client: client_name(&client), root, front };
    gpui::AnyWindowHandle::from(window).update(cx, |_, window, cx| project.update(cx, |workbench, cx| workbench.outside_request(caller, request, window, cx))).ok()
}

impl Workbench {
    pub(super) fn register_outside_access(&mut self) {
        // Arguments are ignored: a keybinding or an extension can open the picker and nothing more.
        self.commands.register(SHOW, |workbench, _, window, cx| {
            workbench.show_outside_access(window, cx);
            Outcome::done()
        });
    }

    /// Starts or stops the one server of the app after the setting, which a project cannot change.
    pub(crate) fn follow_mcp_setting(&self, cx: &mut Context<Self>) {
        // The user data of a test belongs to another test of the process.
        if !cfg!(test)
            && let Some(user_data) = super::command_line::USER_DATA.get()
        {
            crate::mcp::set_enabled(self.setting(ENABLED) == json!(true), user_data, cx);
        }
    }

    fn outside_access(&self) -> Access {
        let (read, inspect, act) = {
            let storage = self.workspace_storage.lock().unwrap();
            let read = storage.get(READ);
            (matches!(read, Some(PROJECT | PROJECT_AND_DATA)), read == Some(PROJECT_AND_DATA), storage.get(ACTIONS) == Some(YES))
        };
        Access { read, inspect, act, data: inspect && !self.outside_sources().is_empty() }
    }

    fn set_outside_grant(&mut self, key: &str, value: Option<&str>) {
        let mut storage = self.workspace_storage.lock().unwrap();
        match value {
            Some(value) => storage.set(key, value.into()),
            None => storage.delete(key),
        }
    }

    /// Why nobody outside may use the project now, whatever the grants say.
    fn outside_closed(&self, root: &Path) -> Option<&'static str> {
        if self.setting(ENABLED) != json!(true) {
            Some(OFF)
        } else if !self.agent_root_trusted(root) {
            Some(UNTRUSTED)
        } else {
            None
        }
    }

    fn outside_permits(&self, tool: Tool, caller: &Caller) -> Result<(), String> {
        if let Some(reason) = self.outside_closed(&caller.root.path) {
            return Err(reason.into());
        }
        let access = self.outside_access();
        if access.allows(tool) {
            return Ok(());
        }
        Err(match tool {
            _ if !tool.works_here() => "This tool does not work on Windows yet.".into(),
            Tool::QueryDatabase if access.inspect => "No database of this project is open to agents. The user opens one in a chat of IsleCode with Always in This Project, never one marked as production.".into(),
            _ if tool.grant() == Grant::Read => DECLINED.into(),
            _ => format!("The user has not allowed {}. They can with the command Agents: Outside Access... in IsleCode.", tool.name()),
        })
    }

    fn outside_request(&mut self, caller: Caller, request: Request, window: &mut Window, cx: &mut Context<Self>) -> Task<Reply> {
        if let Some(reason) = self.outside_closed(&caller.root.path) {
            return Task::ready(Reply::failed(reason));
        }
        let access = self.outside_access();
        let Request::Call { tool, arguments } = request else {
            return Task::ready(Reply { text: String::new(), failed: false, access: Some(access) });
        };
        let Some(tool) = Tool::named(&tool) else {
            return Task::ready(Reply { access: Some(access), ..Reply::failed("IsleCode has no such tool.") });
        };
        // An agent that knows the tools of an earlier start may call one of them first.
        let asks = !access.read && tool.grant() != Grant::Act;
        let decision = asks.then(|| self.ask_outside_access(&caller, window, cx));
        cx.spawn_in(window, async move |workbench, cx| {
            let call = async {
                if let Some(decision) = decision {
                    let limit = cx.background_executor().timer(DECIDE);
                    match select(decision, limit).await {
                        Either::Left((Ok(true), _)) => {}
                        Either::Left((Ok(false), _)) => return Err(DECLINED.to_owned()),
                        // A closed window takes its question along: nobody said no.
                        Either::Left((Err(_), _)) => return Err(CLOSED.to_owned()),
                        Either::Right(_) if workbench.update_in(cx, |_, _, _| ()).is_err() => return Err(CLOSED.to_owned()),
                        Either::Right(_) => return Err(WAITS.to_owned()),
                    }
                }
                let gone = |_| CLOSED.to_owned();
                let work = workbench.update_in(cx, |workbench, window, cx| {
                    workbench.outside_permits(tool, &caller)?;
                    Ok::<_, String>(workbench.run_outside_tool(tool, &caller, &arguments, window, cx))
                });
                let text = work.map_err(gone)??.await?;
                // The user can take the access back while a call runs.
                workbench.read_with(cx, |workbench, _| workbench.outside_permits(tool, &caller)).map_err(gone)??;
                Ok(text)
            };
            let answer = call.await;
            let failed = answer.is_err();
            let access = workbench.update(cx, |workbench, _| {
                workbench.outside.calls.truncate(KEPT_CALLS - 1);
                workbench.outside.calls.push_front(Call { tool: tool.name(), client: caller.client, at: now(), failed });
                workbench.outside_access()
            });
            Reply { text: answer.unwrap_or_else(|reason| reason), failed, access: access.ok() }
        })
    }

    fn run_outside_tool(&mut self, tool: Tool, caller: &Caller, arguments: &Value, window: &mut Window, cx: &mut Context<Self>) -> Task<Answer> {
        let result = match tool {
            Tool::RequestAccess => Ok(Task::ready(Ok(format!("The user allows it. The tools are: {}.", self.outside_access().names())))),
            Tool::EditorState => Ok(self.outside_editor_state(caller, cx)),
            Tool::ReadOpenFile => self.outside_open_file_text(caller, arguments, cx),
            Tool::Problems => self.outside_problems(caller, arguments, cx),
            Tool::TestResults => Ok(self.outside_test_results(cx)),
            Tool::Symbols => self.outside_symbols(caller, arguments, cx),
            Tool::DebuggerState => Ok(self.outside_debugger_state(cx)),
            Tool::QueryDatabase => self.outside_query(arguments, cx),
            Tool::OpenFile | Tool::RunTests if !caller.front => Err("The project is in a background tab of IsleCode. Ask the user to switch to it.".into()),
            Tool::OpenFile => self.outside_show_file(caller, arguments, window, cx),
            Tool::RunTests => self.outside_run_tests(caller, arguments, window, cx),
        };
        result.unwrap_or_else(|reason: String| Task::ready(Err(reason)))
    }

    /// The question of the first call. Later calls wait for the same one, and a no is not asked about again.
    fn ask_outside_access(&mut self, caller: &Caller, window: &mut Window, cx: &mut Context<Self>) -> oneshot::Receiver<bool> {
        let (sender, decision) = oneshot::channel();
        if self.outside.declined {
            let _ = sender.send(false);
            return decision;
        }
        self.outside.waiting.retain(|waiting| !waiting.is_canceled());
        self.outside.waiting.push(sender);
        if std::mem::replace(&mut self.outside.asking, true) {
            return decision;
        }
        let detail = format!(
            "{} asks to use {} as it is in IsleCode.\n\nEvery agent you start in this project, such as Claude Code, Codex or Cursor, could then read the open files with their unsaved text, the selection, the problems, the test results and the symbols. It goes to the provider of the agent. Private files stay out, and secrets of a known form are masked.\n\nAgents cannot change anything with this. Agents: Outside Access... takes it back.",
            caller.client,
            caller.root.path.display(),
        );
        let switch = format!("Also the debugger ({DEBUGGER}) and the databases I opened to agents");
        let answer = crate::dialog::ask_unprompted(window, "Let Agents in a Terminal Use This Project?", &detail, &["Allow", "Not Now"], Some((&switch, false)), cx);
        let root = caller.root.path.clone();
        cx.spawn(async move |workbench, cx| {
            let answer = answer.await;
            let _ = workbench.update(cx, |workbench, _| {
                let allowed = matches!(answer, Ok((0, _))) && workbench.outside_closed(&root).is_none();
                if allowed {
                    let inspect = matches!(answer, Ok((_, true)));
                    workbench.set_outside_grant(READ, Some(if inspect { PROJECT_AND_DATA } else { PROJECT }));
                }
                workbench.outside.asking = false;
                workbench.outside.declined = !allowed;
                for waiting in workbench.outside.waiting.drain(..) {
                    let _ = waiting.send(allowed);
                }
            });
        })
        .detach();
        decision
    }

    /// Agents: Outside Access...: what is allowed, each a switch, and the last calls.
    fn show_outside_access(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.workspace_folders().is_empty() {
            self.notify_error("Open a folder to decide what agents outside of IsleCode may do in it.");
            cx.notify();
            return;
        }
        let access = self.outside_access();
        let on = self.setting(ENABLED) == json!(true);
        let mut input = QuickInput::new(0, Kind::QuickPick);
        input.title = Some("Outside Access".into());
        input.placeholder = Some(if on { "What agents in a terminal may do in this project" } else { "The MCP server is off, so no agent reaches IsleCode" }.into());
        input.match_on_description = true;
        let row = |handle: Switch, label: &str, on: bool, detail: &str| {
            Entry::Item(Item {
                handle: handle as i64,
                label: label.into(),
                description: Some(if on { "On" } else { "Off" }.into()),
                detail: Some(detail.into()),
                icon: Some(if on { "pass-filled" } else { "circle-large-outline" }.into()),
                ..Default::default()
            })
        };
        let mut entries = vec![
            Entry::Separator(Some("This Project".into())),
            row(Switch::Read, "Read the Project", access.read, "Open files with their unsaved text, the selection, problems, test results and symbols"),
            row(Switch::Inspect, "Debugger and Databases", access.inspect, &format!("The stack, {DEBUGGER}. Queries that only read, of the databases you opened to agents")),
            row(Switch::Act, "Open Files and Run Tests", access.act, "Shows a file at a line, and asks you before each test run"),
            Entry::Separator(Some("All Projects".into())),
            row(Switch::Server, "MCP Server", on, "The setting rscode.agents.mcpServer.enabled. Each project is asked about once"),
        ];
        if !self.outside.calls.is_empty() {
            entries.push(Entry::Separator(Some("Last Calls".into())));
            let now = now();
            entries.extend(self.outside.calls.iter().map(|call| {
                Entry::Item(Item {
                    handle: -1,
                    label: call.tool.into(),
                    description: Some(format!("{} · {}{}", call.client, crate::timeline::from_now_ago(call.at, now), if call.failed { " · Refused or Failed" } else { "" })),
                    ..Default::default()
                })
            }));
        }
        input.set_items(entries);
        let picked = self.choose(input, window, cx);
        cx.spawn_in(window, async move |workbench, cx| {
            let Some(switch) = picked.await.ok().and_then(Result::ok).and_then(|handle| Switch::of(handle.as_i64()?)) else { return };
            let _ = workbench.update_in(cx, |workbench, window, cx| {
                workbench.turn_outside_access(switch, cx);
                workbench.show_outside_access(window, cx);
            });
        })
        .detach();
    }

    fn turn_outside_access(&mut self, switch: Switch, cx: &mut Context<Self>) {
        let access = self.outside_access();
        // The user decides here, so an earlier no is over. Taking the access back is a no of its own.
        self.outside.declined = switch == Switch::Read && access.read;
        match switch {
            Switch::Read => self.set_outside_grant(READ, (!access.read).then_some(PROJECT)),
            Switch::Inspect => self.set_outside_grant(READ, Some(if access.inspect { PROJECT } else { PROJECT_AND_DATA })),
            Switch::Act => self.set_outside_grant(ACTIONS, (!access.act).then_some(YES)),
            Switch::Server => {
                self.update_setting(ENABLED, json!(self.setting(ENABLED) != json!(true)));
                self.follow_mcp_setting(cx);
            }
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Switch {
    Read,
    Inspect,
    Act,
    Server,
}

impl Switch {
    fn of(handle: i64) -> Option<Switch> {
        [Switch::Read, Switch::Inspect, Switch::Act, Switch::Server].into_iter().find(|switch| *switch as i64 == handle)
    }
}
