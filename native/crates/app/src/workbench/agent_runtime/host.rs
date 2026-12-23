//! Actions the window runs: it has the build, the simulator and the debugger, the worker has not.
use super::steps::{Action, wait};
use super::*;

/// One action of the window. A chat offers those that can work in it at that moment.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(in crate::workbench) enum HostTool {
    Build,
    Test,
    Screenshot,
    Stack,
    Variables,
}

impl HostTool {
    const ALL: [Self; 5] = [Self::Build, Self::Test, Self::Screenshot, Self::Stack, Self::Variables];

    pub(super) fn name(self) -> &'static str {
        match self {
            Self::Build => "build",
            Self::Test => "test",
            Self::Screenshot => "screenshot",
            Self::Stack => "stack",
            Self::Variables => "variables",
        }
    }

    pub(super) fn of(name: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|tool| tool.name() == name)
    }

    fn instructions(self) -> &'static str {
        match self {
            Self::Build => "build: builds the project and gives its errors. Leave the other fields empty.",
            Self::Test => "test: runs the project's tests and gives the failures. Optional text is a filter.",
            Self::Screenshot => "screenshot: gives a picture of the running app in the simulator. Leave the other fields empty.",
            Self::Stack => "stack: gives the call stack of the paused program and its exception. Leave the other fields empty.",
            Self::Variables => "variables: gives the variables of a frame. path is the frame's number from stack, text an optional variable to open, its parts joined by dots. No expression is evaluated.",
        }
    }
}

pub(super) fn instructions(tools: &[HostTool]) -> String {
    let mut text = String::new();
    for tool in tools {
        text.push_str(tool.instructions());
        text.push('\n');
    }
    text
}

pub(in crate::workbench) struct HostCall {
    pub tool: HostTool,
    pub path: String,
    pub text: String,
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
}

impl HostReply {
    pub(in crate::workbench) fn failed(text: impl Into<String>) -> Self {
        Self { text: text.into(), failed: true, ..Default::default() }
    }
}

pub(super) fn execute(tool: HostTool, action: &Action, launch: &Launch<'_>, cancel: &AtomicBool, emit: &mut impl FnMut(Event)) -> Result<String, String> {
    let title = match (tool, action.text.lines().next().unwrap_or_default()) {
        (HostTool::Build, _) => "Build".to_owned(),
        (HostTool::Test, "") => "Test".into(),
        (HostTool::Test, filter) => format!("Test {filter}"),
        (HostTool::Screenshot, _) => "Screenshot".into(),
        (HostTool::Stack, _) => "Call Stack".into(),
        (HostTool::Variables, "") => "Variables".into(),
        (HostTool::Variables, name) => format!("Variable {name}"),
    };
    emit(Event::Step(Step::new(StepKind::Host, title.clone())));
    emit(Event::Status(title));
    let (reply, rx) = mpsc::channel();
    emit(Event::Host { call: HostCall { tool, path: action.path.clone(), text: action.text.clone() }, reply });
    let result = wait(&rx, launch.started, cancel)?;
    let output = if matches!(tool, HostTool::Build | HostTool::Test) || result.failed { result.text.clone() } else { String::new() };
    emit(Event::StepDone(Finished { outcome: if result.failed { StepOutcome::Failed } else { StepOutcome::Done }, note: result.note, output }));
    if result.images.is_empty() {
        return Ok(result.text);
    }
    if launch.request.provider == Provider::Local {
        return Ok(format!("{}\nThis model takes no pictures here.", result.text));
    }
    launch.media.add(result.images)?;
    Ok(result.text)
}
