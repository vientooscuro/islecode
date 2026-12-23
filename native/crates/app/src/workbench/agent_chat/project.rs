//! What a database project adds to its chats: its databases are attached from the start, the agent knows what is
//! open and can open it or save a query, reading can be allowed once for the project, and a change waits for Apply.
use super::card::one_line;
use super::data::{DENIED, Failure, REQUEST_TIMEOUT, answer, bounded, object_name};
use super::source::parse;
use super::*;
use crate::commands::Outcome;
use crate::secret_text::{mask, masked};
use agent_runtime::{DataRequest, Finished, Source, Step, StepKind, StepOutcome};
use gpui::Div;
use serde_json::{Value, json};
use std::sync::mpsc::Sender;

mod refactor;

/// The connections whose rows the user shares without being asked, by the extension's name of their address.
const GRANTS: &str = "islecode.agents.dataGrants";
const CONTEXT: usize = 3;
/// The code one step sends, of all its objects together.
const MAX_SOURCE: usize = 128 * 1024;
/// The lines a search sends, and how much of a long one.
const MAX_LINES: usize = 200;
const MAX_LINE: usize = 240;
const MASKED: &str = "The fragment touches a secret that is masked with ***. Leave that place as it is, or ask the user to change it.";
const CHANGED: &str = "It changed on the server after you read it. Read it again with source.";

/// A connected database of the project.
pub(super) struct Known {
    source: Source,
    /// Names what the login reaches, so a grant ends when the connection is edited to reach something else.
    key: String,
    /// The address, for the user only.
    place: String,
}

enum Act {
    /// The extension fetches this with a ticket, so nobody else can ask it to write.
    Apply(Value),
    /// New code of several objects, fetched in the same way. The user picks which.
    Publish(Vec<refactor::Object>),
    Share(Share),
}

/// The code of an object that a turn has read as a whole.
pub(super) struct ReadCode {
    source: String,
    name: String,
    revision: Value,
}

/// What a reply tells the provider, with the objects whose whole code is in it: name and revision.
#[derive(Default)]
pub(super) struct Told {
    pub text: String,
    read: Vec<(String, Value)>,
}

impl From<String> for Told {
    fn from(text: String) -> Self {
        Self { text, read: Vec::new() }
    }
}

type Format = Box<dyn FnOnce(&Value) -> Told + Send>;

/// What goes to the provider only after the user agreed, as rows do: code can hold a secret, and a plan repeats the
/// values of its query.
pub(super) struct Share {
    pub request: Value,
    /// The button that agrees.
    pub button: &'static str,
    pub format: Format,
}

/// What a request to share says.
pub(super) struct Ask {
    pub title: String,
    /// The query it is about.
    pub code: Option<String>,
    pub sentence: String,
}

impl Known {
    pub(super) fn source(&self) -> &Source {
        &self.source
    }

    pub(super) fn holds(&self, source: &Source) -> bool {
        self.source.same(source)
    }
}

/// What the user reads and decides before it happens.
pub(super) struct Change {
    source: Source,
    act: Act,
    warning: Option<String>,
    /// What becomes of the code above it.
    note: Option<String>,
    reply: Sender<String>,
}

/// Why a statement deserves a second look. What is not recognized as a bounded write gets a warning too.
fn warning(text: &str, engine: &str) -> Option<String> {
    let unknown = || Some("IsleCode cannot tell what this statement changes. Read it closely.".to_owned());
    let Ok(words) = agent_runtime::nested_words(text, engine) else { return unknown() };
    let before = |index: usize| index.checked_sub(1).map_or("", |index| words[index].0.as_str());
    if words.iter().enumerate().any(|(index, (word, _))| word == "TRUNCATE" || (word == "DROP" && before(index) != "NOT")) {
        return Some("This deletes data for good.".into());
    }
    let unbounded = words.iter().enumerate().any(|(index, (word, depth))| {
        // ON DELETE and ON UPDATE describe a key, the others belong to an INSERT.
        matches!(word.as_str(), "UPDATE" | "DELETE")
            && !matches!(before(index), "ON" | "DO" | "KEY" | "FOR" | "OR")
            && !words[index + 1..].iter().take_while(|(_, inner)| inner >= depth).any(|(word, inner)| word == "WHERE" && inner == depth)
    });
    if unbounded {
        return Some("This statement has no WHERE of its own. It changes every row.".into());
    }
    match words.first().map(|(word, _)| word.as_str()) {
        Some("INSERT" | "UPDATE" | "DELETE" | "WITH" | "CREATE" | "ALTER") => None,
        _ => unknown(),
    }
}

/// The source with each fragment replaced. A fragment has to be in it exactly once, and no two may overlap.
/// The agent has seen the masked source, so the fragments are looked up there: a guess at a secret gets the answer of
/// any other text that is not in it.
fn replaced(source: &str, edits: &[(String, String)]) -> Result<String, String> {
    let seen = masked(source);
    let mut places = Vec::with_capacity(edits.len());
    for (old, new) in edits {
        if old.is_empty() {
            return Err("The old fragment is empty. Copy it exactly from the current source.".into());
        }
        // An agent writes \n where the source may have \r\n, which its other lines keep.
        let plain = !seen.text.contains("\r\n") || (old.contains('\n') && seen.text.contains(old.as_str()));
        let lines = |text: &str| if plain { text.to_owned() } else { text.replace('\n', "\r\n") };
        let old = lines(old);
        let mut found = seen.text.match_indices(old.as_str());
        match (found.next(), found.next()) {
            (Some((start, _)), None) => places.push((seen.original(&(start..start + old.len())).ok_or(MASKED)?, lines(new))),
            (None, _) => return Err("The fragment is not in the current source. Read it again with source and copy the fragment exactly.".into()),
            _ => return Err("The fragment is in the source more than once. Give a longer one.".into()),
        }
    }
    places.sort_by_key(|(range, _)| range.start);
    if places.windows(2).any(|pair| pair[0].0.end > pair[1].0.start) {
        return Err("Two fragments overlap. Join them into one.".into());
    }
    let (mut text, mut at) = (String::with_capacity(source.len()), 0);
    for (range, new) in &places {
        text.push_str(&source[at..range.start]);
        text.push_str(new);
        at = range.end;
    }
    text.push_str(&source[at..]);
    // A mask knows a secret by the code around it. An edit there could show the secret to the next reader.
    let secrets = seen.secrets();
    if !secrets.is_empty() {
        let still = masked(&text).secrets();
        for secret in secrets {
            let before = || places.iter().filter(|(range, _)| range.end <= secret.start);
            let start = secret.start + before().map(|(_, new)| new.len()).sum::<usize>() - before().map(|(range, _)| range.len()).sum::<usize>();
            if !still.iter().any(|hidden| hidden.start <= start && start + secret.len() <= hidden.end) {
                return Err(MASKED.into());
            }
        }
    }
    Ok(text)
}

/// The changed lines with a few around them, marked as in a patch.
fn diff(before: &str, after: &str) -> String {
    let (old, new): (Vec<_>, Vec<_>) = (before.lines().collect(), after.lines().collect());
    let start = old.iter().zip(&new).take_while(|(a, b)| a == b).count();
    let rest = old.len().min(new.len()) - start;
    let end = old.iter().rev().zip(new.iter().rev()).take(rest).take_while(|(a, b)| a == b).count();
    let from = start.saturating_sub(CONTEXT);
    let mut text = format!("Line {}\n", start + 1);
    let mut add = |mark: &str, lines: &[&str]| {
        for line in lines {
            text.push_str(&format!("{mark} {line}\n"));
        }
    };
    add(" ", &old[from..start]);
    add("-", &old[start..old.len() - end]);
    add("+", &new[start..new.len() - end]);
    add(" ", &old[old.len() - end..(old.len() - end + CONTEXT).min(old.len())]);
    text
}

/// A code object as the list names it, with the kind that tells it from others of its name.
fn code_name(item: &Value) -> String {
    let name = object_name(item);
    item["kind"].as_str().map_or_else(|| name.clone(), |kind| format!("{name} ({kind})"))
}

fn list<'a>(reply: &'a Value, key: &str) -> &'a [Value] {
    reply[key].as_array().map_or(&[], Vec::as_slice)
}

/// The code of the objects one step asked for. What does not go out as a whole does not count as read.
fn code_text(reply: &Value) -> Told {
    let (mut told, mut left) = (Told::default(), MAX_SOURCE);
    for item in list(reply, "items") {
        let name = code_name(item);
        let line = match item["text"].as_str() {
            Some(code) if code.len() <= left => {
                left -= code.len();
                // Each on its own: a key without its end would mask all that follows it.
                told.text.push_str(&format!("--- {name} ---\n{}\n", mask(code)));
                told.read.push((object_name(item), item["revision"].clone()));
                told.read.push((name, item["revision"].clone()));
                continue;
            }
            Some(code) if code.len() > MAX_SOURCE => "The source is too long to share. Ask the user to open it.",
            Some(_) => "Left out, because this reply is full. Read it in another step.",
            None => item["error"].as_str().unwrap_or("The code is not available."),
        };
        told.text.push_str(&format!("{name}: {line}\n"));
    }
    told
}

/// The lines of the code that hold what was looked for. They are found in the masked code: an excerpt of the raw one can
/// cut a secret in two, and a search that matches inside a secret would tell what it is.
fn found_text(reply: &Value, pattern: &regex::Regex) -> Told {
    let (mut lines, mut more) = (Vec::new(), reply["truncated"] == true);
    'objects: for item in list(reply, "items") {
        let Some(code) = item["text"].as_str() else { continue };
        let (name, code) = (code_name(item), mask(code));
        let (mut number, mut counted, mut shown) = (1, 0, 0);
        for found in pattern.find_iter(&code).filter(|found| !found.is_empty()) {
            number += code[counted..found.start()].matches('\n').count();
            counted = found.start();
            // A line is named once.
            if number == shown {
                continue;
            }
            if lines.len() == MAX_LINES {
                more = true;
                break 'objects;
            }
            shown = number;
            let start = code[..found.start()].rfind('\n').map_or(0, |at| at + 1);
            let end = code[found.start()..].find('\n').map_or(code.len(), |at| found.start() + at);
            lines.push(format!("{name}:{number}: {}", excerpt(&code[start..end], found.start() - start)));
        }
    }
    let mut text = String::new();
    let skipped: Vec<&str> = list(reply, "skipped").iter().filter_map(Value::as_str).collect();
    if !skipped.is_empty() {
        text.push_str(&format!("Not searched, because this login may not read them: {}.\n", skipped.join(", ")));
    }
    if more {
        text.push_str("There are more lines than these. Search for something more precise to see all.\n");
    }
    text.push_str(&if lines.is_empty() { "No line holds this text.".to_owned() } else { lines.join("\n") });
    bounded(text, false).into()
}

/// The part of a line around `at`, with a mark where it is cut.
fn excerpt(line: &str, at: usize) -> String {
    let line = line.trim_end();
    if line.len() <= MAX_LINE {
        return line.trim_start().to_owned();
    }
    let start = line.floor_char_boundary(at.saturating_sub(MAX_LINE / 4).min(line.len() - MAX_LINE));
    let end = line.floor_char_boundary(start + MAX_LINE);
    format!("{}{}{}", if start > 0 { "…" } else { "" }, &line[start..end], if end < line.len() { "…" } else { "" })
}

impl AgentChat {
    /// A new chat knows the project's databases without being told.
    pub(super) fn with_project(&self, mut session: Session) -> Session {
        for known in &self.project {
            let _ = session.add_source(known.source.clone());
        }
        session
    }
}

impl Workbench {
    pub(super) fn register_agent_project(&mut self) {
        // Sent by the Databases extension whenever a login of the project starts or ends.
        self.commands.register("_isle.agents.projectSources", |wb, args, _, cx| {
            wb.agent_project_sources(args.first().unwrap_or(&Value::Null), cx);
            Outcome::done()
        });
        // The extension trades a ticket for the change the user approved. Each works once.
        self.commands.register("_isle.agents.takeChange", |wb, args, _, _| {
            let ticket = args.first().and_then(Value::as_str).unwrap_or_default();
            Outcome::Ready(Ok(wb.agent_chat.approved.remove(ticket).unwrap_or(Value::Null)))
        });
    }

    pub(super) fn agent_project_sources(&mut self, reply: &Value, cx: &mut Context<Self>) {
        if !self.database_project || !self.workspace_trust.is_trusted() {
            return;
        }
        let known = |value: &Value| {
            Some(Known {
                source: parse(value)?,
                key: value["key"].as_str().filter(|key| !key.is_empty() && key.len() <= 128)?.to_owned(),
                place: one_line(value["place"].as_str().unwrap_or_default(), 200),
            })
        };
        self.agent_chat.project = reply["sources"].as_array().into_iter().flatten().take(super::source::MAX_SOURCES).filter_map(known).collect();
        let AgentChat { project, chats, logins, .. } = &mut *self.agent_chat;
        logins.extend(project.iter().map(|known| (known.source.id.clone(), known.key.clone())));
        for session in chats.iter_mut().filter(|session| session.job.is_none() && session.shared.is_none() && !session.loading) {
            let fresh = session.turns.is_empty() && session.connecting.is_none();
            for Known { source, key, .. } in project.iter() {
                // A chat with messages gets the new login of a database it has, never another one of that name.
                let has = session.sources.iter().any(|attached| logins.get(&attached.id) == Some(key));
                if has || (fresh && !session.declined.contains(key)) {
                    let _ = session.add_source(source.clone());
                }
            }
        }
        self.refresh_agent_sources(cx);
        cx.notify();
    }

    /// The table or UserView in the active editor, by the name the agent uses. Only of a database the chat has.
    pub(super) fn agent_open_object(&self) -> Option<String> {
        if !self.database_project {
            return None;
        }
        let sources = &self.agent_chat.active().sources;
        let (source, name) = match self.open_user_view() {
            Some((name, connection)) => {
                let views = |source: &&Source| source.engine == "ozma";
                let mut known = self.agent_chat.project.iter().map(|known| &known.source).filter(views);
                let only = known.next().filter(|_| known.next().is_none());
                (only.or_else(|| self.agent_chat.project.iter().map(|known| &known.source).filter(views).find(|source| source.name == connection))?.id.clone(), name)
            }
            None => self.agent_chat.sources.open.clone()?,
        };
        let alias = &sources.iter().find(|attached| attached.id == source)?.alias;
        Some(format!("{alias}:{}", one_line(&name, 200)))
    }

    pub(super) fn agent_grants(&self) -> Vec<String> {
        let storage = self.workspace_storage.lock().unwrap();
        storage.get(GRANTS).and_then(|text| serde_json::from_str(text).ok()).unwrap_or_default()
    }

    /// The project's own entry decides: the mark of an attached source can be older.
    fn grant_key(&self, source: &Source) -> Option<&str> {
        let known = self.agent_chat.project.iter().find(|known| known.source.id == source.id)?;
        (!known.source.production && !source.production).then_some(known.key.as_str())
    }

    /// Remembers that this chat should stay without the database.
    pub(super) fn decline_agent_source(&mut self, id: &str) {
        let key = self.agent_chat.project.iter().find(|known| known.source.id == id).map(|known| known.key.clone());
        self.agent_chat.active_mut().declined.extend(key);
    }

    /// Whether these can be allowed for the whole project: its own databases, none of them production.
    pub(super) fn agent_grantable(&self, sources: &[Source]) -> bool {
        self.database_project && sources.iter().all(|source| self.grant_key(source).is_some())
    }

    pub(super) fn agent_reads_granted(&self, sources: &[Source]) -> bool {
        if sources.is_empty() || !self.agent_grantable(sources) {
            return false;
        }
        let grants = self.agent_grants();
        sources.iter().all(|source| self.grant_key(source).is_some_and(|key| grants.iter().any(|grant| grant == key)))
    }

    pub(super) fn set_agent_reads(&mut self, sources: &[Source], allowed: bool) {
        let keys: Vec<String> = sources.iter().filter_map(|source| self.grant_key(source)).map(str::to_owned).collect();
        let mut grants = self.agent_grants();
        grants.retain(|grant| !keys.contains(grant));
        if allowed && self.agent_grantable(sources) {
            grants.extend(keys);
        }
        self.workspace_storage.lock().unwrap().set(GRANTS, json!(grants).to_string());
    }

    /// The requests only a database project offers. `source` is attached and the worker still runs.
    pub(super) fn agent_project_request(&mut self, key: &str, worker: &Arc<AtomicBool>, source: Source, request: DataRequest, reply: Sender<String>, cx: &mut Context<Self>) {
        if !self.database_project {
            let _ = reply.send("This works in a database project only.".into());
            return;
        }
        let id = source.id.clone();
        let step = |title: String| Step::new(StepKind::Data, title);
        match request {
            DataRequest::Open { item, .. } => {
                let request = json!({ "type": "open", "source": id, "item": item });
                self.ask_agent_project(key, worker, step(format!("Open · {}", object_name(&item))), request, reply, Box::new(|_| "Opened for the user.".to_owned().into()), cx);
            }
            DataRequest::Save { name, text, .. } => {
                let request = json!({ "type": "save", "source": id, "name": name, "text": text });
                let saved = |value: &Value| format!("Saved as queries/{}.", value["name"].as_str().unwrap_or_default()).into();
                self.ask_agent_project(key, worker, step(format!("Save Query · {name}")), request, reply, Box::new(saved), cx);
            }
            DataRequest::Source { items, .. } => {
                let (names, provider) = (items.iter().map(code_name).collect::<Vec<_>>(), self.agent_at_work(key));
                let (title, sentence) = match names.as_slice() {
                    [name] => (format!("Read Source · {name}"), format!("Sends the code of {name} to {provider}.")),
                    _ => (format!("Read Source · {} Objects", names.len()), format!("Sends the code of these objects to {provider}:\n{}", names.join("\n"))),
                };
                let share = Share { request: json!({ "type": "code", "source": id, "items": items }), button: "Share Code", format: Box::new(code_text) };
                self.share_agent_data(key, worker, source, Ask { title, code: None, sentence }, share, reply, cx);
            }
            DataRequest::Find { text, regex, kinds, .. } => {
                // The runtime has built it before.
                let Ok(pattern) = agent_runtime::code_pattern(&text, regex) else { return };
                let places = if kinds.is_empty() { "UserViews, actions, triggers and modules".to_owned() } else { kinds.iter().map(|kind| format!("{kind}s")).collect::<Vec<_>>().join(", ") };
                let sentence = format!(
                    "Searches the code of all {places} for {} and sends the lines that hold it to {}:\n{text}",
                    if regex { "a regular expression" } else { "a text" },
                    self.agent_at_work(key)
                );
                let share = Share { request: json!({ "type": "find", "source": id, "text": text, "regex": regex, "kinds": kinds }), button: "Share Code", format: Box::new(move |reply| found_text(reply, &pattern)) };
                self.share_agent_data(key, worker, source, Ask { title: format!("Find in Code · {}", one_line(&text, 60)), code: None, sentence }, share, reply, cx);
            }
            DataRequest::Change { text, title, .. } => {
                let warning = warning(&text, &source.engine);
                let request = json!({ "type": "apply", "source": id, "text": text });
                self.propose_agent_change(key, worker, title, text, Change { source, act: Act::Apply(request), warning, note: None, reply }, cx);
            }
            DataRequest::Refactor { objects, .. } => self.prepare_agent_refactor(key, worker, source, objects, reply, cx),
            // A refusal says something about the code, so it is only given to a turn that has read it.
            DataRequest::Publish { item, old, new, .. } => match self.agent_read_code(key, &id, &item) {
                Some(revision) => self.prepare_agent_publish(key, worker, source, (item, revision), old, new, reply, cx),
                None => {
                    self.agent_step(key, worker, step(format!("Publish Blocked · {}", code_name(&item))).failed("The source was not read in this turn."), cx);
                    let _ = reply.send("Read the source of this object first, all of it, with source. Lines from find are not enough.".into());
                }
            },
            _ => {}
        }
    }

    /// Who gets what a turn shares. A guest answers in place of the chat's own agent.
    pub(super) fn agent_at_work(&self, key: &str) -> &'static str {
        self.agent_chat.find(key).map_or("the provider", |session| provider_name(session.job.as_ref().map_or(session.provider, |job| job.provider)))
    }

    /// The revision of an object's code that this turn has read as a whole. The name without a kind counts too: the
    /// extension takes it only where no other object has it.
    fn agent_read_code(&self, key: &str, source: &str, item: &Value) -> Option<Value> {
        let (job, name) = (self.agent_chat.find(key)?.job.as_ref()?, code_name(item));
        job.share_code.iter().rfind(|code| code.source == source && code.name == name).map(|code| code.revision.clone())
    }

    fn note_read_code(&mut self, key: &str, worker: &Arc<AtomicBool>, source: &str, read: Vec<(String, Value)>) {
        if let Some(job) = self.agent_chat.find_mut(key).and_then(|session| session.job.as_mut()).filter(|job| Arc::ptr_eq(&job.cancel, worker)) {
            job.share_code.extend(read.into_iter().map(|(name, revision)| ReadCode { source: source.to_owned(), name, revision }));
        }
    }

    /// Asks the user before `share` goes to the provider. Where all reads of the project are allowed it goes at once.
    pub(super) fn share_agent_data(&mut self, key: &str, worker: &Arc<AtomicBool>, source: Source, ask: Ask, share: Share, reply: Sender<String>, cx: &mut Context<Self>) {
        let runs = self.agent_chat.find(key).is_some_and(|session| {
            self.agent_can_run(session) && !session.stopped() && session.job.as_ref().is_some_and(|job| Arc::ptr_eq(&job.cancel, worker)) && session.sources.iter().any(|attached| attached.id == source.id)
        });
        if !runs {
            return;
        }
        let Ask { title, code, sentence } = ask;
        if self.agent_reads_granted(std::slice::from_ref(&source)) {
            let step = Step::new(StepKind::Data, title).detail(code.unwrap_or_default());
            return self.ask_agent_project(key, worker, step, share.request, reply, share.format, cx);
        }
        let (detail, note) = match code {
            Some(code) => (code, Some(sentence)),
            None => (sentence, None),
        };
        self.propose_agent_change(key, worker, title, detail, Change { source, act: Act::Share(share), warning: None, note, reply }, cx);
    }

    /// Sends a request that needs no approval, or has it, and passes its answer on as text.
    fn ask_agent_project(&mut self, key: &str, worker: &Arc<AtomicBool>, step: Step, request: Value, reply: Sender<String>, format: Format, cx: &mut Context<Self>) {
        self.agent_step(key, worker, step, cx);
        let source = request["source"].as_str().unwrap_or_default().to_owned();
        let answered = self.call_agent_data(request);
        let limit = cx.background_executor().timer(REQUEST_TIMEOUT);
        let (key, worker) = (key.to_owned(), worker.clone());
        cx.spawn(async move |wb, cx| {
            let text = match answer(answered, limit).await {
                Ok(value) => {
                    let told = cx.background_spawn(async move { format(&value) }).await;
                    let _ = wb.update(cx, |wb, _| wb.note_read_code(&key, &worker, &source, told.read));
                    told.text
                }
                Err(failure) => {
                    let (error, hint) = failure.into_texts();
                    let _ = wb.update(cx, |wb, cx| wb.agent_step_failed(&key, &worker, error, cx));
                    format!("Failed: {hint}")
                }
            };
            let _ = reply.send(text);
        })
        .detach();
    }

    pub(super) fn agent_step(&mut self, key: &str, worker: &Arc<AtomicBool>, step: Step, cx: &mut Context<Self>) {
        self.with_agent_turn(key, worker, cx, |job, turn| {
            job.label = one_line(&step.title, 80);
            turn.trail.push(step);
        });
    }

    /// The step at work did not succeed.
    fn agent_step_failed(&mut self, key: &str, worker: &Arc<AtomicBool>, error: String, cx: &mut Context<Self>) {
        self.with_agent_turn(key, worker, cx, |_, turn| {
            turn.trail.settle(Finished {
                outcome: StepOutcome::Failed,
                output: error,
                ..Default::default()
            })
        });
    }

    fn with_agent_turn(&mut self, key: &str, worker: &Arc<AtomicBool>, cx: &mut Context<Self>, change: impl FnOnce(&mut Job, &mut Turn)) {
        let Some(session) = self.agent_chat.find_mut(key) else { return };
        let (Some(job), Some(turn)) = (session.job.as_mut(), session.turns.last_mut()) else { return };
        if Arc::ptr_eq(&job.cancel, worker) {
            change(job, turn);
            cx.notify();
        }
    }

    fn propose_agent_change(&mut self, key: &str, worker: &Arc<AtomicBool>, title: String, detail: String, change: Change, cx: &mut Context<Self>) {
        let permitted = self.agent_chat.find(key).is_some_and(|session| self.agent_can_run(session) && !session.stopped());
        let Some(session) = self.agent_chat.find_mut(key).filter(|_| permitted) else { return };
        let Some(job) = session.job.as_mut().filter(|job| Arc::ptr_eq(&job.cancel, worker)) else { return };
        job.permission = Some(Approval {
            step: None,
            title,
            detail: detail.into(),
            read_only: false,
            reply: Answer::Change(change),
            id: next_permission(),
        });
        session.detail = None;
        cx.notify();
    }

    /// Reads the source as it is on the server, so the user sees what really changes.
    fn prepare_agent_publish(&mut self, key: &str, worker: &Arc<AtomicBool>, source: Source, (item, read): (Value, Value), old: String, new: String, reply: Sender<String>, cx: &mut Context<Self>) {
        let answered = self.call_agent_data(json!({ "type": "source", "source": source.id, "item": item }));
        let limit = cx.background_executor().timer(REQUEST_TIMEOUT);
        let (key, worker) = (key.to_owned(), worker.clone());
        cx.spawn(async move |wb, cx| {
            let prepared = match answer(answered, limit).await {
                Ok(value) if value["revision"] != read => Err(CHANGED.into()),
                Ok(value) => {
                    let before = value["text"].as_str().unwrap_or_default();
                    replaced(before, &[(old, new)]).map(|after| (diff(before, &after), after, value["revision"].clone()))
                }
                Err(failure) => Err(failure.into_texts().1),
            };
            let _ = wb.update(cx, |wb, cx| match prepared {
                Ok((detail, after, revision)) => {
                    let title = format!("Publish {}", code_name(&item));
                    let request = json!({ "type": "publish", "source": source.id, "item": item, "text": after, "revision": revision });
                    let warning = Some("This replaces the code for everyone on this instance.".into());
                    wb.propose_agent_change(&key, &worker, title, detail, Change { source, act: Act::Apply(request), warning, note: None, reply }, cx);
                }
                Err(error) => {
                    wb.agent_step(&key, &worker, Step::new(StepKind::Data, "Publish Blocked").failed(error.to_string()), cx);
                    let _ = reply.send(format!("Not published: {error}"));
                }
            });
        })
        .detach();
    }

    pub(super) fn answer_agent_change(&mut self, key: &str, id: u64, apply: bool, cx: &mut Context<Self>) {
        let permitted = self.agent_chat.find(key).is_some_and(|session| self.agent_can_run(session) && !session.stopped());
        let Some(session) = self.agent_chat.find_mut(key) else { return };
        let Some(job) = session.job.as_mut() else { return };
        // With no object chosen there is nothing to publish yet.
        let idle = |change: &Change| apply && matches!(&change.act, Act::Publish(objects) if !objects.iter().any(|object| object.chosen));
        let Some(permission) = job.permission.take_if(|p| p.id == id && matches!(&p.reply, Answer::Change(change) if !idle(change))) else { return };
        let Answer::Change(change) = permission.reply else { return };
        let worker = job.cancel.clone();
        let attached = session.sources.iter().any(|source| source.id == change.source.id);
        cx.notify();
        if !permitted || !apply || !attached {
            self.agent_step(key, &worker, Step::new(StepKind::Data, permission.title).detail(permission.detail.as_ref()).denied(), cx);
            let _ = change.reply.send(DENIED.into());
            return;
        }
        let request = match change.act {
            Act::Apply(request) => request,
            Act::Publish(objects) => return self.publish_agent_refactor(key, &worker, &change.source, objects, change.reply, cx),
            Act::Share(share) => {
                let code = if change.note.is_some() { permission.detail.as_ref() } else { "" };
                let step = Step::new(StepKind::Data, permission.title).detail(code);
                return self.ask_agent_project(key, &worker, step, share.request, change.reply, share.format, cx);
            }
        };
        let step = Step::new(StepKind::Data, permission.title.clone()).note("Applied").detail(permission.detail.as_ref());
        self.agent_step(key, &worker, step, cx);
        let ticket = new_key();
        self.agent_chat.approved.insert(ticket.clone(), request);
        let answered = self.call_agent_data(json!({ "type": "change", "ticket": ticket }));
        let limit = cx.background_executor().timer(REQUEST_TIMEOUT);
        let key = key.to_owned();
        cx.spawn(async move |wb, cx| {
            let result = answer(answered, limit).await;
            let _ = wb.update(cx, |wb, _| wb.agent_chat.approved.remove(&ticket));
            let text = match result {
                Ok(value) => match value["affected"].as_u64() {
                    Some(rows) => format!("Applied. {rows} rows affected."),
                    None => "Applied.".into(),
                },
                // Nobody knows whether it ran, so nobody should run it again without looking.
                Err(Failure::Abandoned) => "The database did not answer in time. The change may have been applied. Check before you propose it again.".into(),
                Err(failure) => {
                    let (error, hint) = failure.into_texts();
                    let _ = wb.update(cx, |wb, cx| wb.agent_step_failed(&key, &worker, error, cx));
                    format!("Failed: {hint}")
                }
            };
            let _ = change.reply.send(text);
        })
        .detach();
    }

    pub(super) fn agent_change_permission(&self, permission: &Approval, change: &Change, window: &Window, cx: &mut Context<Self>) -> Div {
        let (key, id) = (self.agent_chat.active().key.clone(), permission.id);
        let (label, title) = match &change.act {
            Act::Apply(_) => ("Apply", format!("Proposed Change · {}", permission.title)),
            Act::Publish(_) => ("Publish Selected", format!("Proposed Change · {}", permission.title)),
            Act::Share(share) => (share.button, permission.title.clone()),
        };
        let nothing = matches!(&change.act, Act::Publish(objects) if !objects.iter().any(|object| object.chosen));
        let mut button = |button_id: &'static str, label: &'static str, apply: bool| {
            let key = key.clone();
            self.agent_answer_button(button_id, label, apply, cx, move |wb, _, cx| wb.answer_agent_change(&key, id, apply, cx))
        };
        let buttons = div()
            .flex()
            .flex_none()
            .flex_wrap()
            .items_center()
            .gap(px(6.))
            .p(px(10.))
            .child(button("agents-change-apply", label, true).when(nothing, |button| button.opacity(0.5).aria_disabled(true)))
            .child(button("agents-change-deny", "Deny", false))
            .child(self.agent_answer_button("agents-stop", "Stop", false, cx, |wb, _, cx| wb.stop_active_agent(cx)));
        let content = match &change.act {
            Act::Publish(objects) => self.agent_objects(title, objects, &key, id, window, cx),
            // A statement, a query and a difference read as code, a request to share something else is a sentence.
            act => {
                let block = super::query_view::Block { label: None, engine: change.source.engine.clone(), text: permission.detail.clone() };
                let code: Vec<_> = (!matches!(act, Act::Share(_)) || change.note.is_some()).then_some(block).into_iter().collect();
                self.agent_detail(title, permission.detail.clone(), &code, None, window, cx)
            }
        };
        let place = self.agent_chat.project.iter().find(|known| known.source.id == change.source.id).map_or("", |known| known.place.as_str());
        let line = div().flex().flex_none().items_center().gap_2().px_3().py_1().text_size(px(12.)).text_color(self.foreground_or("descriptionForeground"));
        div()
            .flex_1()
            .min_h_0()
            .flex()
            .flex_col()
            .child(
                line.child(div().min_w_0().truncate().child([change.source.name.as_str(), change.source.engine_label(), place].into_iter().filter(|part| !part.is_empty()).collect::<Vec<_>>().join(" · ")))
                    .children(change.source.production.then(|| self.agent_production_label("agents-change-production"))),
            )
            .child(content)
            .children(change.note.clone().map(|note| {
                div()
                    .debug_selector(|| "agents-change-note".into())
                    .flex_none()
                    .px_3()
                    .pt_1()
                    .text_size(px(12.))
                    .text_color(self.foreground_or("descriptionForeground"))
                    .child(note)
            }))
            .children(change.warning.clone().map(|warning| {
                div()
                    .debug_selector(|| "agents-change-warning".into())
                    .flex_none()
                    .px_3()
                    .pt_1()
                    .text_size(px(12.))
                    .text_color(self.foreground_or("editorWarning.foreground"))
                    .child(warning)
            }))
            .child(buttons)
    }
}

#[cfg(test)]
pub(super) mod tests;
