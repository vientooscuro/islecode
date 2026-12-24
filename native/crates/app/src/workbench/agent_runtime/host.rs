//! Actions the window runs: it has the build, the simulator and the debugger, the worker has not. The window first says
//! what it would do, the worker gets the user's yes, and only then the window does exactly that.
use super::steps::{Action, wait_for};
use super::*;
use std::cell::{Cell, RefCell};

/// Builds and test runs of one turn.
const MAX_RUNS: usize = 8;
const MAX_PICTURES: usize = 4;
const MAX_QUESTIONS: usize = 4;
/// Over the window's own limits, so it ends only a question nobody answers.
pub(super) const LIMIT: Duration = Duration::from_secs(45 * 60);
const DENIED: &str = "Denied by the user. Do not retry. Answer without it.";

/// One action of the window. A chat offers those that can work in it at that moment.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(in crate::workbench) enum HostTool {
    Build,
    Test,
    Screenshot,
    Stack,
    Variables,
    /// Another agent helps.
    Ask,
}

impl HostTool {
    const ALL: [Self; 6] = [Self::Build, Self::Test, Self::Screenshot, Self::Stack, Self::Variables, Self::Ask];

    pub(super) fn name(self) -> &'static str {
        match self {
            Self::Build => "build",
            Self::Test => "test",
            Self::Screenshot => "screenshot",
            Self::Stack => "stack",
            Self::Variables => "variables",
            Self::Ask => "ask",
        }
    }

    pub(super) fn of(name: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|tool| tool.name() == name)
    }

    /// It runs code of the worktree, which can also write there.
    pub(in crate::workbench) fn runs(self) -> bool {
        matches!(self, Self::Build | Self::Test)
    }

    fn instructions(self) -> &'static str {
        match self {
            Self::Build => "build: builds the project in this worktree and gives its errors. Leave the other fields empty. Build after your edits, fix what failed and build again. When it keeps failing, answer with what is left.",
            Self::Test => "test: runs the project's tests in this worktree and gives the failures. Optional text names the tests to run, such as Target/Suite/test, with commas between them.",
            Self::Screenshot => "screenshot: gives a picture of the running app in the simulator. Leave the other fields empty.",
            Self::Stack => "stack: gives the call stack of the paused program and its exception. Leave the other fields empty.",
            Self::Variables => "variables: gives the variables of a frame. path is the frame's number from stack, text an optional variable to open, its parts joined by dots. No expression is evaluated.",
            Self::Ask => "ask: asks another coding agent for help and gives its answer. path is its name. text is the whole question with the facts it needs: it sees nothing of this conversation. Use it when the user asks for another agent or names one with @, or when you are stuck or need a second opinion on a hard decision.",
        }
    }
}

pub(super) fn instructions(tools: &Tools) -> String {
    let mut text = String::new();
    for tool in &tools.host {
        text.push_str(tool.instructions());
        text.push('\n');
    }
    if tools.host.contains(&HostTool::Ask) {
        text.push_str(&format!("The names for ask: {}. One request has {MAX_QUESTIONS} questions.\n", tools.helpers.join(", ")));
    }
    if tools.host.iter().any(|tool| tool.runs()) {
        text.push_str(&format!("One request has {MAX_RUNS} builds and test runs in all.\n"));
    }
    text
}

/// What the window does after a yes. The user saw the same in the question.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(in crate::workbench) enum Plan {
    /// One line for the shell, in the worktree.
    Command(String),
    /// A build the Xcode extension prepared, by its name there.
    Xcode(String),
    /// The simulator, by its UDID.
    Simulator(String),
    /// The program the debugger holds.
    Debugger,
    /// The agent that helps.
    Agent(Provider),
}

pub(in crate::workbench) struct HostCall {
    pub tool: HostTool,
    pub path: String,
    pub text: String,
    /// None asks what the window would do.
    pub plan: Option<Plan>,
}

/// What the user has to allow first.
pub(in crate::workbench) struct Question {
    pub title: String,
    /// Starts with the command, where there is one: the step shows that line again.
    pub detail: String,
    /// What a yes covers. The same is not asked twice in a turn.
    pub grant: String,
    pub plan: Plan,
}

#[derive(Default)]
pub(in crate::workbench) struct HostReply {
    /// What the provider reads.
    pub text: String,
    /// They go along with the next request.
    pub images: Vec<ImageAttachment>,
    pub failed: bool,
    /// A few words for the step, such as `3 errors`.
    pub note: String,
    pub ask: Option<Question>,
}

impl HostReply {
    pub(in crate::workbench) fn failed(text: impl Into<String>) -> Self {
        Self { text: text.into(), failed: true, ..Default::default() }
    }

    pub(in crate::workbench) fn ask(question: Question) -> Self {
        Self { ask: Some(question), ..Default::default() }
    }
}

/// What this turn did and was allowed. It ends with the turn.
#[derive(Default)]
pub(super) struct Used {
    granted: RefCell<Vec<String>>,
    runs: Cell<usize>,
    pictures: Cell<usize>,
    questions: Cell<usize>,
}

impl Used {
    fn refusal(&self, tool: HostTool) -> Option<String> {
        match tool {
            HostTool::Screenshot if self.pictures.get() >= MAX_PICTURES => Some(format!("This request has used its {MAX_PICTURES} pictures. Answer now.")),
            HostTool::Ask if self.questions.get() >= MAX_QUESTIONS => Some(format!("This request has asked {MAX_QUESTIONS} questions. Go on with what you know.")),
            tool if tool.runs() && self.runs.get() >= MAX_RUNS => Some(format!("This request has used its {MAX_RUNS} builds and test runs. Answer now and say what still fails.")),
            _ => None,
        }
    }

    fn count(&self, tool: HostTool) {
        let counter = match tool {
            HostTool::Screenshot => &self.pictures,
            HostTool::Ask => &self.questions,
            tool if tool.runs() => &self.runs,
            _ => return,
        };
        counter.set(counter.get() + 1);
    }
}

pub(super) fn execute(tool: HostTool, action: &Action, launch: &Launch<'_>, cancel: &AtomicBool, emit: &mut impl FnMut(Event)) -> Result<String, String> {
    let began = Instant::now();
    let result = run(tool, action, launch, cancel, emit);
    // The agent did not spend this time: a build or a question must not end its turn.
    launch.started.set(launch.started.get() + began.elapsed());
    result
}

fn run(tool: HostTool, action: &Action, launch: &Launch<'_>, cancel: &AtomicBool, emit: &mut impl FnMut(Event)) -> Result<String, String> {
    let title = match (tool, action.text.lines().next().unwrap_or_default()) {
        (HostTool::Build, _) => "Build".to_owned(),
        (HostTool::Test, "") => "Test".into(),
        (HostTool::Test, filter) => format!("Test {filter}"),
        (HostTool::Screenshot, _) => "Screenshot".into(),
        (HostTool::Stack, _) => "Call Stack".into(),
        (HostTool::Variables, "") => "Variables".into(),
        (HostTool::Variables, name) => format!("Variable {name}"),
        (HostTool::Ask, _) => format!("Ask {}", helper_name(&action.path)),
    };
    let step = Step::new(StepKind::Host, title.clone());
    if let Some(reason) = launch.host.refusal(tool) {
        emit(Event::Step(step.failed(reason.clone())));
        return Ok(reason);
    }
    emit(Event::Status(title.clone()));
    let first = ask_window(tool, action, None, cancel, emit)?;
    let mut command = String::new();
    let result = match first.ask {
        None => {
            // An agent the user named answers without a question.
            if tool == HostTool::Ask {
                launch.host.count(tool);
            }
            emit(Event::Step(step));
            first
        }
        Some(question) => {
            if tool.runs() {
                command = format!("$ {}\n\n", question.detail.lines().next().unwrap_or_default());
            }
            let free = tool.runs() && launch.request.autonomous || launch.host.granted.borrow().contains(&question.grant);
            if free {
                emit(Event::Step(step));
            } else {
                let (reply, rx) = mpsc::channel();
                emit(Event::Approval { step, title: question.title, detail: question.detail, read_only: false, reply });
                if !wait_for(&rx, Instant::now(), LIMIT, cancel)? {
                    return Ok(DENIED.into());
                }
                launch.host.granted.borrow_mut().push(question.grant);
            }
            emit(Event::Status(title));
            launch.host.count(tool);
            if tool.runs() {
                emit(Event::Writing);
            }
            ask_window(tool, action, Some(question.plan), cancel, emit)?
        }
    };
    let output = if tool.runs() || result.failed { command + &result.text } else { String::new() };
    emit(Event::StepDone(Finished { outcome: if result.failed { StepOutcome::Failed } else { StepOutcome::Done }, note: result.note, output }));
    if tool == HostTool::Ask && !result.failed {
        let answer = result.text.split_once('\n').map_or("", |(_, answer)| answer);
        emit(Event::Step(Step::new(StepKind::Peer, format!("Answer From {}", helper_name(&action.path))).detail(format!("**Question**\n\n{}\n\n**Answer**\n\n{answer}", action.text.trim()))));
    }
    if result.images.is_empty() {
        return Ok(result.text);
    }
    if launch.request.provider == Provider::Local {
        return Ok(format!("{}\nThis model takes no pictures here.", result.text));
    }
    launch.media.add(result.images)?;
    Ok(result.text)
}

/// The name of an agent as people read it, from the one the action uses.
fn helper_name(name: &str) -> String {
    match name.trim().trim_start_matches('@').to_ascii_lowercase().as_str() {
        "codex" => failure::name(Provider::Codex).into(),
        "claude" => failure::name(Provider::Claude).into(),
        "cursor" => failure::name(Provider::Cursor).into(),
        "local" => "the Local Model".into(),
        _ => "Another Agent".into(),
    }
}

fn ask_window(tool: HostTool, action: &Action, plan: Option<Plan>, cancel: &AtomicBool, emit: &mut impl FnMut(Event)) -> Result<HostReply, String> {
    let (reply, rx) = mpsc::channel();
    emit(Event::Host { call: HostCall { tool, path: action.path.clone(), text: action.text.clone(), plan }, reply });
    wait_for(&rx, Instant::now(), LIMIT, cancel)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn request(autonomous: bool) -> Request {
        Request {
            provider: Provider::Claude,
            cli: Default::default(),
            images: Vec::new(),
            autonomous,
            prompt: "Fix it".into(),
            resume: None,
            resume_origin: None,
            persist: false,
            session_key: format!("{:032x}", getrandom::u64().unwrap()),
            model: None,
            effort: None,
            shared_root: None,
            worktree: None,
            replay: None,
            sources: Vec::new(),
            project: None,
            tools: Tools { host: HostTool::ALL.to_vec(), ..Default::default() },
        }
    }

    /// Runs the actions of one turn. The window has one plan for all and the user one answer. Gives the replies to the
    /// provider and what happened: `?` for a question, `w` for Writing, `!` for work that ran.
    fn turn(request: &Request, tools: &[HostTool], allow: bool, plan: &str) -> (Vec<String>, String) {
        let scratch = Scratch::new(&request.session_key).unwrap();
        let binary = std::env::current_exe().unwrap();
        let launch = Launch {
            media: Default::default(),
            cursor: None,
            server: None,
            request,
            scratch: &scratch,
            modified: binary.metadata().unwrap().modified().unwrap(),
            binary,
            started: Cell::new(Instant::now()),
            host: Default::default(),
        };
        let mut log = String::new();
        let mut texts = Vec::new();
        let before = launch.started.get();
        for tool in tools {
            let action = Action { action: tool.name().into(), path: String::new(), text: String::new(), replacement: String::new() };
            let text = execute(*tool, &action, &launch, &AtomicBool::new(false), &mut |event| match event {
                Event::Approval { reply, read_only, title, .. } => {
                    assert!(!read_only && title == "Really?");
                    log.push('?');
                    reply.send(allow).unwrap();
                }
                Event::Writing => log.push('w'),
                Event::Host { call, reply } => {
                    let answer = match call.plan {
                        None => HostReply::ask(Question { title: "Really?".into(), detail: "make\nReally".into(), grant: format!("{plan}{}", tool.runs()), plan: Plan::Command(plan.into()) }),
                        Some(Plan::Command(command)) => {
                            log.push('!');
                            thread::sleep(Duration::from_millis(5));
                            HostReply { text: format!("ran {command}"), ..Default::default() }
                        }
                        Some(_) => unreachable!(),
                    };
                    reply.send(answer).ok().unwrap();
                }
                _ => {}
            });
            texts.push(text.unwrap());
        }
        if log.contains('!') {
            assert!(launch.started.get() >= before + Duration::from_millis(5), "the turn gets the time of a build back");
        }
        (texts, log)
    }

    #[test]
    fn a_build_asks_once_in_a_turn_and_the_checkpoint_comes_first() {
        let request = request(false);
        let (texts, log) = turn(&request, &[HostTool::Build, HostTool::Build, HostTool::Stack, HostTool::Variables], true, "make");
        assert_eq!((texts[1].as_str(), log.as_str()), ("ran make", "?w!w!?!!"));
        let (texts, log) = turn(&request, &[HostTool::Build], false, "make");
        assert_eq!((texts[0].as_str(), log.as_str()), (DENIED, "?"), "nothing runs without a yes");
    }

    #[test]
    fn an_autonomous_turn_builds_without_a_question_and_still_asks_for_what_it_would_show() {
        assert_eq!(turn(&request(true), &[HostTool::Build, HostTool::Test, HostTool::Screenshot], true, "make").1, "w!w!?!");
    }

    #[test]
    fn a_turn_has_a_number_of_builds_and_pictures() {
        let (texts, log) = turn(&request(true), &[HostTool::Build; MAX_RUNS + 1], true, "make");
        assert_eq!(log.matches('!').count(), MAX_RUNS);
        assert!(texts[MAX_RUNS].contains("say what still fails"));
        let (texts, log) = turn(&request(true), &[HostTool::Screenshot; MAX_PICTURES + 1], true, "udid");
        assert!(log.matches('!').count() == MAX_PICTURES && texts[MAX_PICTURES].contains("pictures"));
    }

    #[test]
    fn a_window_that_only_refuses_asks_nothing() {
        let request = request(false);
        let scratch = Scratch::new(&request.session_key).unwrap();
        let binary = std::env::current_exe().unwrap();
        let launch = Launch {
            media: Default::default(),
            cursor: None,
            server: None,
            request: &request,
            scratch: &scratch,
            modified: binary.metadata().unwrap().modified().unwrap(),
            binary,
            started: Cell::new(Instant::now()),
            host: Default::default(),
        };
        let action = Action { action: "build".into(), path: String::new(), text: String::new(), replacement: String::new() };
        let mut failed = false;
        let text = execute(HostTool::Build, &action, &launch, &AtomicBool::new(false), &mut |event| match event {
            Event::Host { reply, .. } => reply.send(HostReply::failed("No scheme is chosen.")).ok().unwrap(),
            Event::StepDone(end) => failed = end.outcome == StepOutcome::Failed && end.output == "No scheme is chosen.",
            Event::Approval { .. } | Event::Writing => panic!("there is nothing to allow"),
            _ => {}
        });
        assert!(failed && text.unwrap() == "No scheme is chosen." && launch.host.runs.get() == 0);
    }
}
