//! Runs git for the islands design's Commit and Git tool windows, and keeps the log its Console shows.
//! Blocking: call it on the background executor only.

use std::collections::VecDeque;
use std::fmt;
use std::io::{Read, Write};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, mpsc};
use std::time::{Duration, Instant, SystemTime};

/// The entries and the bytes of one entry's output that the Console keeps.
const LOG_ENTRIES: usize = 500;
const LOG_OUTPUT: usize = 16 * 1024;
/// What a command may print on each of its pipes unless it sets its own limit.
pub const OUTPUT_LIMIT: usize = 256 * 1024 * 1024;
/// How long a pipe may stay open after git ended, held by a program git left behind.
const PIPE_GRACE: Duration = Duration::from_secs(if cfg!(test) { 1 } else { 5 });
/// How long a stopped command has to remove its lock files.
const STOP_GRACE: Duration = Duration::from_secs(2);

/// `git rev-parse --local-env-vars`, with the names older versions had: what ties git to one repository. A git hook or
/// a git alias that starts the app sets them.
const REPOSITORY_ENV: [&str; 17] = [
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_COMMON_DIR",
    "GIT_CONFIG",
    "GIT_CONFIG_COUNT",
    "GIT_CONFIG_PARAMETERS",
    "GIT_DIR",
    "GIT_GRAFT_FILE",
    "GIT_IMPLICIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_INTERNAL_SUPER_PREFIX",
    "GIT_NAMESPACE",
    "GIT_NO_REPLACE_OBJECTS",
    "GIT_OBJECT_DIRECTORY",
    "GIT_PREFIX",
    "GIT_REPLACE_REF_BASE",
    "GIT_SHALLOW_FILE",
    "GIT_WORK_TREE",
];

/// One git call. Arguments never pass through a shell.
#[derive(Clone, Debug, Default)]
pub struct GitCommand {
    pub args: Vec<String>,
    /// Extra environment, such as `GIT_INDEX_FILE` or `GIT_SEQUENCE_EDITOR`.
    pub env: Vec<(String, String)>,
    pub input: Vec<u8>,
    /// Only for a command that changes nothing: killing one that writes can leave its lock files behind.
    pub timeout: Option<Duration>,
    /// Stop a background query when its view goes away.
    pub cancel: Option<futures::future::AbortHandle>,
    /// The bytes it may print on each pipe, `OUTPUT_LIMIT` when unset. More is an error.
    pub limit: Option<usize>,
    /// Kept out of the Console, for the views' own queries.
    pub quiet: bool,
}

impl GitCommand {
    pub fn new<I: IntoIterator<Item = S>, S: Into<String>>(args: I) -> Self {
        GitCommand { args: args.into_iter().map(Into::into).collect(), ..Default::default() }
    }

    /// A read for a view: no Console entry, a minute at most.
    pub fn query<I: IntoIterator<Item = S>, S: Into<String>>(args: I) -> Self {
        GitCommand { quiet: true, timeout: Some(Duration::from_secs(60)), ..Self::new(args) }
    }

    pub fn env(mut self, name: &str, value: impl Into<String>) -> Self {
        self.env.push((name.to_owned(), value.into()));
        self
    }

    pub fn input(mut self, input: impl Into<Vec<u8>>) -> Self {
        self.input = input.into();
        self
    }

    pub fn limit(mut self, bytes: usize) -> Self {
        self.limit = Some(bytes);
        self
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct GitError {
    /// `None` when git did not start or ran out of time.
    pub code: Option<i32>,
    /// What git printed, without credentials.
    pub message: String,
}

impl fmt::Display for GitError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(&self.message)
    }
}

/// One Console entry.
#[derive(Clone, Debug)]
pub struct LogEntry {
    /// Rises by one per entry, so a view can ask for the ones it has not drawn.
    pub id: u64,
    pub time: SystemTime,
    pub root: PathBuf,
    pub command: String,
    pub output: String,
    pub code: Option<i32>,
    pub elapsed: Duration,
}

/// The calls of every repository of a window, newest last.
#[derive(Default)]
pub struct GitLog {
    entries: Mutex<VecDeque<LogEntry>>,
    last: AtomicU64,
}

impl GitLog {
    /// The entries after `id`; 0 gives all of them.
    pub fn since(&self, id: u64) -> Vec<LogEntry> {
        let entries = self.entries.lock().unwrap();
        entries.iter().skip(entries.partition_point(|entry| entry.id <= id)).cloned().collect()
    }

    pub fn last_id(&self) -> u64 {
        self.last.load(Ordering::Acquire)
    }

    pub fn clear(&self) {
        self.entries.lock().unwrap().clear();
    }

    fn push(&self, mut entry: LogEntry) {
        let mut entries = self.entries.lock().unwrap();
        entry.id = self.last.load(Ordering::Relaxed) + 1;
        if entries.len() == LOG_ENTRIES {
            entries.pop_front();
        }
        self.last.store(entry.id, Ordering::Release);
        entries.push_back(entry);
    }
}

/// The git program in one repository.
#[derive(Clone)]
pub struct GitRunner {
    pub program: String,
    pub root: PathBuf,
    pub log: Arc<GitLog>,
}

impl GitRunner {
    pub fn new(program: impl Into<String>, root: impl Into<PathBuf>, log: Arc<GitLog>) -> Self {
        GitRunner { program: program.into(), root: root.into(), log }
    }

    /// Runs `command` to its end and gives its output, or what it printed when it failed.
    pub fn run(&self, command: &GitCommand) -> Result<Vec<u8>, GitError> {
        let (time, started) = (SystemTime::now(), Instant::now());
        let result = self.spawn(command);
        if !command.quiet {
            let (code, output) = match &result {
                Ok((stdout, stderr)) => (Some(0), console_output(stderr, stdout)),
                Err(error) => (error.code, shortened(error.message.clone())),
            };
            let shown = std::iter::once("git").chain(command.args.iter().map(String::as_str)).map(quoted).collect::<Vec<_>>().join(" ");
            self.log.push(LogEntry { id: 0, time, root: self.root.clone(), command: without_credentials(&shown), output, code, elapsed: started.elapsed() });
        }
        result.map(|(stdout, _)| stdout)
    }

    /// `run` as text without the last line end.
    pub fn text(&self, command: &GitCommand) -> Result<String, GitError> {
        let output = self.run(command)?;
        Ok(String::from_utf8_lossy(&output).trim_end_matches(['\n', '\r']).to_owned())
    }

    fn spawn(&self, git: &GitCommand) -> Result<(Vec<u8>, String), GitError> {
        let mut command = Command::new(&self.program);
        command.args(&git.args).current_dir(&self.root);
        prepare(&mut command);
        if git.quiet {
            command.env("GIT_OPTIONAL_LOCKS", "0");
        }
        command.envs(git.env.iter().map(|(name, value)| (name, value)));
        run_to_end_cancellable(command, "git", git.input.clone(), git.timeout, git.limit.unwrap_or(OUTPUT_LIMIT), git.cancel.clone())
    }
}

/// The environment of every git and gh call: the repository is the working directory's, whatever the app was started
/// from, and nothing may ask in a terminal that is not there or open an editor. Messages are parsed in English.
pub fn prepare(command: &mut Command) {
    for name in REPOSITORY_ENV {
        command.env_remove(name);
    }
    // git takes an empty askpass as none and does not fall back to the terminal; ssh asks only a program, which does
    // not exist.
    for (name, value) in [("GIT_TERMINAL_PROMPT", "0"), ("GIT_ASKPASS", ""), ("SSH_ASKPASS", ""), ("SSH_ASKPASS_REQUIRE", "force"), ("GCM_INTERACTIVE", "never"), ("GIT_EDITOR", "true"), ("GIT_PAGER", "cat"), ("LC_ALL", "C.UTF-8")] {
        command.env(name, value);
    }
}

/// Runs `command`, called `name` in errors, and gives its stdout and stderr, or what it printed when it failed. The
/// call ends soon after the command does, or after `timeout`, whatever its children do: one that still holds a pipe
/// makes the output incomplete, which is an error too. So is printing more than `limit` bytes; a command with a
/// timeout is then stopped, and another one runs to its end.
pub fn run_to_end(command: Command, name: &str, input: Vec<u8>, timeout: Option<Duration>, limit: usize) -> Result<(Vec<u8>, String), GitError> {
    run_to_end_cancellable(command, name, input, timeout, limit, None)
}

pub(crate) fn run_to_end_cancellable(
    mut command: Command, name: &str, input: Vec<u8>, timeout: Option<Duration>, limit: usize, cancel: Option<futures::future::AbortHandle>,
) -> Result<(Vec<u8>, String), GitError> {
    let failed = |message: String| GitError { code: None, message };
    let canceled = || cancel.as_ref().is_some_and(|token| token.is_aborted());
    let cancellation = || failed(format!("{name} canceled."));
    command.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
    // A group of its own, so that a stop reaches git's children.
    #[cfg(unix)]
    std::os::unix::process::CommandExt::process_group(&mut command, 0);
    exthost::hide_console(&mut command);
    if canceled() {
        return Err(cancellation());
    }
    let mut child = command.spawn().map_err(|error| failed(format!("{}: {error}", command.get_program().display())))?;
    let mut stdin = child.stdin.take().expect("piped");
    // Its own thread: git may print before it has read all of its input.
    // An action can be canceled between spawning the interpreter and supplying its script.
    let writer = cancel.clone();
    std::thread::spawn(move || {
        if !writer.is_some_and(|token| token.is_aborted()) {
            let _ = stdin.write_all(&input);
        }
    });
    let mut stdout = PipeReader::new(child.stdout.take().expect("piped"), limit);
    let mut stderr = PipeReader::new(child.stderr.take().expect("piped"), limit);
    let too_much = || failed(format!("{name} printed more than {limit} bytes."));
    let status = match timeout {
        None if cancel.is_none() => child.wait().map_err(|error| failed(error.to_string()))?,
        timeout => {
            let deadline = timeout.map(|timeout| Instant::now() + timeout);
            loop {
                if canceled() {
                    stop(&mut child, &mut [&mut stdout, &mut stderr]);
                    return Err(cancellation());
                }
                match child.try_wait() {
                    Ok(Some(status)) => break status,
                    Ok(None) if stdout.over_limit() || stderr.over_limit() => {
                        stop(&mut child, &mut [&mut stdout, &mut stderr]);
                        return Err(too_much());
                    }
                    Ok(None) if deadline.is_none_or(|deadline| Instant::now() < deadline) => std::thread::sleep(Duration::from_millis(5)),
                    _ => {
                        stop(&mut child, &mut [&mut stdout, &mut stderr]);
                        return Err(failed(format!("{name} took too long.")));
                    }
                }
            }
        }
    };
    let deadline = Instant::now() + PIPE_GRACE;
    let complete = stdout.finished_by(deadline) & stderr.finished_by(deadline);
    let over_limit = stdout.over_limit() || stderr.over_limit();
    let (stdout, stderr) = (stdout.take(), String::from_utf8_lossy(&stderr.take()).into_owned());
    if !status.success() {
        // `git commit` and `git merge` explain some failures on stdout.
        let message = if stderr.trim().is_empty() { String::from_utf8_lossy(&stdout).into_owned() } else { stderr };
        return Err(GitError { code: status.code(), message: without_credentials(message.trim()) });
    }
    if !complete {
        return Err(failed(format!("{name} finished, but a program it started still holds its output, which may be incomplete.")));
    }
    if over_limit {
        return Err(too_much());
    }
    Ok((stdout, stderr))
}

/// Ends a running command and its children. They get time to remove their lock files first.
pub(crate) fn stop_process_group(child: &mut Child) {
    stop(child, &mut []);
}

fn stop(child: &mut Child, pipes: &mut [&mut PipeReader]) {
    #[cfg(unix)]
    {
        let signal = |signal| {
            let group = libc::pid_t::try_from(child.id()).expect("a pid");
            // SAFETY: plain integers. The group is the one `process_group(0)` made for this child, whose pid, which
            // is above 1, cannot be reused: the child is not waited for until after the last signal.
            unsafe { libc::kill(-group, signal) };
        };
        signal(libc::SIGTERM);
        // Every process that had the pipes is gone once they close.
        let deadline = Instant::now() + STOP_GRACE;
        for pipe in pipes.iter_mut() {
            pipe.finished_by(deadline);
        }
        signal(libc::SIGKILL);
    }
    #[cfg(windows)]
    {
        let _ = pipes;
        let system = std::env::var_os("SystemRoot").map_or_else(|| PathBuf::from("C:\\Windows"), PathBuf::from);
        let mut kill = Command::new(system.join("System32").join("taskkill.exe"));
        kill.args(["/T", "/F", "/PID", &child.id().to_string()]).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
        exthost::hide_console(&mut kill);
        let _ = kill.status();
    }
    let _ = child.kill();
    let _ = child.wait();
}

/// Reads a pipe on a thread that nobody has to wait for.
struct PipeReader {
    bytes: Arc<Mutex<Vec<u8>>>,
    over_limit: Arc<AtomicBool>,
    done: mpsc::Receiver<bool>,
    finished: Option<bool>,
}

impl PipeReader {
    fn new(mut pipe: impl Read + Send + 'static, limit: usize) -> Self {
        let (sender, done) = mpsc::channel();
        let reader = PipeReader { bytes: Arc::default(), over_limit: Arc::default(), done, finished: None };
        let (bytes, over_limit) = (reader.bytes.clone(), reader.over_limit.clone());
        std::thread::spawn(move || {
            let mut chunk = vec![0; 64 * 1024];
            let complete = loop {
                match pipe.read(&mut chunk) {
                    Ok(0) => break true,
                    Ok(read) => {
                        let mut bytes = bytes.lock().unwrap();
                        let kept = read.min(limit.saturating_sub(bytes.len()));
                        bytes.extend_from_slice(&chunk[..kept]);
                        // What is over is read all the same: a closed pipe would end a command that writes halfway.
                        if kept < read {
                            over_limit.store(true, Ordering::Relaxed);
                        }
                    }
                    Err(error) if error.kind() == std::io::ErrorKind::Interrupted => {}
                    Err(_) => break false,
                }
            };
            let _ = sender.send(complete);
        });
        reader
    }

    fn over_limit(&self) -> bool {
        self.over_limit.load(Ordering::Relaxed)
    }

    /// Waits until the pipe closed, `deadline` at the latest: whether all of it was read.
    fn finished_by(&mut self, deadline: Instant) -> bool {
        if self.finished.is_none() {
            self.finished = self.done.recv_timeout(deadline.saturating_duration_since(Instant::now())).ok();
        }
        self.finished == Some(true)
    }

    fn take(&self) -> Vec<u8> {
        std::mem::take(&mut *self.bytes.lock().unwrap())
    }
}

fn quoted(argument: &str) -> String {
    let plain = !argument.is_empty() && argument.bytes().all(|byte| byte.is_ascii_alphanumeric() || b"-_./=:@^~,+%".contains(&byte));
    if plain { argument.to_owned() } else { format!("'{}'", argument.replace('\'', "'\\''")) }
}

fn shortened(mut output: String) -> String {
    if output.len() > LOG_OUTPUT {
        output.truncate(output.floor_char_boundary(LOG_OUTPUT));
        output.push('\u{2026}');
    }
    output
}

/// What the Console keeps of a command that succeeded. Credentials go before the cut, which could take the `@` that
/// shows them; a URL has no white space, so none is split by ending at one.
fn console_output(stderr: &str, stdout: &[u8]) -> String {
    let end = stdout.iter().skip(LOG_OUTPUT).position(u8::is_ascii_whitespace).map_or(stdout.len(), |end| LOG_OUTPUT + end);
    let mut output = without_credentials(&format!("{stderr}{}", String::from_utf8_lossy(&stdout[..end])));
    if end < stdout.len() {
        output.push('\u{2026}');
    }
    shortened(output)
}

/// git prints a remote's URL with the user and password someone may have put there.
pub fn without_credentials(message: &str) -> String {
    let mut rest = message;
    let mut clean = String::with_capacity(message.len());
    while let Some(start) = rest.find("://") {
        let (before, after) = rest.split_at(start + 3);
        clean.push_str(before);
        let authority = after.find(|c: char| c == '/' || c.is_whitespace() || c == '\'' || c == '"').unwrap_or(after.len());
        rest = match after[..authority].rfind('@') {
            Some(at) => &after[at + 1..],
            None => after,
        };
    }
    clean.push_str(rest);
    clean
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A folder of the test's own, removed with it.
    struct Folder(PathBuf);

    impl Folder {
        fn new(name: &str) -> Self {
            let path = std::env::temp_dir().join(format!("git-command-{name}-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&path);
            std::fs::create_dir_all(&path).unwrap();
            Folder(path)
        }

        fn git(&self) -> GitRunner {
            GitRunner::new("git", &self.0, Arc::default())
        }
    }

    impl Drop for Folder {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn runs_in_the_repository_and_logs_what_is_not_quiet() {
        let dir = Folder::new("log");
        let git = dir.git();
        git.run(&GitCommand::new(["init", "-q"])).unwrap();
        assert_eq!(git.text(&GitCommand::query(["rev-parse", "--is-inside-work-tree"])).unwrap(), "true");
        let entries = git.log.since(0);
        assert_eq!(entries.iter().map(|entry| entry.command.as_str()).collect::<Vec<_>>(), ["git init -q"]);
        assert!(git.log.since(entries[0].id).is_empty());
    }

    #[test]
    fn a_large_input_and_output_do_not_block() {
        let dir = Folder::new("pipes");
        let git = dir.git();
        git.run(&GitCommand::new(["init", "-q"])).unwrap();
        let input = "x\n".repeat(400_000);
        let hash = git.text(&GitCommand::new(["hash-object", "-w", "--stdin"]).input(input.clone())).unwrap();
        assert_eq!(git.run(&GitCommand::query(["cat-file", "blob", &hash])).unwrap(), input.as_bytes());
    }

    #[test]
    fn a_failure_gives_the_code_and_the_message() {
        let dir = Folder::new("failure");
        let error = dir.git().run(&GitCommand::new(["rev-parse", "--verify", "nothing"])).unwrap_err();
        assert_eq!(error.code, Some(128));
        assert!(error.message.starts_with("fatal:"), "{error}");
    }

    fn shell(dir: &Folder) -> GitRunner {
        GitRunner::new("sh", &dir.0, Arc::default())
    }

    /// The list is fixed; this git may know more names.
    #[test]
    fn every_repository_variable_git_names_is_removed() {
        let names = Folder::new("names").git().text(&GitCommand::query(["rev-parse", "--local-env-vars"])).unwrap();
        assert!(names.lines().count() > 10);
        assert_eq!(names.lines().filter(|name| !REPOSITORY_ENV.contains(name)).collect::<Vec<_>>(), [""; 0]);
    }

    /// The app may start from a git hook, whose variables name another repository: this test runs itself that way.
    #[test]
    fn the_repository_of_the_app_s_environment_is_not_used() {
        use crate::pull_requests::{Connection, System, Tool};

        const REPOSITORY: &str = "RSCODE_TEST_INHERITED_REPOSITORY";
        if let Some(root) = std::env::var_os(REPOSITORY).map(PathBuf::from) {
            let git = GitRunner::new("git", &root, Arc::default());
            let args = ["config", "--get", "test.name"];
            assert_eq!(git.text(&GitCommand::query(args)).as_deref(), Ok("own"));
            assert!(git.text(&GitCommand::new(["hash-object", "-w", "--stdin"]).input("x")).is_ok());
            let tool = |args| System.run(&Tool { program: "git", args, directory: Some(&root), env: &[], input: "", timeout: None });
            assert_eq!(tool(&args), Ok(b"own\n".to_vec()));
            assert_eq!(tool(&["cat-file", "-p", "587be6b4c3f93f93c489c0111bba5596147a26cb"]), Ok(b"x\n".to_vec()));
            return;
        }
        let (own, other) = (Folder::new("own"), Folder::new("other"));
        for (dir, name) in [(&own, "own"), (&other, "other")] {
            dir.git().run(&GitCommand::new(["init", "-q"])).unwrap();
            dir.git().run(&GitCommand::new(["config", "test.name", name])).unwrap();
        }
        own.git().run(&GitCommand::new(["hash-object", "-w", "--stdin"]).input("x\n")).unwrap();
        let mut test = Command::new(std::env::current_exe().unwrap());
        test.args(["--exact", "git_command::tests::the_repository_of_the_app_s_environment_is_not_used"])
            .env(REPOSITORY, &own.0)
            .env("GIT_DIR", other.0.join(".git"))
            .env("GIT_OBJECT_DIRECTORY", other.0.join(".git/objects"))
            .env("GIT_CONFIG_COUNT", "1")
            .env("GIT_CONFIG_KEY_0", "test.name")
            .env("GIT_CONFIG_VALUE_0", "count")
            .env("GIT_CONFIG_PARAMETERS", "'test.name'='parameters'");
        let output = test.output().unwrap();
        let printed = String::from_utf8_lossy(&output.stdout);
        assert!(output.status.success() && printed.contains("1 passed"), "{printed}{}", String::from_utf8_lossy(&output.stderr));
    }

    /// `sh -m` gives a background job its own process group, so no signal to git's reaches it.
    #[cfg(unix)]
    #[test]
    fn a_child_that_holds_the_pipe_does_not_hold_the_call() {
        use crate::pull_requests::{Connection, System, Tool};

        let dir = Folder::new("holds");
        let started = Instant::now();
        let finished = "finished, but a program it started still holds its output, which may be incomplete.";
        let script = ["-mc", "sleep 30 & echo out"];
        assert_eq!(shell(&dir).run(&GitCommand::query(script)), Err(GitError { code: None, message: format!("git {finished}") }));
        assert_eq!(shell(&dir).run(&GitCommand::new(script)), Err(GitError { code: None, message: format!("git {finished}") }), "without a timeout too");
        let tool = |args, timeout| System.run(&Tool { program: "sh", args, directory: None, env: &[], input: "", timeout });
        assert_eq!(tool(&script, None), Err(format!("sh {finished}")));
        // A failure keeps its own message, after dash's own warning that `-m` has no terminal.
        let error = shell(&dir).run(&GitCommand::new(["-mc", "sleep 30 & echo no >&2; exit 3"])).unwrap_err();
        assert_eq!((error.code, error.message.lines().last()), (Some(3), Some("no")), "{error:?}");

        let script = ["-mc", "sleep 30 & wait"];
        let short = Some(Duration::from_millis(100));
        assert_eq!(shell(&dir).run(&GitCommand { timeout: short, ..GitCommand::new(script) }).unwrap_err().message, "git took too long.");
        assert_eq!(tool(&script, short), Err("sh took too long.".into()));
        assert!(started.elapsed() < Duration::from_secs(20), "{:?}", started.elapsed());
    }

    /// The children get a signal they can clean up after, then one they cannot ignore.
    #[cfg(unix)]
    #[test]
    fn a_timeout_ends_the_children_too() {
        let dir = Folder::new("children");
        let run = |script: &str| shell(&dir).run(&GitCommand { timeout: Some(Duration::from_millis(500)), ..GitCommand::new(["-c", script]) }).unwrap_err().message;
        assert_eq!(run("touch index.lock; trap 'rm index.lock; exit' TERM; sleep 30 & wait"), "git took too long.");
        assert!(!dir.0.join("index.lock").exists());
        assert_eq!(run("trap '' TERM; sh -c 'echo $$ > pid; sleep 30; :' & wait"), "git took too long.");
        let pid = std::fs::read_to_string(dir.0.join("pid")).unwrap();
        let alive = || Command::new("kill").args(["-0", pid.trim()]).stderr(Stdio::null()).status().unwrap().success();
        // Its new parent reaps it a moment later.
        let deadline = Instant::now() + Duration::from_secs(10);
        while alive() && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(10));
        }
        assert!(!alive());
    }

    #[cfg(unix)]
    #[test]
    fn output_over_the_limit_is_an_error() {
        let dir = Folder::new("limit");
        let message = |command: GitCommand| shell(&dir).run(&command.limit(1000)).map_err(|error| error.message);
        assert_eq!(message(GitCommand::query(["-c", "printf %01000d 0"])).map(|output| output.len()), Ok(1000));
        assert_eq!(message(GitCommand::query(["-c", "while :; do echo endless; done"])), Err("git printed more than 1000 bytes.".into()));
        // A command that writes is not cut short.
        assert_eq!(message(GitCommand::new(["-c", "printf %0300000d 0; touch written"])), Err("git printed more than 1000 bytes.".into()));
        assert!(dir.0.join("written").exists());
    }

    #[test]
    fn a_url_at_the_console_s_limit_shows_no_credentials() {
        let url = "https://me:secretsecret@host/a.git";
        for before in LOG_OUTPUT - url.len()..LOG_OUTPUT + 2 {
            let stdout = format!("{} {url} and more\n", "x".repeat(before));
            let output = console_output("", stdout.as_bytes());
            assert!(!output.contains("secret") && !output.contains("me:"), "{before}: {}", &output[output.len() - 60..]);
            assert!(output.ends_with('\u{2026}') && output.len() <= LOG_OUTPUT + 3);
        }
    }

    #[test]
    fn credentials_in_urls_are_removed() {
        assert_eq!(without_credentials("to 'https://me:secret@host/a.git' and ssh://git@host/b"), "to 'https://host/a.git' and ssh://host/b");
        assert_eq!(without_credentials("https://host/a@b"), "https://host/a@b");
    }
}
