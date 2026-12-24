//! What the window does for an agent: it builds and tests the worktree of a task, takes pictures of the simulator and
//! reads the debugger. Asked without a plan it says what it would do. `agent_runtime/host.rs` asks the user and comes
//! back with that plan.
use super::agent_runtime::{HostCall, HostReply, HostTool, Plan, Question, Step, StepKind};
use super::card::one_line;
use super::handover::clean;
use super::*;
use futures::{
    channel::oneshot,
    future::{AbortRegistration, Either, select},
};
use gpui::{AsyncApp, WeakEntity};
use serde_json::{Value, json};
use std::{collections::HashMap, sync::mpsc::Sender, time::Duration};

mod build;
mod debugger;
mod helper;
mod picture;
#[cfg(test)]
mod tests;

/// The hidden command of the Xcode extension.
const XCODE: &str = "_isle.xcode.buildFor";
const STATE_LIMIT: Duration = Duration::from_secs(10);
const GONE: &str = "This chat no longer works on the request.";

/// What is known without a wait, to tell which actions a chat offers. Each action looks again when it runs.
#[derive(Default)]
pub(super) struct Known {
    xcode: Option<Xcode>,
    /// The folders of the project, and those of them whose tasks.json has a test task. None after the tasks changed.
    test_roots: Option<(Vec<PathBuf>, Vec<PathBuf>)>,
    /// The commands the user gave the tasks, by the chat's key.
    commands: HashMap<String, build::Commands>,
    /// The stop whose call stack a chat read last, by the chat's key: its frame numbers belong to that stop.
    stacks: HashMap<String, u64>,
    /// "Explain This Stop" reads the debugger now.
    explaining: bool,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
struct Xcode {
    container: Option<PathBuf>,
    simulator: Option<Simulator>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct Simulator {
    udid: String,
    name: String,
    booted: bool,
}

impl Xcode {
    fn parse(value: &Value) -> Self {
        let simulator = &value["simulator"];
        Self {
            container: value["container"].as_str().map(PathBuf::from),
            simulator: simulator["udid"].as_str().filter(|udid| agent_runtime::valid_id(udid)).map(|udid| Simulator {
                udid: udid.to_owned(),
                name: one_line(simulator["name"].as_str().unwrap_or("Simulator"), 80),
                booted: simulator["booted"] == true,
            }),
        }
    }
}

/// An action of the window asks for itself, in any chat.
pub(super) fn asks(step: &Step) -> bool {
    step.kind == StepKind::Host
}

/// The turn an action works for.
#[derive(Clone)]
struct Caller {
    key: String,
    worker: Arc<AtomicBool>,
}

impl Caller {
    /// The chat, while this turn still runs in it and its folders are trusted.
    fn session<'a>(&self, wb: &'a mut Workbench) -> Option<&'a mut Session> {
        let runs = |s: &Session| s.job.as_ref().is_some_and(|job| Arc::ptr_eq(&job.cancel, &self.worker)) && !s.stopped();
        let runs = wb.agent_chat.find(&self.key).is_some_and(|s| runs(s) && wb.agent_can_run(s));
        wb.agent_chat.find_mut(&self.key).filter(|_| runs)
    }

    /// The agent this turn answers with, as questions name it.
    fn agent(&self, wb: &mut Workbench) -> Option<&'static str> {
        let session = self.session(wb)?;
        let provider = session.turns.last().map_or(session.provider, |turn| turn.provider(session.provider));
        Some(provider_name(provider))
    }

    /// Work that ends with the turn: Stop, a closed chat and lost trust all abort it.
    fn begin(&self, wb: &mut Workbench, label: String) -> Option<(AbortHandle, AbortRegistration)> {
        let job = self.session(wb)?.job.as_mut()?;
        let (abort, registration) = AbortHandle::new_pair();
        job.check_abort = Some(abort.clone());
        job.label = label;
        Some((abort, registration))
    }
}

/// Text that stands in a question as it is: nothing in it is invisible or changes how the rest reads.
fn plain(text: &str) -> bool {
    !text.trim().is_empty() && !text.contains(['\n', '\t']) && !text.contains(agent_runtime::hidden)
}

/// A text as it may leave the editor: without secrets of a known form and without the name of the home folder.
fn outgoing(text: &str) -> String {
    let text = clean(text);
    match crate::home_dir().filter(|home| home.is_absolute()) {
        Some(home) => text.replace(&format!("{}/", home.display()), "~/"),
        None => text,
    }
}

/// The start of a text an agent gets, with a note where it was cut.
fn bounded(mut text: String, limit: usize) -> String {
    if text.len() > limit {
        text.truncate(text.floor_char_boundary(limit));
        text.push_str("\n[truncated]");
    }
    text
}

impl Workbench {
    /// The actions that can work in this chat now.
    pub(super) fn agent_host_tools(&self, session: &Session) -> Vec<HostTool> {
        // A provider's own chat keeps only what the user wrote.
        if session.shared.is_some() || !self.workspace_trust.is_trusted() {
            return Vec::new();
        }
        let mut tools = Vec::new();
        if let Some(root) = session.root.as_ref().filter(|_| cfg!(unix)) {
            let known = &self.agent_chat.host;
            let given = known.commands.get(&session.key);
            let xcode = self.xcode_project_in(root);
            if given.is_some_and(|given| given.build.is_some()) || xcode || self.can_build_project() {
                tools.push(HostTool::Build);
            }
            if given.is_some_and(|given| given.test.is_some()) || xcode || known.test_roots.as_ref().is_some_and(|(_, roots)| roots.contains(root)) {
                tools.push(HostTool::Test);
            }
        }
        if session.provider != Provider::Local && self.simulator_runs() {
            tools.push(HostTool::Screenshot);
        }
        if self.agent_stop().is_some() {
            tools.extend([HostTool::Stack, HostTool::Variables]);
        }
        tools
    }

    /// The names of the agents that may help the one that answers `question` here.
    pub(super) fn agent_helpers(&self, session: &Session, asks: Provider, question: &str) -> Vec<&'static str> {
        if !self.workspace_trust.is_trusted() {
            return Vec::new();
        }
        helper::helpers(self, session, asks, question).into_iter().map(mention::name).collect()
    }

    pub(in crate::workbench) fn forget_agent_tasks(&mut self) {
        self.agent_chat.host.test_roots = None;
    }

    /// Asks again what `agent_host_tools` cannot find out by itself.
    pub(super) fn refresh_agent_host(&mut self, cx: &mut Context<Self>) {
        let folders = self.workspace_folders();
        if self.agent_chat.host.test_roots.as_ref().is_none_or(|(known, _)| *known != folders) {
            self.agent_chat.host.test_roots = Some((folders, self.agent_test_roots()));
        }
        if !cfg!(target_os = "macos") || !self.workspace_trust.is_trusted() || !self.has_xcode_project() {
            self.agent_chat.host.xcode = None;
            return;
        }
        let state = self.ask_xcode_extension(json!({ "type": "state" }), STATE_LIMIT, cx);
        cx.spawn(async move |wb, cx| {
            let state = state.await.ok().map(|state| Xcode::parse(&state));
            let _ = wb.update(cx, |wb, _| wb.agent_chat.host.xcode = state);
        })
        .detach();
    }

    /// In every design, unlike `xcode_active`, which is about the parts of the window that look like Xcode.
    fn has_xcode_project(&self) -> bool {
        self.context_keys.get("rscode.xcode.active") == Some(&Value::Bool(true))
    }

    /// Before the first answer of the extension any folder can be the project's.
    fn xcode_project_in(&self, root: &Path) -> bool {
        self.has_xcode_project() && self.agent_chat.host.xcode.as_ref().is_none_or(|xcode| xcode.container.as_ref().is_some_and(|file| file.starts_with(root)))
    }

    /// An app that Run or Debug started since the last look has booted the chosen simulator.
    fn simulator_runs(&self) -> bool {
        let chosen = self.agent_chat.host.xcode.as_ref().and_then(|xcode| xcode.simulator.as_ref());
        let started = || self.debug.sessions.iter().any(|session| session.initialized && !session.exited && session.unresolved_configuration["type"] == "rscode-xcode");
        self.has_xcode_project() && chosen.is_some_and(|simulator| simulator.booted || started())
    }

    fn ask_xcode_extension(&mut self, request: Value, limit: Duration, cx: &mut Context<Self>) -> impl Future<Output = Result<Value, String>> + use<> {
        self.ask_extension(XCODE, request, limit, cx)
    }

    /// Asks an extension of the port, which starts for the question.
    fn ask_extension(&mut self, command: &'static str, request: Value, limit: Duration, cx: &mut Context<Self>) -> impl Future<Output = Result<Value, String>> + use<> {
        const LATE: &str = "The extension did not answer in time.";
        let event = format!("onCommand:{command}");
        let activation = self.host.activation_events.contains(&event).then(|| self.host.activate_by_event(&event));
        let mut limit = cx.background_executor().timer(limit);
        let (wb, app) = (cx.weak_entity(), cx.to_async());
        async move {
            if let Some(activation) = activation
                && let Either::Right(_) = select(activation, &mut limit).await
            {
                return Err(LATE.into());
            }
            let call = |wb: &Self, _: &gpui::App| wb.host.call("ExtHostCommands", "$executeContributedCommand", vec![json!(command), request]);
            let reply = wb.read_with(&app, call).map_err(|_| GONE)?;
            match select(reply, limit).await {
                Either::Left((Ok(Ok(value)), _)) => match value["error"].as_str() {
                    Some(error) => Err(one_line(error, 1000)),
                    None => Ok(value),
                },
                Either::Left((Ok(Err(error)), _)) => Err(one_line(error["message"].as_str().unwrap_or("The extension failed."), 1000)),
                Either::Left(_) => Err("The extension stopped.".into()),
                Either::Right(_) => Err(LATE.into()),
            }
        }
    }

    /// `agent_message` checked that `worker` still runs in this chat. A dropped reply ends the turn.
    pub(super) fn agent_host_request(&mut self, key: &str, worker: &Arc<AtomicBool>, call: HostCall, reply: Sender<HostReply>, cx: &mut Context<Self>) {
        let caller = Caller { key: key.to_owned(), worker: worker.clone() };
        // The worker leaves on its own after a stop and then ignores this answer.
        cx.spawn(async move |wb, cx| {
            let result = match (call.tool, call.plan.clone()) {
                (HostTool::Build | HostTool::Test, None) => build::plan(&wb, cx, &caller, &call).await,
                (HostTool::Build | HostTool::Test, Some(plan)) => build::run(&wb, cx, &caller, &call, plan).await,
                (HostTool::Screenshot, None) => picture::plan(&wb, cx, &caller).await,
                (HostTool::Screenshot, Some(Plan::Simulator(udid))) => picture::run(&wb, cx, &caller, &udid).await,
                (HostTool::Stack | HostTool::Variables, None) => debugger::plan(&wb, cx, &caller),
                (HostTool::Stack, Some(Plan::Debugger)) => debugger::stack(&wb, cx, &caller).await,
                (HostTool::Variables, Some(Plan::Debugger)) => debugger::variables(&wb, cx, &caller, &call).await,
                (HostTool::Ask, None) => helper::plan(&wb, cx, &caller, &call).await,
                (HostTool::Ask, Some(Plan::Agent(agent))) => helper::run(&wb, cx, &caller, &call, agent, true).await,
                _ => Err("Unknown action.".into()),
            };
            let _ = reply.send(result.unwrap_or_else(|error| HostReply::failed(outgoing(&error))));
        })
        .detach();
        cx.notify();
    }
}
