//! The title bar follows the progress the build tool actually reports. The number
//! of steps can change as SwiftPM plans work, so keep the latest pair together.

use super::{Task, TaskBuildProgress, Value};
use commands::Tool;
use formats::Update;

mod commands;
mod formats;

// Only a line's first few words can describe progress. Keep no compiler command
// or diagnostic beyond this prefix, even if output arrives without a newline.
const PREFIX_LIMIT: usize = 256;

pub(super) struct BuildProgress {
    tool: Tool,
    prefix: String,
    truncated: bool,
    control: Control,
    // "9;4;1;100" plus a sentinel byte to reject longer payloads.
    osc: [u8; 10],
    osc_len: usize,
    phase: &'static str,
    measurement: Option<Measurement>,
    before_partial: Option<(&'static str, Option<Measurement>)>,
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum Measurement {
    Steps(u32, u32),
    Module(u32, u32),
    Percent(u32),
    TerminalPercent(u32),
}

#[derive(Clone, Copy, PartialEq)]
enum Control {
    Text,
    Escape,
    Csi,
    Osc,
    OscEscape,
}

impl BuildProgress {
    fn new(tool: Tool) -> Self {
        let phase = match tool {
            Tool::Rust | Tool::Java | Tool::Kotlin | Tool::CSharp | Tool::Cpp | Tool::TypeScript => "Compiling",
            _ => "Building",
        };
        Self {
            tool, prefix: String::new(), truncated: false, control: Control::Text, osc: [0; 10], osc_len: 0,
            phase, measurement: None, before_partial: None,
        }
    }

    pub(super) fn for_task(task: &Task, execution: &Value) -> Option<Self> {
        commands::task(task, execution).map(Self::new)
    }

    pub(super) fn for_shell(line: &str) -> Option<Self> {
        commands::shell(line).map(Self::new)
    }

    pub(super) fn shell_snapshot(&self, terminal: u32) -> TaskBuildProgress<'static> {
        self.snapshot(self.tool.label(), terminal)
    }

    pub(super) fn snapshot<'a>(&self, label: &'a str, terminal: u32) -> TaskBuildProgress<'a> {
        let (counts, percent) = match self.measurement {
            Some(Measurement::Steps(current, total) | Measurement::Module(current, total)) => (Some((current, total)), None),
            Some(Measurement::Percent(percent) | Measurement::TerminalPercent(percent)) => (None, Some(percent)),
            None => (None, None),
        };
        let module = matches!(self.measurement, Some(Measurement::Module(..)));
        TaskBuildProgress { label, terminal, phase: self.phase, counts, percent, module }
    }

    // Unlike a problem matcher, this needs cursor movement as well as plain
    // text. Gradle rewrites a whole console block with CSI and no newlines.
    pub(super) fn feed(&mut self, mut text: &str) {
        use Control::*;
        // Show an unfinished redraw immediately. Resume from its prior state
        // in case the next packet turns "[3/7]" into "[3/7]suffix".
        if let Some((phase, measurement)) = self.before_partial.take() {
            self.phase = phase;
            self.measurement = measurement;
        }
        while !text.is_empty() {
            if self.control == Text {
                let end = text.find(['\r', '\n', '\x1b', '\u{9b}', '\u{9d}']).unwrap_or(text.len());
                let (plain, rest) = text.split_at(end);
                if !self.truncated {
                    let take = plain.floor_char_boundary(PREFIX_LIMIT - self.prefix.len());
                    self.prefix.push_str(&plain[..take]);
                    self.truncated = take < plain.len();
                }
                if rest.is_empty() {
                    break;
                }
                text = rest;
            }
            let c = text.chars().next().unwrap();
            text = &text[c.len_utf8()..];
            self.control = match (self.control, c) {
                (_, '\r' | '\n') | (Csi, 'A'..='H' | 'K' | 'f') => {
                    self.read_line(!self.truncated);
                    self.prefix.clear();
                    self.truncated = false;
                    Text
                }
                (Osc | OscEscape, '\x07' | '\u{9c}') | (OscEscape, '\\') => {
                    self.read_osc();
                    Text
                }
                // Match shell_integration::scan when a control is cancelled or restarted.
                (Osc | OscEscape, '\x18' | '\x1a') => Text,
                (Escape | OscEscape, ']') | (Text, '\u{9d}') => {
                    self.osc_len = 0;
                    Osc
                }
                (OscEscape, _) => Text,
                (Osc, '\x1b') => OscEscape,
                (Osc, _) => {
                    if let Some(byte) = self.osc.get_mut(self.osc_len) {
                        *byte = if c.is_ascii_digit() || c == ';' { c as u8 } else { 0 };
                        self.osc_len += 1;
                    }
                    Osc
                }
                (_, '\x1b') => Escape,
                (Escape, '[') | (Text, '\u{9b}') => Csi,
                (Csi, '@'..='~') => Text,
                (Csi, _) => Csi,
                _ => Text,
            };
        }
        if !self.prefix.is_empty() {
            let prior = (self.phase, self.measurement);
            self.read_line(false);
            if (self.phase, self.measurement) != prior {
                self.before_partial = Some(prior);
            }
        }
    }

    // OSC 9;4 is a fallback for a tool or wrapper that publishes its own
    // percentage. A compiler's step count or phase percentage takes precedence.
    fn read_osc(&mut self) {
        if self.osc_len == self.osc.len() || !matches!(self.measurement, None | Some(Measurement::TerminalPercent(_))) {
            return;
        }
        let Some(payload) = self.osc[..self.osc_len].strip_prefix(b"9;4;") else { return };
        match payload {
            [b'0' | b'3'] | [b'0' | b'3', b';', ..] => self.measurement = None,
            [b'1' | b'2' | b'4', b';', value @ ..] if (1..=3).contains(&value.len()) => {
                if let Some(percent) = std::str::from_utf8(value).ok().and_then(decimal).filter(|v| *v <= 100) {
                    self.measurement = Some(Measurement::TerminalPercent(percent));
                }
            }
            _ => {}
        }
    }

    fn read_line(&mut self, complete: bool) {
        let line = self.prefix.trim_start();
        if line.is_empty() {
            return;
        }
        let status = status(line, complete).or_else(|| match self.tool {
            Tool::Node => node_progress(line),
            _ => None,
        });
        if let Some((phase, measurement)) = status {
            // A redraw of the same Gradle phase should not erase the more
            // precise compiler name reported just below the progress bar.
            let keep_detail = match phase {
                "Executing" => matches!(self.phase, "Compiling Java" | "Compiling Kotlin" | "Packaging" | "Processing Resources" | "Testing"),
                "Building" if self.tool == Tool::Cargo => matches!(self.phase, "Compiling Rust" | "Checking"),
                _ => false,
            };
            if !keep_detail {
                self.phase = phase;
            }
            self.measurement = measurement;
        } else if let Some(update) = formats::update(self.tool, line, complete) {
            match update {
                Update::Phase(phase) => self.phase = phase,
                Update::Reset(phase) => {
                    self.phase = phase;
                    self.measurement = None;
                }
                Update::Module(index, total) => {
                    self.phase = "Building";
                    self.measurement = (total > 1).then_some(Measurement::Module(index, total));
                }
            }
        } else if self.tool == Tool::Cargo && line.starts_with("Compiling ") {
            self.phase = "Compiling Rust";
        } else if self.tool == Tool::Cargo && line.starts_with("Checking ") {
            self.phase = "Checking";
        } else if matches!(self.measurement, None | Some(Measurement::TerminalPercent(_))) && let Some(phase) = phase(line) {
            self.phase = phase;
        }
    }
}

fn status(line: &str, complete: bool) -> Option<(&'static str, Option<Measurement>)> {
    if let Some(line) = line.strip_prefix("Building [") {
        // Cargo Format::progress prints "Building [==>  ] 4/10: crate". The last
        // digit of a packet need not be the last digit of the denominator.
        let (bar, rest) = line.split_once("] ")?;
        if !bar.bytes().all(|b| matches!(b, b'=' | b'>' | b' ')) {
            return None;
        }
        let end = rest.find([':', ' ', '\r', '\n']).or(complete.then_some(rest.len()))?;
        return Some(("Building", Some(steps(&rest[..end])?)));
    }

    if line.starts_with(['<', '│']) || line.starts_with("[#") || line.starts_with("[.") {
        return gradle_status(line);
    }

    // Ninja's default NINJA_STATUS and SwiftPM's NinjaProgressAnimation use [n/m].
    // CMake Makefiles print a right-aligned percentage instead.
    let (number, action) = line.strip_prefix('[')?.split_once(']')?;
    if !action.is_empty() && !action.starts_with(char::is_whitespace) {
        return None;
    }
    let number = number.trim();
    if number == "Planning deferred tasks" {
        return Some(("Planning", None));
    }
    let measurement = if number.ends_with('%') { percentage(number)? } else { steps(number)? };
    Some((phase(action).unwrap_or("Building"), Some(measurement)))
}

// Gradle ProgressBar.formatProgress reports progress within the current phase.
fn gradle_status(line: &str) -> Option<(&'static str, Option<Measurement>)> {
    let (bar, rest) = match line.chars().next()? {
        '<' => line[1..].split_once("> ")?,
        '[' => line[1..].split_once("] ")?,
        '│' => line.strip_prefix('│')?.split_once("│ ")?,
        _ => return None,
    };
    if bar.is_empty() || !bar.chars().all(|c| matches!(c, '=' | '-' | '#' | '.' | '·' | '█'..='▏')) {
        return None;
    }
    let mut fields = rest.split_ascii_whitespace();
    let percent = percentage(fields.next()?);
    let phase = match fields.next()? {
        "INITIALIZING" => "Initializing",
        "CONFIGURING" => "Configuring",
        "EXECUTING" => "Executing",
        "FINISHING" => "Finishing",
        _ => return None,
    };
    Some((phase, percent))
}

fn node_progress(line: &str) -> Option<(&'static str, Option<Measurement>)> {
    // ProgressPlugin writes a percentage followed by a webpack stage. Vite's
    // transforming/rendering counts lack a total, so show just the phase.
    let line = line.strip_prefix("<s> ").unwrap_or(line);
    let line = line.strip_prefix("[webpack.Progress] ").unwrap_or(line);
    if line.starts_with("transforming (") || line == "transforming..." {
        return Some(("Transforming Modules", None));
    }
    if line.starts_with("rendering chunks") {
        return Some(("Rendering Chunks", None));
    }
    if line.starts_with("computing gzip size") {
        return Some(("Computing Gzip Size", None));
    }
    let (value, message) = line.split_once(' ')?;
    let amount = percentage(value)?;
    let phase = match message.split_ascii_whitespace().next()? {
        "setup" | "initializing" => "Initializing",
        "building" => "Bundling",
        "sealing" => "Optimizing",
        "emitting" | "emit" => "Writing Assets",
        "done" => "Finishing",
        _ => return None,
    };
    Some((phase, Some(amount)))
}

fn percentage(text: &str) -> Option<Measurement> {
    let percent = decimal(text.strip_suffix('%')?)?;
    (percent <= 100).then_some(Measurement::Percent(percent))
}

fn phase(action: &str) -> Option<&'static str> {
    Some(match action.split_ascii_whitespace().next()? {
        "Cythonizing" => "Cythonizing",
        "Planning" => "Planning",
        "Compiling" | "Emitting" => "Compiling",
        "Building" if action.trim_start().starts_with("Building CXX object ") => "Compiling C++",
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
    // Swift Build uses U+2009 around the slash, Bazel uses regular spaces.
    let (current, total) = (current.trim(), total.trim());
    let (current, total) = if number.contains(" / ") {
        (bazel_count(current)?, bazel_count(total)?)
    } else {
        (decimal(current)?, decimal(total)?)
    };
    (total > 0 && current <= total).then_some(Measurement::Steps(current, total))
}

// ExecutionProgressReceiver.getProgressString uses English thousands separators.
fn bazel_count(text: &str) -> Option<u32> {
    let Some((first, groups)) = text.split_once(',') else { return decimal(text) };
    if first.len() > 3 || first.starts_with('0') {
        return None;
    }
    groups.split(',').try_fold(decimal(first)?, |value, group| {
        if group.len() != 3 {
            return None;
        }
        value.checked_mul(1000)?.checked_add(decimal(group)?)
    })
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
    fn build_progress_reads_gradle_cursor_redraws_without_line_breaks() {
        let mut build = BuildProgress::for_task(&Task::default(), &json!({ "commandLine": "gradle build" })).unwrap();
        // Gradle's rich console redraws a block of several lines using only CSI.
        build.feed("> Task :lib:compileKotlin");
        build.feed(" UP-TO-DATE\r\n");
        assert_eq!(build.phase, "Building");
        let configuring = "\x1b[2A\x1b[1m<\x1b[0;1m-------------> 0% CONFIGURING [87ms]\x1b[m\x1b[37D\x1b[2B";
        build.feed(&configuring.repeat(9));
        build.feed("\x1b[2A\x1b[1m<\x1b[0;1m-------------> 7% EXECUTING [5s]\x1b[m\x1b[0K\x1b[33D\x1b[1B\x1b[1m> :compileKotlin\x1b[m\x1b[16D\x1b[1B");
        build.feed("\x1b[2A\x1b[1m<\x1b[0;32;1m==\x1b[0;39;1m-----------> 21% EXECUTING [6s]\x1b[m\x1b[34D\x1b[2B");
        assert_eq!((build.phase, build.measurement), ("Compiling Kotlin", Some(Measurement::Percent(21))));
        build.feed("\x1b[1m> :compileJava\x1b[m\x1b[1");
        build.feed("4D\x1b[1B\x1b[2A<============-> 94% EXECUTING [8s]");
        assert_eq!((build.phase, build.measurement), ("Compiling Java", Some(Measurement::Percent(94))));
        build.feed("\x1b[34D\x1b[1B> :app:lintDebug\x1b[16D");
        assert_eq!((build.phase, build.measurement), ("Executing", Some(Measurement::Percent(94))));
        build.feed("BUILD SUCCESSFUL in 8s\r\n");
        assert_eq!((build.phase, build.measurement), ("Finishing", None));
    }

    #[test]
    fn build_progress_drops_python_native_counts_between_distributions() {
        let mut build = BuildProgress::for_task(&Task::default(), &json!({ "commandLine": "python -m build -n" })).unwrap();
        build.feed("* Getting build dependencies for sdist...\r\n[2/3] Cythonizing atlas/rotate.pyx\r\n");
        assert_eq!((build.phase, build.measurement), ("Cythonizing", Some(Measurement::Steps(2, 3))));
        build.feed("running egg_info\r\n");
        assert_eq!((build.phase, build.measurement), ("Preparing Metadata", None));
        build.feed("* Building sdist...\r\nrunning sdist\r\n");
        assert_eq!((build.phase, build.measurement), ("Source Distribution", None));
        build.feed("* Building wheel from sdist\r\nrunning bdist_wheel\r\n");
        assert_eq!((build.phase, build.measurement), ("Wheel", None));
        build.feed("running build_ext\r\n[ 54%] Building CXX object atlas.cpp.o\r\n");
        assert_eq!(build.measurement, Some(Measurement::Percent(54)));
        build.feed("running install_lib\r\n");
        assert_eq!((build.phase, build.measurement), ("Packaging", None));
    }

    #[test]
    fn build_progress_only_follows_foreground_build_commands() {
        let task = Task { label: "Build All".into(), ..Task::default() };
        for command in [
            json!({ "process": "/usr/bin/swift", "args": ["build"] }),
            json!({ "commandLine": "cmake --build out" }),
            json!({ "command": "cargo", "args": ["build"] }),
            json!({ "commandLine": "ninja -C out" }),
            json!({ "commandLine": "gradle build" }),
            json!({ "commandLine": "./gradlew :app:assembleDebug" }),
            json!({ "process": "gradlew.bat", "args": ["assemble"] }),
            json!({ "commandLine": "bazel build //app:app" }),
            json!({ "command": "bazelisk", "args": ["build", "//..."] }),
        ] {
            assert!(BuildProgress::for_task(&task, &command).is_some(), "{command}");
        }
        for command in ["swift test", "cargo run", "echo swift build", "ninja --version", "gradle test", "./gradlew :app:test", "bazel test //..."] {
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
        assert_eq!((progress.phase, progress.counts, progress.percent), ("Compiling C++", None, Some(7)));
        build.feed("    \x1b[1mBuilding\x1b[0m [==>       ] 2/3");
        assert_eq!(build.measurement, Some(Measurement::Percent(7)));
        build.feed("4: crate\x1b]9;4;1;5\x1b\\\r");
        assert_eq!(build.measurement, Some(Measurement::Steps(2, 34)));
    }

    #[test]
    fn build_progress_reads_swift_build_redraws_and_bazel_action_counts() {
        let mut build = BuildProgress::for_task(&Task::default(), &json!({ "commandLine": "swift build" })).unwrap();
        build.feed("\x1b[2K\r[Planning deferred tasks]");
        assert_eq!((build.phase, build.measurement), ("Planning", None));
        build.feed("\x1b[2K\r[4\u{2009}/\u{2009}7]\x1b[2K\r[5\u{2009}/\u{2009}8] BeaconKit");
        assert_eq!((build.phase, build.measurement), ("Building", Some(Measurement::Steps(5, 8))));
        build.feed("\x1b[2K\r[14\u{2009}/\u{2009}44]");
        assert_eq!(build.measurement, Some(Measurement::Steps(14, 44)));
        build.feed("\r[23 / 69] Compiling source");
        assert_eq!(build.measurement, Some(Measurement::Steps(23, 69)));
        build.feed("\r[1,024 / 2,048] Linking app");
        assert_eq!(build.measurement, Some(Measurement::Steps(1024, 2048)));
        build.feed("\r[2,3 / 456]\r[1 0 / 15]\r[+1 / 42]\r[3 / 0]\r[9 / 8]\r[1 / 4,294,967,296]");
        assert_eq!(build.measurement, Some(Measurement::Steps(1024, 2048)));
    }

    #[test]
    fn build_progress_tracks_gradle_phase_percentages() {
        let mut build = BuildProgress::for_task(&Task::default(), &json!({ "commandLine": "./gradlew build" })).unwrap();
        build.feed("<-------------> 0% INITIALIZING [1s]\r");
        assert_eq!((build.phase, build.measurement), ("Initializing", Some(Measurement::Percent(0))));
        build.feed("[####...........] 25% CONFIGURING [3s]\r");
        assert_eq!((build.phase, build.measurement), ("Configuring", Some(Measurement::Percent(25))));
        build.feed("\x1b[1m<\x1b[32m====\x1b[0m---------> 3");
        build.feed("3% EXECUTING [8s]\x1b[0m\r");
        assert_eq!((build.phase, build.measurement), ("Executing", Some(Measurement::Percent(33))));
        build.feed("│████████▌······│ 101% FINISHING [9s]");
        assert_eq!((build.phase, build.measurement), ("Finishing", None));
    }

    #[test]
    fn build_progress_distinguishes_maven_module_numbers_from_completed_steps() {
        let mut build = BuildProgress::for_shell("./mvnw -B clean package").unwrap();
        build.feed("[INFO] Building parent 1.0 [1/1]\n");
        assert_eq!(build.measurement, None);
        build.feed("\x1b[36m[INFO]\x1b[0m Building core 1.0             [2/");
        build.feed("3]\r\n[INFO] --- compiler:3.15.0:compile (default-compile) @ core ---\n");
        assert_eq!((build.phase, build.measurement), ("Compiling Java", Some(Measurement::Module(2, 3))));
        build.feed("[INFO] Building adjacent 1.0 [3/3] suffix\r\n");
        let truncated = format!("[INFO] Building {:<234} [3/3] extra\r\n", "long");
        build.feed(&truncated);
        assert_eq!(build.measurement, Some(Measurement::Module(2, 3)));
    }

    #[test]
    fn build_progress_prefers_cargo_steps_over_terminal_percentages() {
        let mut cargo = BuildProgress::for_shell("cargo build --offline").unwrap();
        cargo.feed("   Compiling station v1.0.0\r\n    Building [===>      ] 4/18: station");
        cargo.feed("\x1b]9;4;1;67\x07\r");
        assert_eq!((cargo.phase, cargo.measurement), ("Compiling Rust", Some(Measurement::Steps(4, 18))));
        let mut go = BuildProgress::for_shell("go build ./...").unwrap();
        go.feed("\x1b]9;4;1;3");
        assert_eq!(go.measurement, None);
        go.feed("3\x1b\\\x1b]9;4;1;101\x07\x1b]9;4;1;2x\x07\x1b]9;4;1;1000\x07");
        assert_eq!(go.shell_snapshot(1).percent, Some(33));
        go.feed("\x1b]9;4;3;\x07");
        assert_eq!(go.measurement, None);
        go.feed("\x1b]9;4;1;100\x07");
        assert_eq!(go.shell_snapshot(1).percent, Some(100));
        go.feed("\x1b]9;4;0\x07");
        assert_eq!(go.measurement, None);
    }

    #[test]
    fn build_progress_distinguishes_bundler_percentages_from_counts_without_totals() {
        let mut webpack = BuildProgress::for_shell("webpack --progress").unwrap();
        webpack.feed("<s> [webpack.Progress] 43% building 3/8 entries\r");
        assert_eq!((webpack.phase, webpack.measurement), ("Bundling", Some(Measurement::Percent(43))));
        let mut vite = BuildProgress::for_shell("npm run build").unwrap();
        vite.feed("transforming (323) src/index.ts\r");
        assert_eq!((vite.phase, vite.measurement), ("Transforming Modules", None));
        vite.feed("rendering chunks (4)...\x1b[2K");
        assert_eq!((vite.phase, vite.measurement), ("Rendering Chunks", None));
        let mut dotnet = BuildProgress::for_shell("dotnet build -tl:on").unwrap();
        dotnet.feed("Orbits net10.0 CoreCompile \x1b[120G\x1b[6D(0.1s)\r\n");
        assert_eq!((dotnet.phase, dotnet.measurement), ("Compiling", None));
    }

    #[test]
    fn build_progress_recovers_from_aborted_and_restarted_controls() {
        let mut build = BuildProgress::for_shell("go build ./...").unwrap();
        build.feed("\x1b]0;title");
        build.feed("\x18\x1b]9;4;1;42\x07");
        assert_eq!(build.shell_snapshot(1).percent, Some(42));
        build.feed("\x1b]0;more\x1a\u{9d}9;4;1;51\u{9c}");
        assert_eq!(build.shell_snapshot(1).percent, Some(51));
        build.feed("\x1b]9;4;1;1\x1b");
        build.feed("]9;4;1;74\x1b\\");
        assert_eq!(build.shell_snapshot(1).percent, Some(74));
    }

    #[test]
    fn build_progress_revises_partial_counters_when_a_suffix_arrives() {
        let mut build = BuildProgress::for_shell("ninja").unwrap();
        build.feed("[3/7]");
        assert_eq!(build.shell_snapshot(1).counts, Some((3, 7)));
        build.feed("suffix\n\x1b]9;4;1;21\x07");
        let after = build.shell_snapshot(1);
        assert_eq!((after.counts, after.percent), (None, Some(21)));
        build.feed("[4/7]");
        build.feed(" Linking library\r[6/7]");
        build.feed("suffix\n");
        let after = build.shell_snapshot(1);
        assert_eq!((after.phase, after.counts), ("Linking", Some((4, 7))));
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
