//! One provider log, followed by its offset. A log can hold hundreds of MiB of tool output, so a record is parsed into
//! the few fields the view needs and everything else is skipped without building a tree.
use super::super::{agent_chat::{log_title, open_log}, agent_runtime::Provider};
use chrono::TimeZone;
use serde::{
    Deserialize, Deserializer,
    de::{IgnoredAny, MapAccess, SeqAccess, Visitor},
};
use std::{
    borrow::Cow,
    collections::{BTreeMap, BTreeSet},
    fmt,
    io::{BufRead, BufReader, Read, Seek, SeekFrom},
    path::{Component, Path, PathBuf},
    sync::Arc,
};

const MAX_RECORD: u64 = 16 * 1024 * 1024;
/// A turn's silence longer than this counts as this much work: the laptop slept or an approval waited.
const MAX_GAP: i64 = 30 * 60;
const MAX_CALLS: usize = 64;
const MAX_DAY_FILES: usize = 5000;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(super) struct Tokens {
    /// Input the model read anew.
    pub input: u64,
    pub cache_write: u64,
    pub cached: u64,
    pub output: u64,
}

impl Tokens {
    pub fn add(&mut self, other: Tokens) {
        self.input += other.input;
        self.cache_write += other.cache_write;
        self.cached += other.cached;
        self.output += other.output;
    }

    /// What `self` counts beyond `before`, both running totals.
    fn since(self, before: Tokens) -> Tokens {
        Tokens {
            input: self.input.saturating_sub(before.input),
            cache_write: self.cache_write.saturating_sub(before.cache_write),
            cached: self.cached.saturating_sub(before.cached),
            output: self.output.saturating_sub(before.output),
        }
    }

    pub fn all_input(self) -> u64 {
        self.input + self.cache_write
    }

    pub fn is_empty(self) -> bool {
        self == Tokens::default()
    }
}

#[derive(Clone, Debug, Default, PartialEq)]
pub(super) struct Day {
    /// By model, for the prices.
    pub usage: BTreeMap<Arc<str>, Tokens>,
    /// Seconds the agent spent in turns.
    pub active: i64,
    pub files: BTreeSet<Arc<Path>>,
}

impl Day {
    pub fn tokens(&self) -> Tokens {
        self.usage.values().fold(Tokens::default(), |mut sum, tokens| {
            sum.add(*tokens);
            sum
        })
    }

    pub fn merge(&mut self, other: &Day) {
        for (model, tokens) in &other.usage {
            self.usage.entry(model.clone()).or_default().add(*tokens);
        }
        self.active += other.active;
        self.files.extend(other.files.iter().cloned());
    }
}

/// A tool call without a result.
#[derive(Clone, Debug, PartialEq)]
pub(super) struct Call {
    id: String,
    /// The tool and its target in a few words.
    pub step: String,
    pub since: i64,
    /// The log says that the tool runs.
    pub started: bool,
    /// The call is a question to the person.
    pub question: bool,
    /// The provider said that the call needs an approval.
    pub escalated: bool,
    file: Option<Arc<Path>>,
}

#[derive(Clone, Debug)]
pub(super) struct Log {
    pub provider: Provider,
    pub id: String,
    /// The session that started this one.
    pub parent: Option<String>,
    /// Where the session started, the folder it resumes in.
    pub start: PathBuf,
    /// The last folder inside the project it worked in.
    pub place: PathBuf,
    pub branch: Option<String>,
    pub model: Option<Arc<str>>,
    pub title: Option<String>,
    pub first: i64,
    pub last: i64,
    pub turn_started: i64,
    pub running: bool,
    pub interrupted: bool,
    /// The last answer ends with a question.
    pub asks: bool,
    pub calls: Vec<Call>,
    /// The person approves tools in this session, as far as the log tells.
    pub approves: bool,
    /// This log records when a tool starts, so a call without that record may wait for an approval.
    pub records_starts: bool,
    pub days: BTreeMap<i32, Day>,
}

impl Log {
    fn new(provider: Provider) -> Self {
        Log {
            provider,
            id: String::new(),
            parent: None,
            start: PathBuf::new(),
            place: PathBuf::new(),
            branch: None,
            model: None,
            title: None,
            first: 0,
            last: 0,
            turn_started: 0,
            running: false,
            interrupted: false,
            asks: false,
            calls: Vec::new(),
            approves: false,
            records_starts: false,
            days: BTreeMap::new(),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Progress {
    Done,
    /// The time ran out before the end.
    More,
    /// The log belongs to another project, or cannot be read.
    Foreign,
}

pub(super) struct Reader {
    pub path: PathBuf,
    offset: u64,
    /// Inside a record over the limit.
    skipping: bool,
    /// The last message ids with the usage counted for them: Claude Code repeats a message's usage on each of its blocks.
    counted: Vec<(String, Tokens)>,
    /// The running total Codex last wrote.
    total: Tokens,
    day: DayClock,
    pub log: Log,
}

impl Reader {
    /// `parent` is the session of a Claude Code subagent's log.
    pub fn new(provider: Provider, path: PathBuf, parent: Option<String>) -> Self {
        let mut log = Log::new(provider);
        if parent.is_some() {
            log.id = path.file_stem().map(|stem| stem.to_string_lossy().into_owned()).unwrap_or_default();
        }
        log.parent = parent;
        Reader { path, offset: 0, skipping: false, counted: Vec::new(), total: Tokens::default(), day: DayClock::default(), log }
    }

    /// Reads what was appended since the last call. The last line stays for the next call until its line end is written.
    pub fn read(&mut self, roots: &[PathBuf], line: &mut Vec<u8>, expired: &dyn Fn() -> bool) -> Progress {
        let Some(mut file) = open_log(&self.path) else { return Progress::Foreign };
        let Ok(size) = file.metadata().map(|meta| meta.len()) else { return Progress::Foreign };
        if size < self.offset {
            let parent = self.log.parent.take();
            *self = Reader::new(self.log.provider, std::mem::take(&mut self.path), parent);
        }
        if file.seek(SeekFrom::Start(self.offset)).is_err() {
            return Progress::Foreign;
        }
        let mut reader = BufReader::with_capacity(256 * 1024, file);
        let mut count = 0u32;
        loop {
            line.clear();
            let Ok(length) = (&mut reader).take(MAX_RECORD).read_until(b'\n', line) else { return Progress::Foreign };
            let ended = line.ends_with(b"\n");
            if !ended && (length as u64) < MAX_RECORD {
                return Progress::Done;
            }
            self.offset += length as u64;
            let whole = ended && !self.skipping;
            self.skipping = !ended;
            if whole && !self.accept(line, roots) {
                return Progress::Foreign;
            }
            count += 1;
            if (length > 64 * 1024 || count.is_multiple_of(64)) && expired() {
                return Progress::More;
            }
        }
    }

    /// Whether the log still belongs to the project.
    fn accept(&mut self, line: &[u8], roots: &[PathBuf]) -> bool {
        if irrelevant(self.log.provider, line) {
            return true;
        }
        match self.log.provider {
            Provider::Claude => serde_json::from_slice(line).map_or(true, |row| self.claude(row, roots)),
            Provider::Codex => serde_json::from_slice(line).map_or(true, |row| self.codex(row, roots)),
            Provider::Cursor | Provider::Local => true,
        }
    }

    /// Moves the session's clock: the time since the last record counts as work while a turn runs.
    fn touch(&mut self, time: i64) {
        let log = &mut self.log;
        if log.first == 0 {
            (log.first, log.last) = (time, time);
        }
        let day = log.days.entry(self.day.of(time)).or_default();
        if log.running {
            day.active += (time - log.last).clamp(0, MAX_GAP);
        }
        log.last = log.last.max(time);
    }

    fn today(&mut self) -> &mut Day {
        let day = self.day.of(self.log.last);
        self.log.days.entry(day).or_default()
    }

    fn spend(&mut self, tokens: Tokens) {
        if !tokens.is_empty() {
            let model = self.log.model.clone().unwrap_or_else(|| "".into());
            self.today().usage.entry(model).or_default().add(tokens);
        }
    }

    fn start_turn(&mut self) {
        let log = &mut self.log;
        (log.running, log.interrupted, log.asks, log.turn_started) = (true, false, false, log.last);
        log.calls.clear();
    }

    fn end_turn(&mut self, interrupted: bool) {
        (self.log.running, self.log.interrupted) = (false, interrupted);
        self.log.calls.clear();
    }

    fn call(&mut self, call: Call) {
        if self.log.calls.len() < MAX_CALLS && !self.log.calls.iter().any(|known| known.id == call.id) {
            self.log.calls.push(call);
        }
    }

    fn changed(&mut self, file: Arc<Path>) {
        let files = &mut self.today().files;
        if files.len() < MAX_DAY_FILES {
            files.insert(file);
        }
    }

    /// `path` as a file of the project. An agent's notes and temporary files are none.
    fn project_file(&self, path: &str, roots: &[PathBuf]) -> Option<Arc<Path>> {
        let path = self.log.place.join(path);
        inside(&path, roots).then(|| path.into())
    }

    fn moved(&mut self, folder: &str, roots: &[PathBuf]) -> bool {
        let folder = Path::new(folder);
        let known = inside(folder, roots);
        if self.log.start.as_os_str().is_empty() {
            if !known {
                return false;
            }
            self.log.start = folder.to_owned();
        }
        if known && self.log.place != folder {
            self.log.place = folder.to_owned();
        }
        true
    }

    fn claude(&mut self, row: ClaudeRow, roots: &[PathBuf]) -> bool {
        let child = self.log.parent.is_some();
        if let Some(folder) = row.cwd.get()
            && !self.moved(folder, roots)
        {
            return false;
        }
        if self.log.id.is_empty() && let Some(id) = row.session_id.get() {
            self.log.id = id.to_owned();
        }
        if let Some(branch) = row.git_branch.get().filter(|branch| !branch.is_empty() && self.log.branch.as_deref() != Some(branch)) {
            self.log.branch = Some(branch.to_owned());
        }
        if let Some(mode) = row.permission_mode.get() {
            self.log.approves = matches!(mode, "default" | "acceptEdits" | "plan");
        }
        let kind = row.kind.get().unwrap_or_default();
        if kind == "call-started" {
            self.log.records_starts = true;
            if let Some(call) = row.tool_use_id.get().and_then(|id| self.log.calls.iter_mut().find(|call| call.id == id)) {
                call.started = true;
            }
            return true;
        }
        let Some(message) = row.message.filter(|_| matches!(kind, "user" | "assistant")) else { return true };
        if let Some(time) = row.timestamp.time() {
            self.touch(time);
        }
        // A subagent's turns inside its parent's log cost tokens but say nothing about the session's own turn.
        let nested = row.is_sidechain == Some(true) && !child;
        if kind == "assistant" {
            self.claude_answer(message, nested, roots);
        } else if !nested && row.is_meta != Some(true) && row.is_compact_summary != Some(true) {
            self.claude_request(message, row.interrupted == Some(true));
        }
        true
    }

    fn claude_answer(&mut self, message: Message, nested: bool, roots: &[PathBuf]) {
        if let Some(model) = message.model.get().filter(|model| !model.starts_with('<') && self.log.model.as_deref() != Some(model)) {
            self.log.model = Some(model.into());
        }
        if let (Some(id), Some(usage)) = (message.id.get(), &message.usage) {
            let tokens = Tokens { input: usage.input_tokens, cache_write: usage.cache_creation_input_tokens, cached: usage.cache_read_input_tokens, output: usage.output_tokens };
            let before = match self.counted.iter_mut().find(|(known, _)| known == id) {
                Some((_, counted)) => std::mem::replace(counted, tokens),
                None => {
                    if self.counted.len() >= 8 {
                        self.counted.remove(0);
                    }
                    self.counted.push((id.to_owned(), tokens));
                    Tokens::default()
                }
            };
            self.spend(tokens.since(before));
        }
        if nested {
            return;
        }
        let reason = message.stop_reason.as_ref().map(Text::get);
        let since = self.log.last;
        for block in &message.content.blocks {
            if let (Some("tool_use"), Some(id), Some(name)) = (block.kind.get(), block.id.get(), block.name.get()) {
                let input = block.input.as_ref();
                let edits = matches!(name, "Edit" | "Write" | "MultiEdit" | "NotebookEdit");
                let file = input.and_then(|input| input.file_path.get().or(input.notebook_path.get())).filter(|_| edits);
                let call = Call {
                    id: id.to_owned(),
                    step: claude_step(name, input),
                    since,
                    started: false,
                    question: matches!(name, "AskUserQuestion" | "ExitPlanMode"),
                    escalated: false,
                    file: file.and_then(|file| self.project_file(file, roots)),
                };
                self.call(call);
            }
        }
        match reason {
            // An explicit null is a part of a reply. Older logs leave the reason out of whole replies.
            Some(Some("tool_use") | None) => self.log.running = true,
            _ => {
                self.log.asks = message.content.last_text().is_some_and(asks);
                self.end_turn(false);
            }
        }
    }

    fn claude_request(&mut self, message: Message, interrupted: bool) {
        let mut results = false;
        for block in &message.content.blocks {
            if block.kind.get() == Some("tool_result") {
                results = true;
                let Some(index) = block.tool_use_id.get().and_then(|id| self.log.calls.iter().position(|call| call.id == id)) else { continue };
                let call = self.log.calls.remove(index);
                if let Some(file) = call.file.filter(|_| block.is_error != Some(true)) {
                    self.changed(file);
                }
            }
        }
        let text = message.content.first_text().unwrap_or_default();
        if interrupted || text.starts_with("[Request interrupted by user") {
            self.end_turn(true);
        } else if text.starts_with("<local-command-") {
            // A command the CLI answered itself.
            self.end_turn(false);
        } else if !results && !message.content.is_empty() {
            self.start_turn();
            if self.log.title.is_none() {
                self.log.title = title(Provider::Claude, text);
            }
        }
    }

    fn codex(&mut self, row: CodexRow, roots: &[PathBuf]) -> bool {
        let Some(payload) = row.payload else { return true };
        let kind = payload.kind.get().unwrap_or_default();
        match row.kind.get().unwrap_or_default() {
            "session_meta" => {
                // A subagent's log repeats its parent's identity after its own.
                if !self.log.id.is_empty() {
                    return true;
                }
                let (Some(id), Some(folder)) = (payload.id.get(), payload.cwd.get()) else { return false };
                if !self.moved(folder, roots) {
                    return false;
                }
                self.log.id = id.to_owned();
                self.log.branch = payload.git.as_ref().and_then(|git| git.branch.get()).map(str::to_owned);
                let spawned = payload.source.as_ref().and_then(|source| source["subagent"]["thread_spawn"]["parent_thread_id"].as_str());
                let nested = payload.thread_source.get() == Some("subagent") || payload.source.as_ref().is_some_and(|source| !source["subagent"].is_null());
                let root = payload.session_id.get().filter(|root| *root != id);
                self.log.parent = root.or(payload.parent_thread_id.get()).or(spawned).or(nested.then_some("")).map(str::to_owned);
                return true;
            }
            "turn_context" => {
                if let Some(folder) = payload.cwd.get() {
                    self.moved(folder, roots);
                }
                if let Some(model) = payload.model.get().filter(|model| self.log.model.as_deref() != Some(model)) {
                    self.log.model = Some(model.into());
                }
                if let Some(policy) = payload.approval_policy.get() {
                    self.log.approves = policy != "never";
                }
                return true;
            }
            "event_msg" | "response_item" => {}
            _ => return true,
        }
        if let Some(time) = row.timestamp.time() {
            self.touch(time);
        }
        match kind {
            "task_started" => self.start_turn(),
            "task_complete" => self.end_turn(false),
            "turn_aborted" => self.end_turn(true),
            "token_count" => {
                if let Some(usage) = payload.info.and_then(|info| info.total_token_usage) {
                    let known = usage.cached_input_tokens + usage.cache_write_input_tokens;
                    let total = Tokens {
                        input: usage.input_tokens.saturating_sub(known),
                        cache_write: usage.cache_write_input_tokens,
                        cached: usage.cached_input_tokens,
                        output: usage.output_tokens,
                    };
                    // A total that fell is a new count.
                    let before = if total.output < self.total.output { Tokens::default() } else { self.total };
                    self.total = total;
                    self.spend(total.since(before));
                }
            }
            "user_message" => self.codex_request(payload.message.get()),
            "agent_message" if row.kind.get() == Some("event_msg") => self.log.asks = payload.message.get().is_some_and(asks),
            "item_completed" => {
                let Some(item) = payload.item else { return true };
                match item.kind.get().unwrap_or_default() {
                    "UserMessage" => self.codex_request(item.content.first_text()),
                    "AgentMessage" => self.log.asks = item.content.last_text().is_some_and(asks),
                    "FileChange" if !matches!(item.status.get(), Some("failed" | "declined")) => self.codex_changes(&item.changes, roots),
                    _ => {}
                }
            }
            "patch_apply_end" if payload.success != Some(false) => self.codex_changes(&payload.changes, roots),
            "function_call" | "custom_tool_call" | "local_shell_call" => {
                if let Some(id) = payload.call_id.get() {
                    let name = payload.name.get().unwrap_or("shell");
                    let arguments = payload.arguments.get().unwrap_or_default();
                    let call = Call {
                        id: id.to_owned(),
                        step: codex_step(name, arguments),
                        since: self.log.last,
                        started: false,
                        question: name.starts_with("request_user_input"),
                        escalated: arguments.contains("require_escalated"),
                        file: None,
                    };
                    self.call(call);
                }
            }
            "function_call_output" | "custom_tool_call_output" => {
                if let Some(id) = payload.call_id.get() {
                    self.log.calls.retain(|call| call.id != id);
                }
            }
            _ => {}
        }
        true
    }

    fn codex_request(&mut self, text: Option<&str>) {
        if self.log.title.is_none() {
            self.log.title = text.and_then(|text| title(Provider::Codex, text));
        }
    }

    fn codex_changes(&mut self, changes: &Keys, roots: &[PathBuf]) {
        for path in &changes.0 {
            if let Some(file) = self.project_file(path, roots) {
                self.changed(file);
            }
        }
    }
}

/// The local day of a time, asked of the time zone once per day.
#[derive(Default)]
struct DayClock {
    start: i64,
    end: i64,
    day: i32,
}

impl DayClock {
    fn of(&mut self, time: i64) -> i32 {
        if !(self.start..self.end).contains(&time) {
            self.day = local_day(time);
            self.start = day_start(self.day);
            self.end = day_start(self.day + 1);
        }
        self.day
    }
}

pub(super) fn local_day(time: i64) -> i32 {
    use chrono::Datelike;
    chrono::Local.timestamp_opt(time, 0).earliest().map_or(0, |time| time.date_naive().num_days_from_ce())
}

pub(super) fn day_start(day: i32) -> i64 {
    let midnight = chrono::NaiveDate::from_num_days_from_ce_opt(day).and_then(|day| day.and_hms_opt(0, 0, 0));
    // Where a clock change skips midnight, the day starts an hour later.
    let start = |time: chrono::NaiveDateTime| time.and_local_timezone(chrono::Local).earliest().or_else(|| (time + chrono::Duration::hours(1)).and_local_timezone(chrono::Local).earliest());
    midnight.and_then(start).map_or(0, |time| time.timestamp())
}

/// Whether `path` is a folder of the project or inside one; `..` could name a folder outside it.
fn inside(path: &Path, roots: &[PathBuf]) -> bool {
    path.components().all(|part| !matches!(part, Component::ParentDir | Component::CurDir)) && roots.iter().any(|root| path.starts_with(root))
}

/// Whether the record's first bytes already say that the view does not need it. Most of a log's bytes are such records.
fn irrelevant(provider: Provider, line: &[u8]) -> bool {
    match provider {
        Provider::Claude => line.strip_prefix(b"{\"type\":\"").is_some_and(|rest| !["user\"", "assistant\"", "call-started\""].iter().any(|kind| rest.starts_with(kind.as_bytes()))),
        Provider::Codex => {
            let head = &line[..line.len().min(160)];
            [&b"\"type\":\"world_state\""[..], b"\"payload\":{\"type\":\"reasoning\"", b"\"payload\":{\"type\":\"message\""].iter().any(|kind| head.windows(kind.len()).any(|part| part == *kind))
        }
        // They leave no logs to read.
        Provider::Cursor | Provider::Local => true,
    }
}

fn asks(text: &str) -> bool {
    text.trim_end_matches(|letter: char| letter.is_whitespace() || matches!(letter, '*' | '_' | '"' | ')')).ends_with(['?', '？'])
}

fn title(provider: Provider, text: &str) -> Option<String> {
    let between = |open: &str, close: &str| text.split_once(open).and_then(|(_, rest)| rest.split_once(close)).map(|(value, _)| value.trim());
    let command = between("<command-name>", "</command-name>").map(|name| format!("{name} {}", between("<command-args>", "</command-args>").unwrap_or_default()));
    Some(log_title(provider, command.as_deref().unwrap_or(text))).filter(|title| !title.is_empty())
}

/// One line of at most 80 letters without control characters.
fn short(text: &str) -> String {
    let mut line: String = text.split_whitespace().flat_map(|word| std::iter::once(' ').chain(word.chars())).skip(1).filter(|letter| !letter.is_control()).take(81).collect();
    if line.chars().count() > 80 {
        line.pop();
        line.push('…');
    }
    line
}

fn file_name(path: &str) -> &str {
    path.rsplit(['/', '\\']).next().unwrap_or(path)
}

fn claude_step(name: &str, input: Option<&Input>) -> String {
    match name {
        "AskUserQuestion" => return "Asks a question".into(),
        "ExitPlanMode" => return "Plan ready for approval".into(),
        _ => {}
    }
    let tool = match name.strip_prefix("mcp__") {
        Some(name) => name.split_once("__").map_or(name, |(_, tool)| tool),
        None => name,
    };
    let target = input.and_then(|input| {
        let file = input.file_path.get().or(input.notebook_path.get()).map(file_name);
        file.or(input.description.get()).or(input.command.get()).or(input.pattern.get()).or(input.query.get()).or(input.url.get()).or(input.skill.get())
    });
    match target {
        Some(target) => short(&format!("{tool}: {target}")),
        None => short(tool),
    }
}

fn codex_step(name: &str, arguments: &str) -> String {
    if name.starts_with("request_user_input") {
        return "Asks a question".into();
    }
    let arguments: serde_json::Value = serde_json::from_str(arguments).unwrap_or_default();
    let command = |value: &serde_json::Value| match value {
        serde_json::Value::String(command) => Some(command.clone()),
        // `["bash", "-lc", command]`.
        serde_json::Value::Array(words) => words.last().and_then(|word| word.as_str()).filter(|_| words.len() == 3).map(str::to_owned).or_else(|| Some(words.iter().filter_map(|word| word.as_str()).collect::<Vec<_>>().join(" "))),
        _ => None,
    };
    let target = ["cmd", "command", "title", "task_name", "query", "path"].iter().find_map(|key| command(&arguments[*key]));
    match target {
        Some(target) => short(&format!("{name}: {target}")),
        None => short(name),
    }
}

/// A string, or nothing where a log has another type.
#[derive(Default)]
struct Text<'a>(Option<Cow<'a, str>>);

impl Text<'_> {
    fn get(&self) -> Option<&str> {
        self.0.as_deref()
    }

    fn time(&self) -> Option<i64> {
        chrono::DateTime::parse_from_rfc3339(self.get()?).ok().map(|time| time.timestamp())
    }
}

/// The text blocks and the tool blocks of a message, or its one string.
#[derive(Default)]
struct Content<'a> {
    text: Text<'a>,
    blocks: Vec<Block<'a>>,
}

impl Content<'_> {
    fn first_text(&self) -> Option<&str> {
        self.text.get().or_else(|| self.blocks.iter().find_map(|block| block.text.get()))
    }

    fn last_text(&self) -> Option<&str> {
        self.text.get().or_else(|| self.blocks.iter().rev().find_map(|block| block.text.get()))
    }

    fn is_empty(&self) -> bool {
        self.text.get().is_none_or(str::is_empty) && self.blocks.is_empty()
    }
}

/// The keys of an object.
#[derive(Default)]
struct Keys(Vec<String>);

/// Visits a value of any type and keeps the types the target wants.
struct Loose<T>(std::marker::PhantomData<T>);

macro_rules! ignore_scalars {
    () => {
        fn expecting(&self, formatter: &mut fmt::Formatter) -> fmt::Result {
            formatter.write_str("any value")
        }
        fn visit_bool<E>(self, _: bool) -> Result<Self::Value, E> {
            Ok(Default::default())
        }
        fn visit_i64<E>(self, _: i64) -> Result<Self::Value, E> {
            Ok(Default::default())
        }
        fn visit_u64<E>(self, _: u64) -> Result<Self::Value, E> {
            Ok(Default::default())
        }
        fn visit_f64<E>(self, _: f64) -> Result<Self::Value, E> {
            Ok(Default::default())
        }
        fn visit_unit<E>(self) -> Result<Self::Value, E> {
            Ok(Default::default())
        }
    };
}

fn skip_seq<'de, A: SeqAccess<'de>>(mut seq: A) -> Result<(), A::Error> {
    while seq.next_element::<IgnoredAny>()?.is_some() {}
    Ok(())
}

fn skip_map<'de, A: MapAccess<'de>>(mut map: A) -> Result<(), A::Error> {
    while map.next_entry::<IgnoredAny, IgnoredAny>()?.is_some() {}
    Ok(())
}

impl<'de> Visitor<'de> for Loose<Text<'de>> {
    type Value = Text<'de>;
    ignore_scalars!();
    fn visit_borrowed_str<E>(self, text: &'de str) -> Result<Text<'de>, E> {
        Ok(Text(Some(Cow::Borrowed(text))))
    }
    fn visit_str<E>(self, text: &str) -> Result<Text<'de>, E> {
        Ok(Text(Some(Cow::Owned(text.to_owned()))))
    }
    fn visit_seq<A: SeqAccess<'de>>(self, seq: A) -> Result<Text<'de>, A::Error> {
        skip_seq(seq).map(|()| Text(None))
    }
    fn visit_map<A: MapAccess<'de>>(self, map: A) -> Result<Text<'de>, A::Error> {
        skip_map(map).map(|()| Text(None))
    }
}

impl<'de> Visitor<'de> for Loose<Content<'de>> {
    type Value = Content<'de>;
    ignore_scalars!();
    fn visit_borrowed_str<E>(self, text: &'de str) -> Result<Content<'de>, E> {
        Ok(Content { text: Text(Some(Cow::Borrowed(text))), blocks: Vec::new() })
    }
    fn visit_str<E>(self, text: &str) -> Result<Content<'de>, E> {
        Ok(Content { text: Text(Some(Cow::Owned(text.to_owned()))), blocks: Vec::new() })
    }
    fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Content<'de>, A::Error> {
        let mut blocks = Vec::new();
        while let Some(block) = seq.next_element()? {
            blocks.push(block);
        }
        Ok(Content { text: Text(None), blocks })
    }
    fn visit_map<A: MapAccess<'de>>(self, map: A) -> Result<Content<'de>, A::Error> {
        skip_map(map).map(|()| Content::default())
    }
}

impl<'de> Visitor<'de> for Loose<Keys> {
    type Value = Keys;
    ignore_scalars!();
    fn visit_str<E>(self, _: &str) -> Result<Keys, E> {
        Ok(Keys::default())
    }
    fn visit_seq<A: SeqAccess<'de>>(self, seq: A) -> Result<Keys, A::Error> {
        skip_seq(seq).map(|()| Keys::default())
    }
    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Keys, A::Error> {
        let mut keys = Vec::new();
        while let Some((key, _)) = map.next_entry::<String, IgnoredAny>()? {
            keys.push(key);
        }
        Ok(Keys(keys))
    }
}

impl<'de: 'a, 'a> Deserialize<'de> for Text<'a> {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        deserializer.deserialize_any(Loose::<Text<'de>>(std::marker::PhantomData))
    }
}

impl<'de: 'a, 'a> Deserialize<'de> for Content<'a> {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        deserializer.deserialize_any(Loose::<Content<'de>>(std::marker::PhantomData))
    }
}

impl<'de> Deserialize<'de> for Keys {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        deserializer.deserialize_any(Loose::<Keys>(std::marker::PhantomData))
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ClaudeRow<'a> {
    #[serde(borrow, default, rename = "type")]
    kind: Text<'a>,
    #[serde(borrow, default)]
    timestamp: Text<'a>,
    #[serde(borrow, default)]
    cwd: Text<'a>,
    #[serde(borrow, default)]
    session_id: Text<'a>,
    #[serde(borrow, default)]
    git_branch: Text<'a>,
    #[serde(borrow, default)]
    permission_mode: Text<'a>,
    #[serde(borrow, default)]
    tool_use_id: Text<'a>,
    is_sidechain: Option<bool>,
    is_meta: Option<bool>,
    is_compact_summary: Option<bool>,
    #[serde(rename = "interruptedByCancel")]
    interrupted: Option<bool>,
    #[serde(borrow)]
    message: Option<Message<'a>>,
}

#[derive(Deserialize)]
struct Message<'a> {
    #[serde(borrow, default)]
    id: Text<'a>,
    #[serde(borrow, default)]
    model: Text<'a>,
    #[serde(borrow, default, deserialize_with = "present")]
    stop_reason: Option<Text<'a>>,
    usage: Option<Usage>,
    #[serde(borrow, default)]
    content: Content<'a>,
}

/// Tells a field that is null from one that is missing.
fn present<'de: 'a, 'a, D: Deserializer<'de>>(deserializer: D) -> Result<Option<Text<'a>>, D::Error> {
    Text::deserialize(deserializer).map(Some)
}

/// The counts of both providers: Claude Code's input leaves the cached part out, Codex's holds it.
#[derive(Default, Deserialize)]
#[serde(default)]
struct Usage {
    input_tokens: u64,
    cache_creation_input_tokens: u64,
    cache_read_input_tokens: u64,
    cached_input_tokens: u64,
    cache_write_input_tokens: u64,
    output_tokens: u64,
}

#[derive(Deserialize)]
struct Block<'a> {
    #[serde(borrow, default, rename = "type")]
    kind: Text<'a>,
    #[serde(borrow, default)]
    id: Text<'a>,
    #[serde(borrow, default)]
    name: Text<'a>,
    #[serde(borrow, default)]
    text: Text<'a>,
    #[serde(borrow, default)]
    tool_use_id: Text<'a>,
    is_error: Option<bool>,
    #[serde(borrow)]
    input: Option<Input<'a>>,
}

#[derive(Deserialize)]
struct Input<'a> {
    #[serde(borrow, default)]
    file_path: Text<'a>,
    #[serde(borrow, default)]
    notebook_path: Text<'a>,
    #[serde(borrow, default)]
    description: Text<'a>,
    #[serde(borrow, default)]
    command: Text<'a>,
    #[serde(borrow, default)]
    pattern: Text<'a>,
    #[serde(borrow, default)]
    query: Text<'a>,
    #[serde(borrow, default)]
    url: Text<'a>,
    #[serde(borrow, default)]
    skill: Text<'a>,
}

#[derive(Deserialize)]
struct CodexRow<'a> {
    #[serde(borrow, default)]
    timestamp: Text<'a>,
    #[serde(borrow, default, rename = "type")]
    kind: Text<'a>,
    #[serde(borrow)]
    payload: Option<Payload<'a>>,
}

#[derive(Deserialize)]
struct Payload<'a> {
    #[serde(borrow, default, rename = "type")]
    kind: Text<'a>,
    #[serde(borrow, default)]
    id: Text<'a>,
    #[serde(borrow, default)]
    session_id: Text<'a>,
    #[serde(borrow, default)]
    parent_thread_id: Text<'a>,
    #[serde(borrow, default)]
    thread_source: Text<'a>,
    source: Option<serde_json::Value>,
    #[serde(borrow)]
    git: Option<Git<'a>>,
    #[serde(borrow, default)]
    cwd: Text<'a>,
    #[serde(borrow, default)]
    model: Text<'a>,
    #[serde(borrow, default)]
    approval_policy: Text<'a>,
    #[serde(borrow, default)]
    message: Text<'a>,
    #[serde(borrow, default)]
    name: Text<'a>,
    #[serde(borrow, default)]
    call_id: Text<'a>,
    #[serde(borrow, default)]
    arguments: Text<'a>,
    info: Option<Info>,
    #[serde(borrow)]
    item: Option<Item<'a>>,
    #[serde(default)]
    changes: Keys,
    success: Option<bool>,
}

#[derive(Deserialize)]
struct Git<'a> {
    #[serde(borrow, default)]
    branch: Text<'a>,
}

#[derive(Deserialize)]
struct Info {
    total_token_usage: Option<Usage>,
}

#[derive(Deserialize)]
struct Item<'a> {
    #[serde(borrow, default, rename = "type")]
    kind: Text<'a>,
    #[serde(borrow, default)]
    status: Text<'a>,
    #[serde(borrow, default)]
    content: Content<'a>,
    #[serde(default)]
    changes: Keys,
}
