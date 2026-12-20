//! Runs git for the islands design's Commit and Git tool windows, and keeps the log its Console shows.
//! Blocking: call it on the background executor only.

use std::collections::VecDeque;
use std::fmt;
use std::io::{Read, Write};
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime};

/// The entries and the bytes of one entry's output that the Console keeps.
const LOG_ENTRIES: usize = 500;
const LOG_OUTPUT: usize = 16 * 1024;

/// One git call. Arguments never pass through a shell.
#[derive(Clone, Debug, Default)]
pub struct GitCommand {
    pub args: Vec<String>,
    /// Extra environment, such as `GIT_INDEX_FILE` or `GIT_SEQUENCE_EDITOR`.
    pub env: Vec<(String, String)>,
    pub input: Vec<u8>,
    /// Only for a command that changes nothing: killing one that writes can leave its lock files behind.
    pub timeout: Option<Duration>,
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
                Ok((stdout, stderr)) => (Some(0), without_credentials(&format!("{stderr}{}", String::from_utf8_lossy(&stdout[..stdout.len().min(LOG_OUTPUT)])))),
                Err(error) => (error.code, error.message.clone()),
            };
            let shown = std::iter::once("git").chain(command.args.iter().map(String::as_str)).map(quoted).collect::<Vec<_>>().join(" ");
            self.log.push(LogEntry { id: 0, time, root: self.root.clone(), command: without_credentials(&shown), output: shortened(output), code, elapsed: started.elapsed() });
        }
        result.map(|(stdout, _)| stdout)
    }

    /// `run` as text without the last line end.
    pub fn text(&self, command: &GitCommand) -> Result<String, GitError> {
        let output = self.run(command)?;
        Ok(String::from_utf8_lossy(&output).trim_end_matches(['\n', '\r']).to_owned())
    }

    fn spawn(&self, git: &GitCommand) -> Result<(Vec<u8>, String), GitError> {
        let failed = |message: String| GitError { code: None, message };
        let mut command = Command::new(&self.program);
        command.args(&git.args).current_dir(&self.root).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
        // The repository is `root`, whatever the app was started from (a git hook sets these).
        for name in ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"] {
            command.env_remove(name);
        }
        // Nothing may ask in a terminal that is not there, or open an editor; messages are parsed in English.
        for (name, value) in [("GIT_TERMINAL_PROMPT", "0"), ("GIT_ASKPASS", ""), ("SSH_ASKPASS", ""), ("SSH_ASKPASS_REQUIRE", "force"), ("GCM_INTERACTIVE", "never"), ("GIT_EDITOR", "true"), ("GIT_PAGER", "cat"), ("LC_ALL", "C.UTF-8")] {
            command.env(name, value);
        }
        if git.quiet {
            command.env("GIT_OPTIONAL_LOCKS", "0");
        }
        command.envs(git.env.iter().map(|(name, value)| (name, value)));
        exthost::hide_console(&mut command);
        let mut child = command.spawn().map_err(|error| failed(format!("{}: {error}", self.program)))?;
        let mut stdin = child.stdin.take().expect("piped");
        let (stdout, stderr) = (child.stdout.take().expect("piped"), child.stderr.take().expect("piped"));
        std::thread::scope(|scope| {
            // Its own thread: git may print before it has read all of its input.
            scope.spawn(move || drop(stdin.write_all(&git.input)));
            let stdout = scope.spawn(move || read_to_end(stdout));
            let stderr = scope.spawn(move || read_to_end(stderr));
            let status = match git.timeout {
                None => child.wait().map_err(|error| failed(error.to_string()))?,
                Some(timeout) => {
                    let deadline = Instant::now() + timeout;
                    loop {
                        match child.try_wait() {
                            Ok(Some(status)) => break status,
                            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(5)),
                            _ => {
                                let _ = child.kill();
                                let _ = child.wait();
                                return Err(failed("git took too long.".to_owned()));
                            }
                        }
                    }
                }
            };
            let stdout = stdout.join().unwrap_or_default();
            let stderr = String::from_utf8_lossy(&stderr.join().unwrap_or_default()).into_owned();
            if status.success() {
                return Ok((stdout, stderr));
            }
            // `git commit` and `git merge` explain some failures on stdout.
            let message = if stderr.trim().is_empty() { String::from_utf8_lossy(&stdout).into_owned() } else { stderr };
            Err(GitError { code: status.code(), message: without_credentials(message.trim()) })
        })
    }
}

fn read_to_end(mut pipe: impl Read) -> Vec<u8> {
    let mut bytes = Vec::new();
    let _ = pipe.read_to_end(&mut bytes);
    bytes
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

    #[test]
    fn credentials_in_urls_are_removed() {
        assert_eq!(without_credentials("to 'https://me:secret@host/a.git' and ssh://git@host/b"), "to 'https://host/a.git' and ssh://host/b");
        assert_eq!(without_credentials("https://host/a@b"), "https://host/a@b");
    }
}
