//! Local additions to debugModel.ts FunctionBreakpoint. No action comes from a DAP or extension DTO.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::sync::Arc;
use std::time::Duration;

pub const EXCEPTION_FILTERS: &[(&str, &str)] = &[
    ("objc_throw", "Objective-C Throw"),
    ("objc_catch", "Objective-C Catch"),
    ("cpp_throw", "C++ Throw"),
    ("cpp_catch", "C++ Catch"),
];

pub const MAX_ACTIONS: usize = 64;
pub const SOUNDS: &[(&str, &str)] = &[
    ("Breakpoint", "break.mp3"),
    ("Bell", "terminalBell.mp3"),
    ("Success", "success.mp3"),
    ("Warning", "warning.mp3"),
    ("Error", "error.mp3"),
    ("Complete", "taskCompleted.mp3"),
];

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ActionKind {
    Log,
    DebuggerCommand,
    Evaluate,
    Sound,
    Pause,
    AppleScript,
    ShellScript,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Action {
    pub kind: ActionKind,
    pub value: String,
}

impl Action {
    pub fn new(kind: ActionKind, value: impl Into<String>) -> Self {
        Self { kind, value: value.into() }
    }

    pub fn sound(&self) -> Option<&'static str> {
        SOUNDS.iter().find_map(|&(label, path)| (label == self.value).then_some(path))
    }

    pub fn pause(&self) -> Option<Duration> {
        let seconds = self.value.trim().parse::<f64>().ok()?;
        (0.001..=60.).contains(&seconds).then(|| Duration::from_secs_f64(seconds))
    }

    pub fn validate(&self) -> Result<(), &'static str> {
        if self.value.len() > 4096 || self.value.chars().any(char::is_control) {
            return Err("Use a single line of at most 4096 bytes.");
        }
        match self.kind {
            ActionKind::Pause if self.pause().is_none() => Err("Enter a pause between 0.001 and 60 seconds."),
            ActionKind::Sound if self.sound().is_none() => Err("Choose a sound."),
            ActionKind::AppleScript | ActionKind::ShellScript if self.value.len() > 256 || !self.value.is_ascii() => {
                Err("Use a single line of up to 256 printable ASCII characters so the script can be reviewed.")
            }
            _ if self.value.trim().is_empty() => Err("Enter a value or remove the action."),
            _ => Ok(()),
        }
    }
}

/// A session and the workbench can share the immutable list, including while an action awaits LLDB.
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SymbolicOptions {
    pub label: String,
    pub module: String,
    pub actions: Arc<[Action]>,
    pub auto_continue: bool,
}

impl SymbolicOptions {
    pub(super) fn from_storage(value: &Value) -> Option<Self> {
        let label = value["label"].as_str()?.to_owned();
        let module = value["module"].as_str()?.to_owned();
        let auto_continue = value["autoContinue"].as_bool()?;
        // Old entries hold one literal log message. Never drop an unknown action and then auto-continue.
        let actions: Arc<[Action]> = match value.get("actions") {
            Some(actions) if actions.as_array()?.len() <= MAX_ACTIONS => serde_json::from_value(actions.clone()).ok()?,
            Some(_) => return None,
            None => match &value["message"] {
                Value::Null => Arc::default(),
                text => Arc::new([Action::new(ActionKind::Log, text.as_str()?)]),
            },
        };
        if actions.iter().any(|action| action.validate().is_err()) {
            return None;
        }
        Some(Self { label, module, actions, auto_continue })
    }
}
