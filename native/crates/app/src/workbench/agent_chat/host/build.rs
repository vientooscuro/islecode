//! The build loop of a worktree task. A build runs in the worktree, and its errors go back to the agent.
use super::super::actions::Pick;
use super::super::tasks::{available_command, check_process};
use super::*;
use crate::git_command::stop_process_group;
use regex::Regex;
use std::{
    collections::VecDeque,
    io::{BufRead, BufReader, Read},
    process::{Command, Stdio},
    sync::{LazyLock, mpsc as channel},
    time::Instant,
};

/// The first build of a large project starts from nothing. The user can stop it at any time.
const LIMIT: Duration = Duration::from_secs(20 * 60);
/// `xcodebuild -list` resolves the packages of the project first.
const PREPARE_LIMIT: Duration = Duration::from_secs(120);
const RECIPE: &str = "_isle.projects.buildCommand";
const RECIPE_LIMIT: Duration = Duration::from_secs(10);

const MAX_LINE: usize = 2000;
/// A line that only follows an error can be the whole command of the compiler.
const MAX_CONTEXT: usize = 300;
/// What an agent gets of the errors, and of the end of the output.
const ERRORS: usize = 12 * 1024;
const TAIL: usize = 4 * 1024;
/// The lines after an error that belong to it: the place, the code, a note.
const CONTEXT: usize = 4;
const NO_COMMAND: &str = "This project has no known command for that. The user can set one with Build Command for This Task or Test Command for This Task in Manage Chat.";

/// The commands the user gave one task, in memory only.
#[derive(Default)]
pub(super) struct Commands {
    pub build: Option<String>,
    pub test: Option<String>,
}

impl Commands {
    fn slot(&mut self, test: bool) -> &mut Option<String> {
        if test { &mut self.test } else { &mut self.build }
    }
}

enum Way {
    Command(String),
    Xcode,
    /// What Build of the title bar would run.
    Recipe,
}

/// An error of a compiler, a linker or a test runner in a line of any tool.
static ERROR: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(concat!(
        r"(?i:(?:^|[\s:(])(?:fatal |internal compiler )?error(?: [A-Z]+[0-9]+)?(?:\[[\w-]+\])?:)",
        r"|^\s*\w*(?:Error|Exception): |^E {2,}|^e: |panicked at |^\s*(?:FAIL|FAILED|not ok|--- FAIL)\b| FAILED$",
        r"|^\s*[✗✘✖×] |^npm (?:ERR!|error)|\*\*\* .*Error [0-9]+|undefined reference to |Assertion failed",
    ))
    .expect("a fixed pattern")
});
/// `file.go:3:7: undefined: x`, where the tool does not say that it is an error.
static PLACE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^\S+\.\w+:[0-9]+(?::[0-9]+)?: ").expect("a fixed pattern"));

fn is_error(line: &str) -> bool {
    // Swift and Rust draw the code under an error and say it there again.
    if line.trim_start().trim_start_matches(|c: char| c.is_ascii_digit()).trim_start().starts_with('|') {
        return false;
    }
    ERROR.is_match(line) || PLACE.is_match(line) && !["warning:", "note:", "info:"].iter().any(|kind| line.contains(kind))
}

/// What a command printed, as far as an agent needs it. A build can print hundreds of megabytes.
#[derive(Default)]
struct Output {
    errors: String,
    follow: usize,
    tail: VecDeque<String>,
    size: usize,
    cut: bool,
}

impl Output {
    fn read(&mut self, line: &str) {
        let line = super::super::super::debug_console::strip_ansi(&line[..line.floor_char_boundary(MAX_LINE)]);
        let error = is_error(&line);
        self.follow = match error {
            true => CONTEXT + 1,
            false if line.trim().is_empty() => 0,
            false => self.follow,
        };
        if self.follow > 0 {
            self.follow -= 1;
            let shown = if error { line.as_str() } else { &line[..line.floor_char_boundary(MAX_CONTEXT)] };
            if self.errors.len() + shown.len() <= ERRORS {
                self.errors.push_str(shown);
                self.errors.push('\n');
            }
        }
        self.size += line.len() + 1;
        self.tail.push_back(line);
        while self.size > ERRORS
            && let Some(first) = self.tail.pop_front()
        {
            self.size -= first.len() + 1;
            self.cut = true;
        }
    }

    /// The end of the output, longer where no error was told apart.
    fn end(&self) -> String {
        let limit = if self.errors.is_empty() { ERRORS } else { TAIL };
        let mut size = 0;
        let from = self.tail.iter().rposition(|line| {
            size += line.len() + 1;
            size > limit
        });
        let from = from.map_or(0, |last| last + 1);
        let mut text = if from > 0 || self.cut { "[Earlier output omitted]\n".to_owned() } else { String::new() };
        for line in self.tail.range(from..) {
            text.push_str(line);
            text.push('\n');
        }
        text
    }
}

#[derive(Debug, PartialEq, Eq)]
enum End {
    /// Without a code a signal ended it.
    Exit(Option<i32>),
    Stopped,
    TooLong,
}

fn forward(pipe: impl Read + Send + 'static, lines: channel::SyncSender<String>) {
    std::thread::spawn(move || {
        let mut reader = BufReader::new(pipe);
        loop {
            let mut bytes = Vec::new();
            // A line without an end comes in parts.
            match reader.by_ref().take(64 * 1024).read_until(b'\n', &mut bytes) {
                Ok(0) | Err(_) => break,
                Ok(_) => {
                    if lines.send(String::from_utf8_lossy(&bytes).trim_end_matches(['\r', '\n']).to_owned()).is_err() {
                        break;
                    }
                }
            }
        }
    });
}

/// Leaves a command only where its tools are. Nobody read the command of an autonomous turn, and what it prints goes to
/// the provider.
/// `port/extensions/xcode/agent-build.js` has the same names for xcodebuild.
fn without_environment(process: &mut Command) {
    const KEPT: [&str; 16] = [
        "HOME", "USER", "LOGNAME", "SHELL", "TMPDIR", "LANG", "LC_ALL", "DEVELOPER_DIR", "SDKROOT", "JAVA_HOME", "ANDROID_HOME", "ANDROID_SDK_ROOT", "CARGO_HOME", "RUSTUP_HOME", "GOPATH", "GOROOT",
    ];
    let given: Vec<_> = process.get_envs().map(|(name, _)| name.to_owned()).collect();
    for (name, _) in std::env::vars_os().filter(|(name, _)| !KEPT.iter().any(|kept| name == kept) && !given.contains(name)) {
        process.env_remove(name);
    }
}

/// Runs one command line and reads both of its streams as they come: compilers do not agree on the one for errors.
fn run_command(mut process: Command, limit: Duration, abort: &AbortHandle) -> Result<(End, Output), String> {
    process.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    // A group of its own, so that a stop reaches the compilers.
    #[cfg(unix)]
    std::os::unix::process::CommandExt::process_group(&mut process, 0);
    exthost::hide_console(&mut process);
    if abort.is_aborted() {
        return Ok((End::Stopped, Output::default()));
    }
    let mut child = process.spawn().map_err(|error| format!("Could not start the command: {error}"))?;
    let (sender, lines) = channel::sync_channel(256);
    forward(child.stdout.take().expect("piped"), sender.clone());
    forward(child.stderr.take().expect("piped"), sender);
    let deadline = Instant::now() + limit;
    let tick = Duration::from_millis(25);
    let mut output = Output::default();
    let mut ended: Option<(End, Instant)> = None;
    loop {
        let (mut closed, mut idle) = (false, false);
        match lines.recv_timeout(tick) {
            Ok(line) => output.read(&line),
            Err(channel::RecvTimeoutError::Timeout) => idle = true,
            Err(channel::RecvTimeoutError::Disconnected) => closed = true,
        }
        if let Some((end, since)) = ended.take() {
            // A process it left behind can hold the pipes for ever.
            if closed || idle && since.elapsed() > Duration::from_secs(1) || Instant::now() > deadline {
                return Ok((end, output));
            }
            ended = Some((end, since));
            continue;
        }
        let stop = if abort.is_aborted() {
            End::Stopped
        } else if Instant::now() > deadline {
            End::TooLong
        } else {
            match child.try_wait().map_err(|error| error.to_string())? {
                Some(status) => ended = Some((End::Exit(status.code()), Instant::now())),
                None if closed => std::thread::sleep(tick),
                None => {}
            }
            continue;
        };
        stop_process_group(&mut child);
        return Ok((stop, output));
    }
}

/// Paths as the agent's own actions take them.
fn local(text: &str, folder: &Path) -> String {
    outgoing(&text.replace(&format!("{}/", folder.display()), ""))
}

fn count(number: usize, one: &str) -> String {
    format!("{number} {one}{}", if number == 1 { "" } else { "s" })
}

fn command_report(end: End, output: &Output, folder: &Path, test: bool) -> HostReply {
    let what = if test { "test run" } else { "build" };
    let (text, note) = match end {
        End::Exit(Some(0)) => {
            // The last lines say how many tests ran.
            let end = if test { local(&output.end(), folder) } else { String::new() };
            let end = &end[end.ceil_char_boundary(end.len().saturating_sub(1024))..];
            return HostReply { text: format!("The {what} passed.\n{end}").trim_end().to_owned(), note: "passed".into(), ..Default::default() };
        }
        End::Exit(code) => {
            let code = code.map_or_else(|| "it was ended by a signal".to_owned(), |code| format!("exit code {code}"));
            // Tools sum their errors up in more errors, so their number would say too much.
            (format!("The {what} failed, {code}."), "failed")
        }
        End::Stopped => return HostReply::failed(format!("The user stopped the {what}.")),
        End::TooLong => (format!("The {what} was ended after {} minutes.", LIMIT.as_secs() / 60), "too long"),
    };
    let mut text = text;
    if !output.errors.is_empty() {
        text.push_str(&format!("\n\nLines with errors:\n{}", output.errors));
    }
    text.push_str(&format!("\nEnd of the output:\n{}", output.end()));
    HostReply { text: local(&text, folder), failed: true, note: note.into(), ..Default::default() }
}

fn issue(text: &mut String, kind: &str, issue: &Value) {
    let message = issue["message"].as_str().unwrap_or_default();
    match (issue["file"].as_str(), issue["line"].as_u64()) {
        (Some(file), Some(line)) => text.push_str(&format!("{file}:{line}:{}: {kind}: {message}\n", issue["column"].as_u64().unwrap_or(1))),
        _ => text.push_str(&format!("{kind}: {message}\n")),
    }
    for note in issue["notes"].as_array().into_iter().flatten().filter_map(Value::as_str) {
        text.push_str(&format!("    {note}\n"));
    }
}

/// The answer of the Xcode extension as an agent reads it.
fn xcode_report(answer: &Value, folder: &Path, test: bool) -> HostReply {
    let what = if test { "test run" } else { "build" };
    if answer["aborted"] == true {
        return HostReply::failed(format!("The {what} was stopped."));
    }
    let number = |value: &Value| value.as_u64().unwrap_or_default() as usize;
    let (ok, errors, warnings) = (answer["ok"] == true, number(&answer["errorCount"]), number(&answer["warningCount"]));
    let mut text = format!("The {what} {}.", if ok { "passed" } else { "failed" });
    let mut note = if ok { "passed".to_owned() } else { "failed".into() };
    let tests = &answer["tests"];
    if tests.is_object() {
        let failed = number(&tests["failed"]);
        text.push_str(&format!(" {} passed, {failed} failed, {} skipped.", number(&tests["passed"]), number(&tests["skipped"])));
        if failed > 0 {
            note = format!("{failed} failed");
        }
        for failure in tests["failures"].as_array().into_iter().flatten() {
            text.push_str(&format!("\n{}\n", failure["id"].as_str().unwrap_or("A test")));
            for message in failure["messages"].as_array().into_iter().flatten() {
                text.push_str(&format!("    {}", message["text"].as_str().unwrap_or_default()));
                if let (Some(file), Some(line)) = (message["file"].as_str(), message["line"].as_u64()) {
                    text.push_str(&format!(" ({file}:{line})"));
                }
                text.push('\n');
            }
        }
    } else if ok && test {
        text.push_str(" It gave no results.");
    }
    text.push('\n');
    if errors > 0 {
        note = count(errors, "error");
        text.push_str(&format!("{}:\n", count(errors, "error")));
        answer["errors"].as_array().into_iter().flatten().for_each(|error| issue(&mut text, "error", error));
    } else if warnings > 0 {
        text.push_str(&format!("{}:\n", count(warnings, "warning")));
        answer["warnings"].as_array().into_iter().flatten().for_each(|warning| issue(&mut text, "warning", warning));
    }
    if !ok && errors == 0 && !tests.is_object() {
        text.push_str(&format!("End of the output:\n{}\n", answer["tail"].as_str().unwrap_or_default()));
    }
    HostReply { text: bounded(local(text.trim_end(), folder), ERRORS + TAIL), failed: !ok, note, ..Default::default() }
}

/// The registered worktree of the chat. The path never comes from what was saved.
async fn worktree(wb: &WeakEntity<Workbench>, cx: &mut AsyncApp, caller: &Caller) -> Result<(PathBuf, Tree), String> {
    let root = wb.update(cx, |wb, _| caller.session(wb)?.root.clone()).ok().flatten().ok_or(GONE)?;
    let (dir, key) = (root.clone(), caller.key.clone());
    let tree = cx.background_spawn(async move { Tree::recover(&dir, &key) }).await?;
    Ok((root, tree))
}

/// Says what a build would run. The same words stand in the question.
pub(super) async fn plan(wb: &WeakEntity<Workbench>, cx: &mut AsyncApp, caller: &Caller, call: &HostCall) -> Result<HostReply, String> {
    let test = call.tool == HostTool::Test;
    let (root, tree) = worktree(wb, cx, caller).await?;
    let way = wb.update(cx, |wb, _| caller.session(wb).is_some().then(|| wb.agent_build_way(&caller.key, &root, test))).ok().flatten().ok_or(GONE)?;
    let folder = tree.path.clone();
    let (command, grant, scheme, plan) = match way.ok_or(NO_COMMAND)? {
        Way::Command(line) => (line.clone(), line.clone(), None, Plan::Command(line)),
        Way::Xcode => {
            let action = if test { "test" } else { "build" };
            let request = json!({ "type": "prepare", "action": action, "root": root, "worktree": folder, "filter": call.text });
            let answer = wb.update(cx, |wb, cx| wb.ask_xcode_extension(request, PREPARE_LIMIT, cx)).map_err(|_| GONE)?.await?;
            let field = |name: &str| answer[name].as_str().map(str::to_owned);
            let (Some(id), Some(command)) = (field("id"), field("command")) else {
                return Err("The Xcode extension gave no command.".into());
            };
            (command.clone(), field("grant").unwrap_or(command), field("label"), Plan::Xcode(id))
        }
        Way::Recipe => {
            let request = json!({ "folder": folder, "of": root });
            let answer = wb.update(cx, |wb, cx| wb.ask_extension(RECIPE, request, RECIPE_LIMIT, cx)).map_err(|_| GONE)?.await?;
            let line = answer.as_str().filter(|line| available_command(line)).ok_or(NO_COMMAND)?.to_owned();
            (line.clone(), line.clone(), None, Plan::Command(line))
        }
    };
    if !plain(&command) {
        return Err("The command has characters that cannot be shown.".into());
    }
    let scheme = scheme.map(|scheme| format!("Scheme: {}\n", one_line(&scheme, 200))).unwrap_or_default();
    Ok(HostReply::ask(Question {
        title: if test { "Run Tests in Worktree?" } else { "Run Build in Worktree?" }.into(),
        detail: format!(
            "{command}\n\n{scheme}Folder: {}\nThis runs code of the worktree with your user permissions, its build scripts too. A worktree isolates Git changes only. A yes holds for the same command until this turn ends.",
            folder.display()
        ),
        grant: format!("{test} {grant}"),
        plan,
    }))
}

pub(super) async fn run(wb: &WeakEntity<Workbench>, cx: &mut AsyncApp, caller: &Caller, call: &HostCall, plan: Plan) -> Result<HostReply, String> {
    let test = call.tool == HostTool::Test;
    let (_, tree) = worktree(wb, cx, caller).await?;
    let label = if test { "Testing" } else { "Building" };
    let (abort, registration, autonomous) = wb.update(cx, |wb, cx| {
        cx.notify();
        let autonomous = caller.session(wb)?.turns.last().is_some_and(|turn| turn.autonomous);
        caller.begin(wb, label.into()).map(|(abort, registration)| (abort, registration, autonomous))
    }).ok().flatten().ok_or(GONE)?;
    match plan {
        Plan::Command(line) => {
            let (done, ended) = oneshot::channel();
            let mut process = check_process(&tree.path, &line);
            if autonomous {
                without_environment(&mut process);
            }
            // Twenty minutes are too long for a thread of the shared pool.
            let started = std::thread::Builder::new().name("agent-build".into()).spawn(move || {
                let _ = done.send(run_command(process, LIMIT, &abort));
            });
            started.map_err(|error| error.to_string())?;
            let (end, output) = ended.await.map_err(|_| "The build stopped.")??;
            let mut report = cx.background_spawn(async move { command_report(end, &output, &tree.path, test) }).await;
            if test && !call.text.trim().is_empty() {
                report.text.insert_str(0, "This command takes no filter: it ran all tests.\n");
            }
            Ok(report)
        }
        Plan::Xcode(id) => {
            let request = json!({ "type": "run", "id": id, "bare": autonomous });
            let answer = wb.update(cx, |wb, cx| wb.ask_xcode_extension(request, LIMIT, cx)).map_err(|_| GONE)?;
            let answer = futures::future::Abortable::new(answer, registration).await;
            // Nobody waits any more, so xcodebuild ends too.
            if !matches!(answer, Ok(Ok(_)))
                && let Ok(cancel) = wb.update(cx, |wb, cx| wb.ask_xcode_extension(json!({ "type": "cancel", "id": id }), STATE_LIMIT, cx))
            {
                let _ = cancel.await;
            }
            let answer = answer.map_err(|_| "The user stopped the build.")??;
            Ok(cx.background_spawn(async move { xcode_report(&answer, &tree.path, test) }).await)
        }
        _ => Err("Unknown action.".into()),
    }
}

impl Workbench {
    fn agent_build_way(&mut self, key: &str, root: &Path, test: bool) -> Option<Way> {
        if let Some(line) = self.agent_chat.host.commands.get_mut(key).and_then(|given| given.slot(test).clone()) {
            return Some(Way::Command(line));
        }
        if self.xcode_project_in(root) {
            return Some(Way::Xcode);
        }
        let mut checks = self.agent_check_commands(root, test);
        let at = checks.iter().position(|check| check.default).or_else(|| (checks.len() == 1).then_some(0));
        at.map(|at| Way::Command(checks.swap_remove(at).line)).or_else(|| (!test).then_some(Way::Recipe))
    }

    /// Sets what the agent's build or test action runs in this task. It still asks before it runs.
    pub(in crate::workbench::agent_chat) fn choose_agent_command(&mut self, test: bool, window: &mut Window, cx: &mut Context<Self>) {
        enum Row {
            Enter,
            Use(String),
            Forget,
        }
        let session = self.agent_chat.active();
        let Some(root) = session.root.clone().filter(|root| self.agent_root_trusted(root)) else {
            self.agent_chat.active_mut().notice = Some("Open a worktree task in its trusted workspace first.".into());
            cx.notify();
            return;
        };
        let key = session.key.clone();
        let title = if test { "Test Command for This Task" } else { "Build Command for This Task" };
        let known = self.agent_chat.host.commands.get_mut(&key).and_then(|given| given.slot(test).clone());
        let mut rows = vec![("Enter Command...".to_owned(), known.clone().unwrap_or_else(|| "Runs in the worktree when the agent asks".into()), Row::Enter)];
        rows.extend(self.agent_check_commands(&root, test).into_iter().map(|check| (check.label, check.line.clone(), Row::Use(check.line))));
        if known.is_some() {
            rows.push(("Use the Project's Own".into(), "Forget the command of this task".into(), Row::Forget));
        }
        let ask = move |wb: &mut Self, line: &str, window: &mut Window, cx: &mut Context<Self>| {
            wb.agent_ask(title, line, window, cx, move |wb, line, _, _| wb.set_agent_command(&key, test, Some(line)));
        };
        if rows.len() == 1 {
            return ask(self, "", window, cx);
        }
        let pick = Pick {
            title: title.into(),
            placeholder: "Select a command",
            loading: false,
            decorate: |row: &Row, item| item.icon = Some(match row { Row::Enter => "edit", Row::Use(_) => "play", Row::Forget => "discard" }.into()),
            section: |_| None,
            anchor: Some((super::super::actions::BAR, "agents-manage")),
            question: true,
        };
        self.agent_pick_with(pick, rows, std::future::ready(Vec::new()), window, cx, move |wb, row, window, cx| match row {
            Row::Enter => ask(wb, known.as_deref().unwrap_or_default(), window, cx),
            Row::Use(line) => ask(wb, &line, window, cx),
            Row::Forget => {
                let key = wb.agent_chat.active().key.clone();
                wb.set_agent_command(&key, test, None);
            }
        });
    }

    pub(super) fn set_agent_command(&mut self, key: &str, test: bool, line: Option<String>) {
        let notice = match &line {
            Some(line) if !available_command(line) => "Use one command line without control characters (up to 2048 bytes).",
            Some(_) => "The agent can run this command from its next request on. It asks first.",
            None => "The agent uses the project's own command again.",
        };
        self.agent_chat.active_mut().notice = Some(notice.into());
        if line.as_deref().is_some_and(|line| !available_command(line)) {
            return;
        }
        let chats: Vec<String> = self.agent_chat.chats.iter().map(|chat| chat.key.clone()).collect();
        let commands = &mut self.agent_chat.host.commands;
        commands.retain(|key, _| chats.contains(key));
        *commands.entry(key.to_owned()).or_default().slot(test) = line;
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    struct Folder(PathBuf);

    impl Folder {
        fn new() -> Self {
            let path = std::env::temp_dir().canonicalize().unwrap().join(format!("islecode-build-{:x}", getrandom::u64().unwrap()));
            std::fs::create_dir(&path).unwrap();
            Self(path)
        }
    }

    impl Drop for Folder {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn report(line: &str, test: bool) -> HostReply {
        let folder = Folder::new();
        let (end, output) = run_command(check_process(&folder.0, line), LIMIT, &AbortHandle::new_pair().0).unwrap();
        command_report(end, &output, &folder.0, test)
    }

    #[test]
    fn the_errors_of_both_streams_come_back_with_their_context_and_without_the_folder() {
        let folder = Folder::new();
        let line = r#"for i in $(seq 9000); do echo "compiling file $i of many"; done
            echo "$PWD/src/a.swift:3:7: error: cannot find 'x' in scope"; echo "    x + 1"; echo; sleep 0.3
            printf 'error[E0308]: mismatched types\n  --> src/b.rs:9:1\n' >&2; echo 'let password = "hunter2hunter2"' >&2
            echo done; exit 65"#;
        let (end, output) = run_command(check_process(&folder.0, line), LIMIT, &AbortHandle::new_pair().0).unwrap();
        assert_eq!(end, End::Exit(Some(65)));
        let reply = command_report(end, &output, &folder.0, false);
        assert!(reply.failed && reply.note == "failed" && reply.text.starts_with("The build failed, exit code 65."));
        assert!(reply.text.contains("\nsrc/a.swift:3:7: error: cannot find 'x' in scope\n    x + 1\n"), "{}", reply.text);
        assert!(reply.text.contains("--> src/b.rs:9:1") && reply.text.contains("[Earlier output omitted]"));
        assert!(!reply.text.contains("hunter2") && reply.text.len() < ERRORS + 2 * TAIL, "{}", reply.text.len());
    }

    #[test]
    fn a_failure_no_pattern_knows_brings_the_end_of_the_output() {
        let reply = report("echo 'the widget is unhappy'; exit 3", false);
        assert!(reply.note == "failed" && reply.text.contains("the widget is unhappy") && !reply.text.contains("Lines with errors"));
        let passed = report("echo 'ok. 5 passed'", true);
        assert!(!passed.failed && passed.text.contains("The test run passed.") && passed.text.contains("5 passed"));
        assert_eq!(report("echo noise", false).text, "The build passed.");
    }

    #[test]
    fn errors_of_many_tools_are_told_from_the_rest() {
        for line in [
            "a.c:3:1: fatal error: no such file",
            "src/a.ts(3,1): error TS2304: Cannot find name",
            "./main.go:5:2: undefined: x",
            "e: file.kt:3:1 Unresolved reference",
            "E       assert 1 == 2",
            "TypeError: x is not a function",
            "test tests::a ... FAILED",
            "npm ERR! code 1",
            "make: *** [all] Error 2",
        ] {
            assert!(is_error(line), "{line}");
        }
        for line in ["a.c:3:1: warning: unused", "a.swift:3:1: note: declared here", "0 errors", "Compiling error-chain v0.12", "test errors ... ok", "  |      `- error: cannot find 'x' in scope", "12 | let error: Error = x"] {
            assert!(!is_error(line), "{line}");
        }
    }

    #[test]
    fn a_stop_and_the_limit_end_the_command_with_its_children() {
        let folder = Folder::new();
        let began = Instant::now();
        let (end, _) = run_command(check_process(&folder.0, "sleep 30 & sleep 30"), Duration::from_millis(300), &AbortHandle::new_pair().0).unwrap();
        assert_eq!(end, End::TooLong);
        let abort = AbortHandle::new_pair().0;
        let late = abort.clone();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(300));
            late.abort();
        });
        let (end, output) = run_command(check_process(&folder.0, "echo begun; sleep 30; touch after"), LIMIT, &abort).unwrap();
        assert_eq!((&end, output.tail.len()), (&End::Stopped, 1));
        assert!(command_report(end, &output, &folder.0, false).text.contains("stopped"));
        // A server the build left behind does not hold the answer.
        let (end, _) = run_command(check_process(&folder.0, "sleep 20 & exit 0"), LIMIT, &AbortHandle::new_pair().0).unwrap();
        assert_eq!(end, End::Exit(Some(0)));
        assert!(began.elapsed() < Duration::from_secs(15) && !folder.0.join("after").exists());
    }

    #[test]
    fn the_answer_of_xcode_reads_like_a_compiler_and_hides_secrets() {
        let folder = Path::new("/w/tree");
        let answer = json!({ "ok": false, "errorCount": 2, "warningCount": 9, "tail": "noise", "errors": [
            { "file": "App/A.swift", "line": 3, "column": 7, "message": "cannot find 'x' in scope", "notes": ["/w/tree/App/B.swift:1:1: note: declared here"] },
            { "message": "Command PhaseScriptExecution failed: API_KEY = \"0123456789abcdef\"", "notes": [] },
        ]});
        let reply = xcode_report(&answer, folder, false);
        assert_eq!(reply.note, "2 errors");
        assert!(reply.text.starts_with("The build failed.\n2 errors:\nApp/A.swift:3:7: error: cannot find 'x' in scope\n    App/B.swift:1:1: note: declared here\nerror: "));
        assert!(!reply.text.contains("0123456789abcdef") && !reply.text.contains("noise"));

        let tests = json!({ "passed": 4, "failed": 1, "skipped": 0, "failures": [{ "id": "T/Map/zoom()", "messages": [{ "text": "1 is not 2", "file": "T/Map.swift", "line": 8 }] }] });
        let reply = xcode_report(&json!({ "ok": false, "errorCount": 0, "warningCount": 0, "tests": tests, "tail": "noise" }), folder, true);
        assert_eq!((reply.note.as_str(), reply.text.as_str()), ("1 failed", "The test run failed. 4 passed, 1 failed, 0 skipped.\nT/Map/zoom()\n    1 is not 2 (T/Map.swift:8)"));

        let reply = xcode_report(&json!({ "ok": false, "errorCount": 0, "warningCount": 0, "tail": "xcodebuild: no such scheme" }), folder, false);
        assert!(reply.failed && reply.text.contains("no such scheme"));
        assert!(!xcode_report(&json!({ "ok": true, "errorCount": 0, "warningCount": 0 }), folder, false).failed);
        assert!(xcode_report(&json!({ "aborted": true }), folder, false).failed);
    }

    /// The whole loop on a package of its own, with the toolchain of this computer.
    #[test]
    #[ignore = "requires the Swift toolchain"]
    fn live_swift_package_gives_its_error_and_passes_after_the_fix() {
        let folder = Folder::new();
        std::fs::create_dir_all(folder.0.join("Sources/Demo")).unwrap();
        std::fs::write(folder.0.join("Package.swift"), "// swift-tools-version:5.9\nimport PackageDescription\nlet package = Package(name: \"Demo\", targets: [.target(name: \"Demo\")])\n").unwrap();
        let source = folder.0.join("Sources/Demo/Demo.swift");
        std::fs::write(&source, "public func total() -> Int { missing + 1 }\n").unwrap();
        let build = || {
            let (end, output) = run_command(check_process(&folder.0, "swift build"), LIMIT, &AbortHandle::new_pair().0).unwrap();
            command_report(end, &output, &folder.0, false)
        };
        let reply = build();
        println!("{}", reply.text);
        assert!(reply.failed && reply.text.contains("Sources/Demo/Demo.swift:1:30: error: cannot find 'missing' in scope"));
        std::fs::write(&source, "public func total() -> Int { 1 }\n").unwrap();
        assert_eq!(build().text, "The build passed.");
    }

    #[test]
    fn a_command_nobody_read_does_not_see_the_environment() {
        let folder = Folder::new();
        let mut process = check_process(&folder.0, "env");
        without_environment(&mut process);
        let (_, output) = run_command(process, LIMIT, &AbortHandle::new_pair().0).unwrap();
        let shown = command_report(End::Exit(Some(1)), &output, &folder.0, false).text;
        // Cargo gives it to every test.
        assert!(std::env::var_os("CARGO_MANIFEST_DIR").is_some() && !shown.contains("CARGO_MANIFEST_DIR"), "{shown}");
        assert!(shown.contains("PATH=") && shown.contains("HOME="), "{shown}");
    }
}
