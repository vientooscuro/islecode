//! One chat turn on a worker thread. The prompt goes only to stdin, never to argv or a shell.
use std::{
    borrow::Cow,
    io::{BufRead, BufReader, Read, Write},
    path::PathBuf,
    process::{Child, Command, Stdio},
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
        mpsc,
    },
    thread,
    time::{Duration, Instant},
};

use serde_json::Value;

mod media;
pub(super) use media::ImageAttachment;
mod capabilities;
pub(super) use capabilities::provider_status;
mod data;
pub(super) use data::{DataRequest, Edited, Input, Presentation, Project, Query, Source, ViewKind, check as check_query, code_pattern, hidden, nested_words};
mod sql;
pub(super) use sql::{Line as QueryLine, lines as query_lines};
mod step;
pub(super) use step::{Finished, Outcome as StepOutcome, Step, StepKind, Usage, patch};
mod steps;
mod free;
mod failure;
mod found;
pub(super) use found::{Found, join as join_servers, look, usual_servers};
mod host;
pub(super) use host::{HostCall, HostReply, HostTool, Plan, Question};
#[cfg(unix)]
mod reads;
mod catalog;
mod cursor;
mod local;
pub(super) use local::{Server, servers};
pub(super) use catalog::{Generation, Model, model_name, models, valid_effort};
#[cfg(unix)]
mod tools;
#[cfg(unix)]
pub(super) use tools::read_attachment;

pub(super) struct Request {
    pub provider: Provider,
    pub cli: Cli,
    pub images: Vec<ImageAttachment>,
    pub autonomous: bool,
    pub prompt: String,
    pub model: Option<String>,
    /// How long the model thinks, one of the levels its catalog names.
    pub effort: Option<String>,
    pub resume: Option<String>,
    pub resume_origin: Option<Origin>,
    pub persist: bool,
    pub shared_root: Option<PathBuf>,
    pub worktree: Option<PathBuf>,
    pub session_key: String,
    pub replay: Option<String>,
    /// The connected databases whose actions this request offers.
    pub sources: Vec<Source>,
    /// A database project, whose chats can also open, save and propose changes.
    pub project: Option<Project>,
    pub tools: Tools,
}

pub(super) enum Event {
    CliOrigin(Origin),
    NewScratch(String),
    SharedId(String),
    Text(String),
    /// The answer so far is void: the provider gives it anew.
    Restart,
    Status(String),
    /// The provider starts its next answer: what came before has ended.
    Round,
    Thinking {
        text: String,
        tokens: u64,
    },
    Step(Step),
    /// The end of the last step.
    StepDone(Finished),
    Approval {
        step: Step,
        read_only: bool,
        title: String,
        detail: String,
        reply: mpsc::Sender<bool>,
    },
    /// The workbench answers with the text the provider reads. Dropping the sender dismisses the request.
    Data {
        request: DataRequest,
        reply: mpsc::Sender<String>,
    },
    /// An action the window runs. Dropping the sender refuses it.
    Host {
        call: HostCall,
        reply: mpsc::Sender<HostReply>,
    },
    Usage(Usage),
    Model(String),
    /// The next step may write to the worktree. The handler runs before the write does.
    Writing,
    Checkpoint(super::agent_checkpoints::TurnRef),
}

#[derive(Copy, Clone, Eq, PartialEq, Debug, serde::Serialize, serde::Deserialize)]
pub(super) enum Provider {
    Codex,
    Claude,
    Cursor,
    /// Models on the servers of the user's settings, without a CLI.
    Local,
}

const MAX_LINE: usize = 2 * 1024 * 1024;
const MAX_REPLY: usize = 512 * 1024;
const MAX_PROMPT: usize = 1024 * 1024;
const MAX_THOUGHT: usize = 256 * 1024;
const TIMEOUT: Duration = Duration::from_secs(600);

#[derive(Clone, Default, PartialEq, Eq)]
pub(super) struct Cli {
    // Only the running extension registry supplies this directory. Never
    // accept a binary path from settings, a request or workspace storage.
    pub extension: Option<PathBuf>,
    pub profile: Option<PathBuf>,
    pub prefer_extension: bool,
    pub approved_location: bool,
    /// The servers of the user's settings, for local models.
    pub servers: Vec<Server>,
}

// Only an origin label may be restored. The executable is always resolved afresh
// for the request and never taken from the transcript.
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub(super) enum Origin {
    Standalone(usize),
    Extension(String),
}

impl Cli {
    fn gallery_install(&self, provider: Provider) -> bool {
        let Some(folder) = self.extension.as_deref() else { return false };
        let Some(parent) = folder.parent() else { return false };
        let Some(name) = folder.file_name().and_then(|n| n.to_str()) else {
            return false;
        };
        let default = parent.join("extensions.json");
        let profile = self.profile.as_ref().unwrap_or(&default);
        let check = |path: &PathBuf, shared: bool| -> Option<bool> {
            let mut bytes = Vec::new();
            std::fs::File::open(path).ok()?.take(8 * 1024 * 1024).read_to_end(&mut bytes).ok()?;
            let entries = serde_json::from_slice::<Vec<Value>>(&bytes).ok()?;
            let entry = entries.iter().find(|entry| {
                entry["identifier"]["id"]
                    .as_str()
                    .is_some_and(|id| id.eq_ignore_ascii_case(provider.extension_id()))
                    && entry["relativeLocation"] == name
            })?;
            let receipt = &entry["metadata"];
            Some(
                (!shared || receipt["isApplicationScoped"] == true || receipt["isBuiltin"] == true)
                    && receipt["source"] == "gallery"
                    && ["id", "publisherId"]
                        .iter()
                        .all(|key| receipt[*key].as_str().is_some_and(|value| !value.is_empty())),
            )
        };
        check(profile, false)
            .or_else(|| (profile != &default).then(|| check(&default, true)).flatten())
            .unwrap_or(false)
    }
}

/// A folder of the project that a chat may read.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct Folder {
    pub name: String,
    pub path: PathBuf,
}

/// What IsleCode runs for a chat besides its worktree and data sources.
#[derive(Clone, Default)]
pub(super) struct Tools {
    pub folders: Vec<Folder>,
    pub rg: PathBuf,
    pub host: Vec<HostTool>,
    /// The names `ask` takes.
    pub helpers: Vec<&'static str>,
}

impl Tools {
    fn is_empty(&self) -> bool {
        self.folders.is_empty() && self.host.is_empty()
    }
}

impl Request {
    /// The provider answers with schema actions that IsleCode runs.
    fn structured(&self) -> bool {
        self.worktree.is_some() || !self.sources.is_empty()
    }

    /// Without a chat of the provider the question takes the conversation along.
    fn prepare_unkept(&mut self) -> Result<(), String> {
        if self.provider.keeps_chats() {
            return Ok(());
        }
        if self.shared_root.is_some() {
            return Err("This provider keeps no chats to share.".into());
        }
        self.persist = false;
        self.resume_origin = None;
        self.effort = None;
        if self.resume.take().is_some() {
            self.prompt = self.replay.take().ok_or("Cannot continue without local context.")?;
        }
        Ok(())
    }

    fn prepare_shared(&mut self) -> Result<(), String> {
        if let Some(root) = &self.shared_root {
            if !root.is_absolute() || !root.is_dir() || self.structured() || self.autonomous {
                return Err("Shared chats require a local project without worktree tools or data sources.".into());
            }
            self.persist = true;
            self.replay = None;
        }
        Ok(())
    }

    fn bind_origin(&mut self, origin: &Origin) -> Result<(), String> {
        if self.shared_root.is_none() && self.resume.is_some() && self.resume_origin.as_ref() != Some(origin) {
            self.resume = None;
            self.prompt = self.replay.take().ok_or("Cannot reconnect without local context.")?;
        }
        Ok(())
    }
}

impl Provider {
    /// The provider keeps a chat, so that the next question can go on from its ID.
    pub(super) fn keeps_chats(self) -> bool {
        !matches!(self, Self::Cursor | Self::Local)
    }

    /// The provider takes a level of reasoning. Cursor's is a part of the model, and a server has its own.
    pub(super) fn takes_effort(self) -> bool {
        !matches!(self, Self::Cursor | Self::Local)
    }

    pub(super) fn extension_id(self) -> &'static str {
        match self {
            Self::Codex => "openai.chatgpt",
            Self::Claude => "anthropic.claude-code",
            // They have no extension, and none has an empty ID.
            Self::Cursor | Self::Local => "",
        }
    }

    fn bundled(self, cli: &Cli) -> Option<(PathBuf, Origin)> {
        let dir = cli.extension.as_ref()?;
        let relative = match self {
            Self::Codex if cfg!(all(target_os = "macos", target_arch = "aarch64")) => "bin/macos-aarch64/codex",
            Self::Codex if cfg!(all(target_os = "macos", target_arch = "x86_64")) => "bin/macos-x86_64/codex",
            Self::Claude if cfg!(target_os = "macos") => "resources/native-binary/claude",
            _ => return None,
        };
        if !dir.is_absolute() || !dir.file_name()?.to_str()?.starts_with(&format!("{}-", self.extension_id())) {
            return None;
        }
        let file = dir.join(relative);
        if file.canonicalize().ok()? != file || !file.is_file() {
            return None;
        }
        if !(cli.prefer_extension && cli.approved_location) && !cli.gallery_install(self) {
            return None;
        }
        Some((file, Origin::Extension(dir.file_name()?.to_str()?.to_owned())))
    }

    fn executable(self, cli: &Cli) -> Result<(PathBuf, Origin), String> {
        if cli.prefer_extension {
            return self
                .bundled(cli)
                .ok_or_else(|| "Extension CLI unavailable. Enable the extension or reselect its CLI in Manage Chat.".into());
        }
        let name = match self {
            Self::Codex => "codex",
            Self::Claude => "claude",
            Self::Cursor => "cursor-agent",
            Self::Local => return local::curl().map(|path| (path, Origin::Standalone(0))).ok_or_else(|| "curl not found.".into()),
        };
        // GUI launches on macOS often lack Homebrew and the user's local bin directory on PATH.
        let mut dirs = Vec::new();
        if let Some(home) = crate::home_dir().filter(|dir| dir.is_absolute()) {
            dirs.push(home.join(".local/bin"));
            #[cfg(windows)]
            dirs.push(home.join("AppData/Local/Microsoft/WinGet/Links"));
        }
        #[cfg(unix)]
        dirs.extend(["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"].map(PathBuf::from));
        dirs.iter()
            .map(|dir| dir.join(format!("{name}{}", std::env::consts::EXE_SUFFIX)))
            .enumerate()
            .find_map(|(slot, path)| path.canonicalize().ok().filter(|p| p.is_file()).map(|file| (file, Origin::Standalone(slot))))
            .or_else(|| self.bundled(cli))
            .ok_or_else(|| match self {
                Self::Cursor => "Cursor CLI not found. Install cursor-agent in ~/.local/bin.".into(),
                _ if cli.extension.is_some() => format!("{self:?} CLI not found. Install {name} in ~/.local/bin or choose Use Extension CLI in Manage Chat."),
                _ => format!("{self:?} CLI not found. Install {name} in ~/.local/bin. The one inside of an extension answers in chats only."),
            })
    }
}

fn cli_command(binary: &std::path::Path) -> Command {
    let mut command = Command::new(binary);
    command.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null());
    #[cfg(unix)]
    std::os::unix::process::CommandExt::process_group(&mut command, 0);
    exthost::hide_console(&mut command);
    command
}

struct Scratch(PathBuf);

impl Scratch {
    fn new(session_key: &str) -> Result<Self, String> {
        Self::create(session_key).map_err(|e| e.to_string())
    }

    fn for_request(request: &mut Request, emit: &mut impl FnMut(Event)) -> Result<Self, String> {
        match Self::create(&request.session_key) {
            Ok(scratch) => return Ok(scratch),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => (),
            Err(e) => return Err(e.to_string()),
        }
        // A stale directory or a concurrent request owns this key. Never inspect its contents.
        let mut nonce = [0; 16];
        getrandom::fill(&mut nonce).map_err(|e| e.to_string())?;
        let key = format!("{:032x}", u128::from_ne_bytes(nonce));
        let scratch = Self::new(&key)?;
        // Shared sessions are identified by the project cwd. A fresh staging directory is invisible to the chat.
        if request.shared_root.is_some() {
            return Ok(scratch);
        }
        if request.resume.take().is_some() {
            request.prompt = request.replay.take().ok_or("Cannot restart this chat without local context.")?;
        }
        request.session_key = key.clone();
        emit(Event::NewScratch(key));
        Ok(scratch)
    }

    fn create(session_key: &str) -> std::io::Result<Self> {
        if session_key.len() != 32 || !session_key.bytes().all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c)) {
            return Err(std::io::Error::new(std::io::ErrorKind::InvalidInput, "Invalid local session key."));
        }
        // Recreate the same empty cwd for Claude resume. Never reuse or delete an existing directory.
        let path = std::env::temp_dir().join(format!("islecode-chat-{session_key}"));
        let mut builder = std::fs::DirBuilder::new();
        #[cfg(unix)]
        std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
        builder.create(&path)?;
        Ok(Self(path))
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(self.0.join("response.json"));
        let _ = std::fs::remove_dir(&self.0);
    }
}

struct Running(Child, bool);

impl Drop for Running {
    fn drop(&mut self) {
        if !self.1 {
            crate::git_command::stop_process_group(&mut self.0);
        }
    }
}

fn valid_model_name(name: &str) -> bool {
    !name.is_empty() && name.len() <= 128 && name.bytes().all(|b| b.is_ascii_alphanumeric() || b"._-:/[]@".contains(&b))
}

pub(super) fn valid_model(model: &str) -> bool {
    model.starts_with(|c: char| c.is_ascii_alphanumeric()) && valid_model_name(model)
}

pub(super) fn valid_model_for(provider: Provider, id: &str) -> bool {
    if provider == Provider::Local {
        // The endpoint prefix is internal and does not count toward the API model name limit.
        return id.split_once('/').is_some_and(|(endpoint, name)| {
            endpoint.len() == 32 && endpoint.bytes().all(|b| b.is_ascii_hexdigit()) && valid_model_name(name)
        });
    }
    // Cursor takes parameters: `model[effort=high,fast=false]`.
    valid_model(id) || (provider == Provider::Cursor && valid_model(&id.replace(['=', ','], "-")))
}

pub(super) fn valid_id(id: &str) -> bool {
    id.len() == 36
        && id
            .bytes()
            .enumerate()
            .all(|(i, c)| if matches!(i, 8 | 13 | 18 | 23) { c == b'-' } else { c.is_ascii_hexdigit() })
}

struct Launch<'a> {
    media: media::Media,
    /// Cursor's configuration, for the steps of one request.
    cursor: Option<cursor::Home>,
    /// The server of a local model, and its name there.
    server: Option<(Server, String)>,
    request: &'a Request,
    scratch: &'a Scratch,
    binary: PathBuf,
    modified: std::time::SystemTime,
    /// Moves on while the window works or asks, so the limit counts the agent's own time.
    started: std::cell::Cell<Instant>,
    host: host::Used,
}

fn command(launch: &Launch<'_>, resume: Option<&str>, images: bool) -> Result<Command, String> {
    let request = launch.request;
    let scratch = launch.scratch;
    if launch.binary.metadata().and_then(|m| m.modified()).ok() != Some(launch.modified) {
        return Err("The CLI changed during this request. Reconnect to continue.".into());
    }
    let mut cmd = cli_command(&launch.binary);
    cmd.stderr(Stdio::piped());
    cmd.current_dir(request.shared_root.as_ref().unwrap_or(&scratch.0));
    let schema = scratch.0.join("response.json");
    match request.provider {
        Provider::Codex => {
            cmd.args([
                "exec",
                "--ignore-user-config",
                "--ignore-rules",
                "--sandbox",
                "read-only",
                "--skip-git-repo-check",
                "--json",
                "-c",
                "web_search=\"disabled\"",
                "-c",
                "model_reasoning_summary=\"auto\"",
            ]);
            if let Some(effort) = &request.effort {
                cmd.arg("-c").arg(format!("model_reasoning_effort=\"{effort}\""));
            }
            for feature in [
                "hooks",
                "shell_tool",
                "apps",
                "plugins",
                "browser_use",
                "image_generation",
                "view_image",
                "unified_exec",
            ] {
                cmd.args(["--disable", feature]);
            }
            if !request.persist {
                cmd.arg("--ephemeral");
            }
            if request.structured() {
                cmd.arg("--output-schema").arg(&schema);
            }
            if let Some(model) = &request.model {
                cmd.args(["--model", model]);
            }
            // Imported threads may have allowed delegation in the native client.
            if request.shared_root.is_some() {
                cmd.args(["--disable", "multi_agent", "--disable", "multi_agent_v2"]);
            }
            if let Some(id) = resume {
                cmd.args(["resume", id]);
            } else {
                cmd.arg("--no-subagents");
            }
            if images {
                launch.media.path_args(&mut cmd, request.persist);
                cmd.arg("--");
            }
            cmd.arg("-");
        }
        Provider::Claude => {
            cmd.args([
                "-p",
                "--safe-mode",
                "--restricted",
                "--tools",
                "",
                "--disable-slash-commands",
                "--strict-mcp-config",
                "--permission-mode",
                "dontAsk",
                "--output-format",
                "stream-json",
                "--verbose",
                "--include-partial-messages",
                // A setting and not `--thinking-display`: an older CLI skips a key it does not know and refuses such a flag.
                "--settings",
                r#"{"showThinkingSummaries":true}"#,
            ]);
            if let Some(effort) = &request.effort {
                cmd.args(["--effort", effort]);
            }
            if images {
                cmd.args(["--input-format", "stream-json"]);
            }
            if !request.persist {
                cmd.arg("--no-session-persistence");
            }
            if let Some(id) = resume {
                cmd.args(["--resume", id]);
            }
            if let Some(model) = &request.model {
                cmd.args(["--model", model]);
            }
            if request.structured() {
                cmd.args(["--json-schema", &response_schema(request)]);
            }
        }
        Provider::Cursor => {
            launch.cursor.as_ref().ok_or("Missing Cursor configuration.")?.chat_args(&mut cmd, request.model.as_deref());
            if images {
                launch.media.path_args(&mut cmd, request.persist);
            }
        }
        Provider::Local => return Err("Local models have no CLI.".into()),
    }
    Ok(cmd)
}

/// The prompt for a provider without a flag for its tools or for the form of its reply.
fn unaided(prompt: &str, request: &Request) -> String {
    if request.structured() {
        return format!(
            "You have no tools of your own here. IsleCode runs one action for each reply. Reply with exactly one JSON object and no other text. It must match this JSON Schema:\n{}\n\n{prompt}",
            response_schema(request)
        );
    }
    if !request.tools.is_empty() {
        return format!("You have no tools of your own here. Do not call any: IsleCode runs the actions this message names.\n\n{prompt}");
    }
    format!("You have no tools here. Do not call any. Answer from this message alone.\n\n{prompt}")
}

/// The action of a reply that may stand in a code fence or between words. A reply with two different ones stays as it is
/// and is refused: one of them may be a quote from a file.
fn json_reply(reply: &str) -> &str {
    let mut action: Option<(&str, Value)> = None;
    let mut at = 0;
    while let Some(start) = reply[at..].find('{').map(|found| at + found) {
        let mut values = serde_json::Deserializer::from_str(&reply[start..]).into_iter::<Value>();
        let Some(Ok(value)) = values.next() else {
            at = start + 1;
            continue;
        };
        at = start + values.byte_offset();
        if value["action"].is_string() {
            match &action {
                Some((_, first)) if *first != value => return reply,
                Some(_) => {}
                None => action = Some((&reply[start..at], value)),
            }
        }
    }
    action.map_or(reply, |(text, _)| text)
}

fn response_schema(request: &Request) -> String {
    let mut actions = Vec::new();
    if request.worktree.is_some() {
        actions.extend(["list", "read", "search", "edit", "create"]);
        if request.autonomous {
            actions.push("shell");
        }
    }
    if !request.sources.is_empty() {
        actions.extend(["tables", "describe", "query", "explain", "combine"]);
        if request.project.is_some() {
            actions.extend(data::project_actions(&request.sources));
        }
    }
    if request.worktree.is_none() && !request.tools.folders.is_empty() {
        actions.extend(["list", "read", "search"]);
    }
    actions.extend(request.tools.host.iter().map(|tool| tool.name()));
    actions.push("answer");
    let text = serde_json::json!({ "type": "string" });
    serde_json::json!({
        "type": "object",
        "properties": { "action": { "type": "string", "enum": actions }, "path": text, "text": text, "replacement": text },
        "required": ["action", "path", "text", "replacement"],
        "additionalProperties": false
    })
    .to_string()
}

struct Turn {
    reply: String,
    session: Option<String>,
    usage: Usage,
}

/// Feeds the child and gives its lines. Neither pipe may block cancellation, including when a CLI stalls before consuming stdin.
fn lines(child: &mut Running, prompt: String, max: usize) -> Result<mpsc::Receiver<Result<String, &'static str>>, String> {
    let mut input = child.0.stdin.take().unwrap();
    let output = child.0.stdout.take().unwrap();
    let (tx, rx) = mpsc::sync_channel(8);
    let errors = tx.clone();
    thread::Builder::new()
        .spawn(move || {
            if input.write_all(prompt.as_bytes()).is_err() {
                let _ = errors.send(Err("Could not deliver the prompt. Check the installed CLI version."));
            }
        })
        .map_err(|e| e.to_string())?;
    thread::Builder::new()
        .spawn(move || {
            let mut reader = BufReader::new(output);
            loop {
                let mut line = String::new();
                match reader.by_ref().take(max as u64 + 1).read_line(&mut line) {
                    Ok(0) => break,
                    Ok(_) if line.len() <= max => {
                        if tx.send(Ok(line)).is_err() {
                            break;
                        }
                    }
                    _ => {
                        let _ = tx.send(Err("Invalid or oversized CLI event"));
                        break;
                    }
                }
            }
        })
        .map_err(|e| e.to_string())?;
    Ok(rx)
}

fn turn(launch: &Launch<'_>, prompt: String, resume: Option<&str>, cancel: &AtomicBool, emit: &mut impl FnMut(Event)) -> Result<Turn, String> {
    if prompt.len() > MAX_PROMPT {
        return Err("Prompt exceeds 1 MiB. Start a new chat or shorten the selection.".into());
    }
    if cancel.load(Ordering::Relaxed) {
        return Err("Stopped".into());
    }
    let request = launch.request;
    let provider = request.provider;
    if provider == Provider::Local {
        return local::turn(launch, prompt, cancel, emit);
    }
    let images = launch.media.include(request);
    let prompt = if images && provider == Provider::Claude {
        media::claude_stdin(&prompt, &launch.media.images(request))
    } else if provider == Provider::Cursor {
        unaided(&prompt, request)
    } else {
        prompt
    };
    let mut child = Running(
        command(launch, resume, images)?
            .spawn()
            .map_err(|e| format!("Could not start {provider:?}: {e}"))?,
        false,
    );
    launch.media.done(request);
    emit(Event::Round);
    emit(Event::Status("Waiting for response…".into()));
    if cancel.load(Ordering::Acquire) {
        return Err("Stopped".into());
    }
    let errors = cursor::Errors::of(&mut child.0);
    // Cursor repeats the prompt as one line of JSON, longer by its escapes.
    let rx = lines(&mut child, prompt, if provider == Provider::Cursor { 4 * MAX_LINE } else { MAX_LINE })?;
    let mut stream = cursor::Stream::default();
    let structured = request.structured();
    let mut turn = Turn {
        reply: String::new(),
        session: None,
        usage: Usage::default(),
    };
    let mut completed = false;
    let mut bytes = 0;
    let mut thought = 0;
    let tick = Duration::from_millis(50);
    // The last reason is the final one: Codex names each failed attempt.
    let mut reason = None;
    let failed = |reason: Option<String>| {
        let name = failure::name(provider);
        let printed = || match provider {
            Provider::Cursor => errors.as_ref().and_then(cursor::Errors::message),
            _ => errors.as_ref().and_then(cursor::Errors::text).and_then(|text| failure::printed(&text)).map(|text| format!("{name}: {text}")),
        };
        reason.map(|text| format!("{name}: {text}")).or_else(printed).unwrap_or_else(|| format!("{name} ended without an answer. Provider Status in the chat's menu checks the CLI and the sign-in."))
    };
    loop {
        if cancel.load(Ordering::Relaxed) {
            return Err("Stopped".into());
        }
        if launch.started.get().elapsed() > TIMEOUT {
            return Err(format!("{provider:?} request timed out."));
        }
        match rx.recv_timeout(tick) {
            Ok(line) => {
                // Cursor's CLI may end before it reads a long prompt, and says why.
                let line = line.map_err(|error| errors.as_ref().and_then(cursor::Errors::message).unwrap_or_else(|| error.into()))?;
                if line.trim().is_empty() {
                    continue;
                }
                let event: Value = serde_json::from_str(&line).map_err(|_| format!("Unexpected {provider:?} CLI output."))?;
                let kind = event["type"].as_str().unwrap_or_default();
                if let Some(text) = failure::said(provider, &event) {
                    reason = Some(text);
                }
                let init = request.shared_root.is_some()
                    && provider == Provider::Claude
                    && kind == "system"
                    && event["subtype"] == "init"
                    && event["session_id"].is_string();
                if init || (provider == Provider::Codex && kind == "thread.started") || (provider == Provider::Claude && kind == "result") {
                    let id = event[if provider == Provider::Codex { "thread_id" } else { "session_id" }]
                        .as_str()
                        .filter(|id| valid_id(id))
                        .ok_or_else(|| failed(reason.take()))?;
                    if resume.is_some_and(|old| old != id) || turn.session.as_deref().is_some_and(|old| old != id) {
                        return Err("The provider resumed a different chat.".into());
                    }
                    if request.shared_root.is_some() && turn.session.is_none() {
                        emit(Event::SharedId(id.into()));
                    }
                    turn.session = Some(id.into());
                }
                if provider == Provider::Cursor {
                    cursor::check_tool(&event)?;
                    if stream.restarts(&event) {
                        bytes = 0;
                        turn.reply.clear();
                        emit(Event::Restart);
                    }
                }
                if provider != Provider::Codex
                    && kind == "system"
                    && event["subtype"] == "init"
                    && let Some(model) = event["model"].as_str()
                {
                    emit(Event::Model(model.to_owned()));
                }
                if (provider == Provider::Codex && kind == "turn.completed") || (provider != Provider::Codex && kind == "result" && event["is_error"] == false)
                {
                    completed = true;
                    turn.usage = step::usage(provider, &event["usage"]);
                    if structured && provider == Provider::Claude {
                        turn.reply = event["structured_output"].to_string();
                        if turn.reply.len() > MAX_REPLY {
                            return Err("Oversized tool response.".into());
                        }
                    }
                    if structured && provider == Provider::Cursor {
                        turn.reply = json_reply(if turn.reply.is_empty() { event["result"].as_str().unwrap_or_default() } else { &turn.reply }).to_owned();
                    }
                }
                if let Some(part) = step::thinking(provider, &event) {
                    thought += part.text.len();
                    let text = if thought <= MAX_THOUGHT { part.text } else { "" };
                    emit(Event::Thinking {
                        text: text.to_owned(),
                        tokens: part.tokens,
                    });
                }
                let new = if provider == Provider::Cursor { stream.text(&event).map(Cow::Owned) } else { None };
                let text = match new {
                    Some(text) => Some(text),
                    None => delta(provider, &event, bytes > 0).map_err(|_| failed(reason.take()))?.map(Cow::Borrowed),
                };
                if let Some(text) = text.filter(|s| !s.is_empty()) {
                    bytes += text.len();
                    if bytes > MAX_REPLY {
                        return Err("Reply exceeds 512 KiB.".into());
                    }
                    if !structured {
                        let first = bytes == text.len();
                        if first {
                            emit(Event::Status("Receiving response…".into()));
                        }
                        // Codex sends whole messages, Claude Code parts of one.
                        let gap = if first || provider != Provider::Codex { "" } else { "\n\n" };
                        emit(Event::Text(format!("{gap}{text}")));
                    } else if provider == Provider::Codex {
                        turn.reply = text.into_owned();
                    } else if provider == Provider::Cursor && !completed {
                        turn.reply.push_str(&text);
                    }
                }
                // Cursor's CLI leaves a worker running for minutes. The drop of the child, not yet waited for, stops both.
                if completed && provider == Provider::Cursor {
                    let answered = if structured { !turn.reply.is_empty() } else { bytes > 0 };
                    return if answered { Ok(turn) } else { Err(failed(reason)) };
                }
            }
            Err(mpsc::RecvTimeoutError::Timeout) => (),
            Err(mpsc::RecvTimeoutError::Disconnected) if provider == Provider::Cursor => return Err(failed(reason)),
            Err(mpsc::RecvTimeoutError::Disconnected) => match child.0.try_wait().map_err(|e| e.to_string())? {
                Some(status) => {
                    child.1 = true;
                    return if status.success()
                        && completed
                        && (!request.persist || turn.session.is_some())
                        && (if structured { !turn.reply.is_empty() } else { bytes > 0 })
                    {
                        Ok(turn)
                    } else {
                        Err(failed(reason))
                    };
                }
                None => thread::sleep(tick),
            },
        }
    }
}

fn delta(provider: Provider, event: &Value, emitted: bool) -> Result<Option<&str>, ()> {
    match (provider, event["type"].as_str().unwrap_or_default()) {
        (Provider::Codex, "turn.failed") => Err(()),
        (Provider::Codex, "item.completed") if event["item"]["type"] == "agent_message" => Ok(event["item"]["text"].as_str()),
        (Provider::Claude, "stream_event") if event["event"]["delta"]["type"] == "text_delta" => Ok(event["event"]["delta"]["text"].as_str()),
        (Provider::Claude, "result") if event["is_error"] == true => Err(()),
        (Provider::Cursor, "result") if event["is_error"] == true => Err(()),
        (Provider::Cursor, "result") if !emitted => Ok(event["result"].as_str()),
        // Claude repeats the full response after streaming, but some models only supply this final result.
        (Provider::Claude, "result") if !emitted => Ok(event["result"].as_str()),
        _ => Ok(None),
    }
}

pub(super) fn run(mut request: Request, cancel: Arc<AtomicBool>, mut emit: impl FnMut(Event)) -> Result<Option<String>, String> {
    request.prepare_unkept()?;
    request.prepare_shared()?;
    if request.resume.as_ref().is_some_and(|id| !request.persist || !valid_id(id)) {
        return Err("Invalid provider session ID.".into());
    }
    if let Some(model) = &request.model {
        if !valid_model_for(request.provider, model) {
            return Err("Invalid model name.".into());
        }
        if request.provider != Provider::Local {
            emit(Event::Model(model.clone()));
        }
    }
    let server = match request.provider {
        Provider::Local => {
            let (server, model) = local::choose(&request.cli.servers, request.model.as_deref())?;
            emit(Event::Model(server.model_id(&model)));
            Some((server, model))
        }
        _ => None,
    };
    if request.effort.as_deref().is_some_and(|effort| !valid_effort(effort)) {
        return Err("Invalid reasoning effort.".into());
    }
    let (binary, origin) = request.provider.executable(&request.cli)?;
    request.bind_origin(&origin)?;
    emit(Event::CliOrigin(origin));
    let modified = binary.metadata().and_then(|m| m.modified()).map_err(|e| e.to_string())?;
    let scratch = Scratch::for_request(&mut request, &mut emit)?;
    let launch = Launch {
        media: media::Media::prepare(request.provider, &scratch, &request.images)?,
        cursor: (request.provider == Provider::Cursor).then(|| cursor::Home::new(&scratch)).transpose()?,
        server,
        request: &request,
        scratch: &scratch,
        binary,
        modified,
        started: std::cell::Cell::new(Instant::now()),
        host: Default::default(),
    };
    if request.structured() {
        return steps::run(&launch, &cancel, &mut emit);
    }
    // A provider's own chat keeps only what the user wrote.
    if !request.tools.is_empty() && request.shared_root.is_none() {
        return free::run(&launch, &cancel, &mut emit);
    }
    let result = turn(&launch, request.prompt.clone(), request.resume.as_deref(), &cancel, &mut emit)?;
    emit(Event::Usage(result.usage));
    Ok(result.session.filter(|_| request.persist))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_reply_gives_one_action_or_none() {
        let read = r#"{"action":"read","path":"a"}"#;
        assert_eq!(json_reply(&format!("Sure {{ok}}:\n```json\n{read}\n```")), read);
        assert_eq!(json_reply(&format!("{read}{read}")), read);
        for reply in [format!(r#"The file says {{"action":"shell","text":"x"}}. {read}"#), r#"{"quoted":{"action":"shell"}}"#.into(), "none".into()] {
            assert_eq!(json_reply(&reply), reply);
        }
        assert!(serde_json::from_str::<Value>(json_reply(&format!("{read} {}", read.replace("\"a\"", "\"b\"")))).is_err());
    }

    #[test]
    fn stale_scratch_replays_local_context_without_reusing_the_directory() {
        let key = format!("{:032x}", getrandom::u64().unwrap());
        let stale = Scratch::new(&key).unwrap();
        let marker = stale.0.join("response.json");
        std::fs::write(&marker, "untouched").unwrap();
        let mut request = Request {
            cli: Default::default(),
            images: Vec::new(),
            autonomous: false,
            resume_origin: None,
            provider: Provider::Claude,
            prompt: "latest".into(),
            resume: Some("12345678-1234-1234-1234-123456789abc".into()),
            persist: true,
            session_key: key,
            model: None,
            effort: None,
            shared_root: None,
            worktree: None,
            replay: Some("local context".into()),
            sources: Vec::new(),
            project: None,
            tools: Default::default(),
        };
        let mut rotated = None;
        let scratch = Scratch::for_request(&mut request, &mut |event| {
            if let Event::NewScratch(key) = event {
                rotated = Some(key)
            }
        })
        .unwrap();
        assert_ne!(scratch.0, stale.0);
        assert_eq!(rotated.as_ref(), Some(&request.session_key));
        assert_eq!(request.prompt, "local context");
        assert!(request.resume.is_none());
        assert_eq!(std::fs::read_to_string(marker).unwrap(), "untouched");
        request.session_key = "../invalid".into();
        assert!(Scratch::for_request(&mut request, &mut |_| panic!("invalid keys cannot rotate")).is_err());
    }

    #[test]
    fn gallery_source_requires_the_profile_receipt_for_this_installation() {
        let scratch = Scratch::new(&format!("{:032x}", getrandom::u64().unwrap())).unwrap();
        let profile = scratch.0.join("extensions.json");
        let cli = Cli {
            extension: Some(scratch.0.join("openai.chatgpt-test")),
            ..Default::default()
        };
        let mut entry = json!({"identifier":{"id":"openai.chatgpt"}, "relativeLocation":"openai.chatgpt-test",
            "metadata":{"source":"vsix", "id":"test", "publisherId":"test"}});
        let check = |entry: &Value| {
            std::fs::write(&profile, json!([entry]).to_string()).unwrap();
            cli.gallery_install(Provider::Codex)
        };
        assert!(!check(&entry));
        entry["metadata"]["source"] = json!("gallery");
        assert!(check(&entry));
        assert!(!cli.gallery_install(Provider::Claude));
        entry["relativeLocation"] = json!("openai.chatgpt-old");
        assert!(!check(&entry));
        std::fs::remove_file(profile).unwrap();
    }

    #[test]
    fn shared_resume_keeps_the_project_and_id_across_cli_and_scratch_changes() {
        let key = format!("{:032x}", getrandom::u64().unwrap());
        let project = Scratch::new(&key).unwrap();
        let id = "12345678-1234-1234-1234-123456789abc";
        for provider in [Provider::Codex, Provider::Claude] {
            let mut request = Request {
                provider,
                cli: Default::default(),
                images: Vec::new(),
                autonomous: false,
                prompt: "latest".into(),
                resume: Some(id.into()),
                resume_origin: Some(Origin::Standalone(0)),
                persist: false,
                session_key: key.clone(),
                model: None,
                effort: None,
                shared_root: Some(project.0.clone()),
                worktree: None,
                replay: Some("old messages".into()),
                sources: Vec::new(),
                project: None,
                tools: Default::default(),
            };
            request.prepare_shared().unwrap();
            request.bind_origin(&Origin::Extension("extension".into())).unwrap();
            let stage = Scratch::for_request(&mut request, &mut |_| panic!("must not reset chat")).unwrap();
            assert_ne!(stage.0, project.0);
            assert_eq!(request.prompt, "latest");
            assert!(request.persist && request.replay.is_none());
            assert_eq!(request.resume.as_deref(), Some(id));
            let binary = std::env::current_exe().unwrap();
            let launch = Launch {
                media: Default::default(),
                cursor: None,
                server: None,
                request: &request,
                scratch: &stage,
                modified: binary.metadata().unwrap().modified().unwrap(),
                binary,
                started: std::cell::Cell::new(Instant::now()),
                host: Default::default(),
            };
            let cmd = command(&launch, request.resume.as_deref(), false).unwrap();
            assert_eq!(cmd.get_current_dir(), Some(project.0.as_path()));
            let mut args = cmd.get_args();
            let flag = if provider == Provider::Claude { "--resume" } else { "resume" };
            assert!(args.any(|arg| arg == flag));
            assert_eq!(args.next(), Some(std::ffi::OsStr::new(id)));
            assert!(!cmd.get_args().any(|arg| arg == "--ephemeral" || arg == "--no-session-persistence"));
            request.worktree = Some(project.0.clone());
            assert!(request.prepare_shared().is_err());
        }
    }

    #[test]
    fn provider_resume_stays_on_its_original_cli() {
        let mut request = Request {
            cli: Default::default(),
            images: Vec::new(),
            autonomous: false,
            provider: Provider::Codex,
            prompt: "latest".into(),
            resume: Some("12345678-1234-1234-1234-123456789abc".into()),
            resume_origin: Some(Origin::Standalone(0)),
            persist: true,
            session_key: "unused".into(),
            model: None,
            effort: None,
            shared_root: None,
            worktree: None,
            replay: Some("local transcript".into()),
            sources: Vec::new(),
            project: None,
            tools: Default::default(),
        };
        request.bind_origin(&Origin::Standalone(0)).unwrap();
        assert!(request.resume.is_some());
        request.bind_origin(&Origin::Extension("openai.chatgpt-test".into())).unwrap();
        assert!(request.resume.is_none());
        assert_eq!(request.prompt, "local transcript");
    }

    #[test]
    fn resume_never_accepts_names_or_implicit_sessions() {
        assert!(valid_id("12345678-1234-1234-1234-123456789abc"));
        for name in ["--last", "latest", "12345678-1234-1234-1234-123456789abz"] {
            assert!(!valid_id(name));
        }
        assert!(!valid_model("--config"));
        assert!(valid_model("sonnet[1m]"));
    }

    #[test]
    fn codex_only_emits_completed_agent_messages() {
        let mut event = json!({"type":"item.started","item":{"type":"agent_message","text":"answer"}});
        assert_eq!(delta(Provider::Codex, &event, false), Ok(None));
        event["type"] = json!("item.completed");
        assert_eq!(delta(Provider::Codex, &event, false), Ok(Some("answer")));
        event["item"]["type"] = json!("reasoning");
        assert_eq!(delta(Provider::Codex, &event, false), Ok(None));
        assert!(delta(Provider::Codex, &json!({"type":"turn.failed"}), true).is_err());
    }

    #[test]
    fn claude_result_falls_back_without_repeating_streamed_text() {
        let event = json!({"type":"stream_event","event":{"delta":{"type":"text_delta","text":"hello"}}});
        assert_eq!(delta(Provider::Claude, &event, false), Ok(Some("hello")));
        let result = json!({"type":"result","result":"hello"});
        assert_eq!(delta(Provider::Claude, &result, true), Ok(None));
        assert_eq!(delta(Provider::Claude, &result, false), Ok(Some("hello")));
        assert!(delta(Provider::Claude, &json!({"type":"result","is_error":true,"result":"error"}), false).is_err());
    }
}

/// Cancel as soon as the real child has spawned, before delivering a prompt.
#[cfg(all(test, unix))]
#[test]
#[ignore = "requires both installed agent CLIs"]
fn live_cancellation_stops_both_provider_processes() {
    for provider in [Provider::Codex, Provider::Claude] {
        let key = exthost::main_thread_storage::generate_uuid().replace('-', "");
        let request = Request {
            cli: Default::default(),
            images: Vec::new(),
            autonomous: false,
            resume_origin: None,
            provider,
            session_key: key.clone(),
            model: None,
            effort: None,
            prompt: "unused".into(),
            persist: false,
            resume: None,
            replay: None,
            sources: Vec::new(),
            project: None,
            tools: Default::default(),
            shared_root: None,
            worktree: None,
        };
        let cancel = Arc::new(AtomicBool::new(false));
        let result = run(request, cancel.clone(), |event| {
            if matches!(event, Event::Status(_)) {
                cancel.store(true, Ordering::Release);
            }
        });
        assert!(cancel.load(Ordering::Acquire));
        assert_eq!(result.unwrap_err(), "Stopped");
        assert!(Scratch::new(&key).is_ok(), "cleanup after {provider:?} cancellation");
    }
}
