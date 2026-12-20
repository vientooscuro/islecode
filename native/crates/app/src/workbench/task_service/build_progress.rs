//! The Islands title bar follows the progress the build tool actually reports. The number
//! of steps can change as SwiftPM plans work, so keep the latest pair together.

use super::{Task, TaskBuildProgress, Value};
use crate::tasks::problem_collector::strip_ansi;

// Only the start of each status line can carry a counter. A compiler invocation or a
// diagnostic can run for many packets without a newline.
const PREFIX_LIMIT: usize = 256;

pub(super) struct BuildProgress {
    prefix: String,
    phase: &'static str,
    measurement: Option<Measurement>,
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum Measurement {
    Steps(u32, u32),
    Percent(u32),
}

impl BuildProgress {
    pub(super) fn for_task(task: &Task, execution: &Value) -> Option<Self> {
        if task.is_background || !is_build(task, execution) {
            return None;
        }
        Some(Self { prefix: String::new(), phase: "Building", measurement: None })
    }

    pub(super) fn snapshot<'a>(&self, label: &'a str, terminal: u32) -> TaskBuildProgress<'a> {
        let (counts, percent) = match self.measurement {
            Some(Measurement::Steps(current, total)) => (Some((current, total)), None),
            Some(Measurement::Percent(percent)) => (None, Some(percent)),
            None => (None, None),
        };
        TaskBuildProgress { label, terminal, phase: self.phase, counts, percent }
    }

    pub(super) fn feed(&mut self, text: &str) {
        for chunk in text.split_inclusive(['\r', '\n']) {
            let complete = chunk.ends_with(['\r', '\n']);
            let available = PREFIX_LIMIT - self.prefix.len();
            if available > 0 {
                self.prefix.push_str(&chunk[..chunk.floor_char_boundary(available)]);
                // Reassemble first, including split CSI/OSC sequences. SwiftPM redraws the
                // current line in place without a terminating newline.
                let plain;
                let line = if self.prefix.contains('\x1b') {
                    plain = strip_ansi(&self.prefix);
                    &plain
                } else {
                    &self.prefix
                };
                let line = line.trim_start();
                if let Some((action, measurement)) = status(line, complete) {
                    self.phase = phase(action).unwrap_or("Building");
                    self.measurement = Some(measurement);
                } else if self.measurement.is_none() && let Some(phase) = phase(line) {
                    self.phase = phase;
                }
            }
            if complete {
                self.prefix.clear();
            }
        }
    }
}

fn is_build(task: &Task, execution: &Value) -> bool {
    if let Some(group) = &task.group {
        return group["_id"] == "build";
    }
    // SwiftTaskProvider.ts createSwiftTask also supports custom executions without a group.
    if task.definition["type"] == "swift" {
        let args = &task.definition["args"];
        return args[0] == "build" || (args.is_null() && (task.name == "Build All" || task.name.starts_with("Build All ")));
    }
    // Recognize direct build commands, never arbitrary task labels or shell fragments.
    fn word(value: &Value) -> Option<&str> {
        value.as_str().or_else(|| value["value"].as_str())
    }
    let (tool, subcommand) = if let Some(command) = execution["commandLine"].as_str() {
        let mut words = command.split_ascii_whitespace();
        (words.next(), words.next())
    } else {
        (execution["process"].as_str().or_else(|| word(&execution["command"])), word(&execution["args"][0]))
    };
    let Some(tool) = tool.and_then(|tool| tool.trim_matches(['\'', '"']).rsplit(['/', '\\']).next()) else { return false };
    match tool.strip_suffix(".exe").unwrap_or(tool) {
        "swift" | "cargo" => subcommand == Some("build"),
        "cmake" => subcommand == Some("--build"),
        "ninja" | "ninja-build" => !matches!(subcommand, Some("-t" | "-h" | "--help" | "--version")),
        _ => false,
    }
}

fn status(line: &str, complete: bool) -> Option<(&str, Measurement)> {
    if let Some(line) = line.strip_prefix("Building [") {
        // Cargo Format::progress prints "Building [==>  ] 4/10: crate". The last
        // digit of a packet need not be the last digit of the denominator.
        let (bar, rest) = line.split_once("] ")?;
        if !bar.bytes().all(|b| matches!(b, b'=' | b'>' | b' ')) {
            return None;
        }
        let end = rest.find([':', ' ', '\r', '\n']).or(complete.then_some(rest.len()))?;
        return Some(("Building", steps(&rest[..end])?));
    }

    // Ninja's default NINJA_STATUS and SwiftPM's NinjaProgressAnimation use [n/m].
    // CMake Makefiles print a right-aligned percentage instead.
    let (number, action) = line.strip_prefix('[')?.split_once(']')?;
    if !action.is_empty() && !action.starts_with(char::is_whitespace) {
        return None;
    }
    let number = number.trim();
    let measurement = if let Some(percent) = number.strip_suffix('%') {
        let percent = decimal(percent)?;
        (percent <= 100).then_some(Measurement::Percent(percent))?
    } else {
        steps(number)?
    };
    Some((action, measurement))
}

fn phase(action: &str) -> Option<&'static str> {
    Some(match action.split_ascii_whitespace().next()? {
        "Planning" => "Planning",
        "Compiling" | "Emitting" => "Compiling",
        "Building" if action.contains(" object ") => "Compiling",
        "Building" => "Building",
        "Checking" => "Checking",
        "Linking" => "Linking",
        "Generating" => "Generating",
        "Copying" => "Copying",
        "Signing" => "Signing",
        _ => return None,
    })
}

fn steps(number: &str) -> Option<Measurement> {
    let (current, total) = number.split_once('/')?;
    let (current, total) = (decimal(current)?, decimal(total)?);
    (total > 0 && current <= total).then_some(Measurement::Steps(current, total))
}

fn decimal(text: &str) -> Option<u32> {
    if !text.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    text.parse().ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn build_progress_only_follows_foreground_build_commands() {
        let task = Task { label: "Build All".into(), ..Task::default() };
        for command in [
            json!({ "process": "/usr/bin/swift", "args": ["build"] }),
            json!({ "commandLine": "cmake --build out" }),
            json!({ "command": "cargo", "args": ["build"] }),
            json!({ "commandLine": "ninja -C out" }),
        ] {
            assert!(BuildProgress::for_task(&task, &command).is_some(), "{command}");
        }
        for command in ["swift test", "cargo run", "echo swift build", "ninja --version"] {
            assert!(BuildProgress::for_task(&task, &json!({ "commandLine": command })).is_none());
        }
        let test = Task { group: Some(json!({ "_id": "test" })), ..Task::default() };
        let watch = Task { is_background: true, group: Some(json!({ "_id": "build" })), ..Task::default() };
        for task in [test, watch] {
            assert!(BuildProgress::for_task(&task, &json!({ "commandLine": "swift build" })).is_none());
        }
    }

    #[test]
    fn build_progress_accepts_split_redraws_and_changing_totals() {
        let mut build = BuildProgress::for_task(&Task::default(), &json!({ "commandLine": "swift build" })).unwrap();
        build.feed("[0/1] Planning build\r\n\x1b[");
        assert_eq!((build.phase, build.measurement), ("Planning", Some(Measurement::Steps(0, 1))));
        build.feed("2K\x1b[32m[3/1");
        assert_eq!(build.measurement, Some(Measurement::Steps(0, 1)));
        build.feed("2]\x1b[0m Compiling App");
        assert_eq!((build.phase, build.measurement), ("Compiling", Some(Measurement::Steps(3, 12))));
        build.feed("\r[4/16] Building OBJC object Target.m.o\r[5/16] Linking Target");
        assert_eq!((build.phase, build.measurement), ("Linking", Some(Measurement::Steps(5, 16))));
        build.feed("\n[  7%] Building CXX object Target.cc.o\n");
        let progress = build.snapshot("Target", 1);
        assert_eq!((progress.phase, progress.counts, progress.percent), ("Compiling", None, Some(7)));
        build.feed("    \x1b[1mBuilding\x1b[0m [==>       ] 2/3");
        assert_eq!(build.measurement, Some(Measurement::Percent(7)));
        build.feed("4: crate\x1b]9;4;1;5\x1b\\\r");
        assert_eq!(build.measurement, Some(Measurement::Steps(2, 34)));
    }

    #[test]
    fn build_progress_ignores_diagnostics_and_bounds_partial_lines() {
        let mut build = BuildProgress::for_task(&Task::default(), &json!({ "commandLine": "ninja" })).unwrap();
        build.feed("   Compiling crate v1.0.0\r\n");
        assert_eq!((build.phase, build.measurement), ("Compiling", None));
        build.feed("note: [1/9]\n[0/0]\r[4/3]\n[12345678901/3]\n[101%]\n[+3/9]\n");
        build.feed(&"α".repeat(4096));
        assert!(build.prefix.len() <= PREFIX_LIMIT);
        build.feed("[5/9] Linking\n");
        assert_eq!(build.measurement, None);
        build.feed("[6/9] Private command line\n");
        assert_eq!((build.phase, build.measurement), ("Building", Some(Measurement::Steps(6, 9))));
    }
}
