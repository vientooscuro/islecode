//! Connected databases in a chat: the attached sources, the bridge to the extension that owns the connection,
//! and the consent for each query. The worker only waits for a text, so every way out of here either answers
//! or drops its sender.
use super::card::{Card, Loaded, MAX_ROWS, one_line, release, release_over};
use super::query_view::{blocks, query_text, source_line, source_names};
use super::view::DETAIL;
use super::*;
use agent_runtime::{DataRequest, Finished, Query, Source, Step, StepKind, StepOutcome};
use futures::{
    channel::oneshot,
    future::{Abortable, Either, select},
};
use gpui::{Div, FontWeight, MouseButton, Task};
use serde_json::{Value, json};
use std::{sync::mpsc::Sender, time::Duration};

mod explain;

/// The extension's hidden command.
pub(super) const COMMAND: &str = "_isle.databases.agent";
pub(super) const SOURCES_TIMEOUT: Duration = Duration::from_secs(5);
/// Over the extension's own limit, whose error says more.
pub(super) const REQUEST_TIMEOUT: Duration = Duration::from_secs(60);
/// Several queries, one after another for inputs of the same source, and the final one.
const COMBINE_TIMEOUT: Duration = Duration::from_secs(90);
const REMOVED: &str = "The user removed this data source. Answer now.";
pub(super) const GONE: &str = "The database connection is unavailable.";
const LATE: &str = "The database did not answer in time.";
const NO_HINT: &str = "The database reported an error. The user sees its text in the steps. It is hidden here because the rows are private.";
pub(super) const DENIED: &str = "Denied by user. Do not retry. Answer now.";
const FEEDBACK: usize = 32 * 1024;
const RECENT: usize = 4 * 1024;

/// A query that waits for the user.
pub(super) struct Pending {
    pub query: Arc<Query>,
    pub sources: Vec<Source>,
    pub reply: Sender<String>,
}

/// What holds a card.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) enum Place {
    Chat(String),
    Tab,
    Board(PathBuf),
}

impl Pending {
    /// One production database makes the whole query one.
    fn production(&self) -> bool {
        self.sources.iter().any(|source| source.production)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Consent {
    Deny,
    /// The rows stay on this computer, the agent learns their shape.
    Show,
    Share,
    ShareTurn,
    /// Every read of these sources in this project, until the user takes it back on the chip.
    ShareProject,
}

pub(super) enum Failure {
    /// Nobody waits for the answer any more, so the database should stop too.
    Abandoned,
    /// The text for the user, and the one a provider may read while the rows are private.
    Refused { error: String, hint: String },
}

impl Failure {
    /// A text of the workbench's own, which holds nothing from the database.
    fn own(text: impl Into<String>) -> Self {
        let error = text.into();
        Self::Refused { hint: error.clone(), error }
    }

    pub(super) fn into_texts(self) -> (String, String) {
        match self {
            Self::Refused { error, hint } => (error, hint),
            Self::Abandoned => (LATE.into(), LATE.into()),
        }
    }
}

type Reply = oneshot::Receiver<Result<Value, Value>>;

pub(super) async fn answer(reply: Reply, limit: impl Future<Output = ()> + Unpin) -> Result<Value, Failure> {
    let gone = || Failure::own(GONE);
    match select(reply, limit).await {
        Either::Left((Ok(Ok(value)), _)) => match value["error"].as_str() {
            Some(error) => Err(Failure::Refused {
                error: one_line(error, 1000),
                // A database error can quote a value of a row, so without a hint its text stays with the user.
                hint: value["hint"].as_str().map_or_else(|| NO_HINT.into(), |hint| one_line(hint, 1000)),
            }),
            None if value.is_object() => Ok(value),
            None => Err(gone()),
        },
        Either::Left(_) => Err(gone()),
        Either::Right(_) => Err(Failure::Abandoned),
    }
}

/// The source as it is connected now. A new login changes the id but not the name and the engine.
pub(super) fn resolve(sources: &[Source], wanted: &Source) -> Option<Source> {
    let mut same = sources.iter().filter(|source| source.name == wanted.name && source.engine == wanted.engine);
    let found = sources.iter().find(|source| source.id == wanted.id);
    found.or_else(|| same.next().filter(|_| same.next().is_none())).cloned()
}

/// The sources as they are connected now, or the first that is not.
pub(super) fn resolve_all(sources: &[Source], wanted: &[Source]) -> Result<Vec<Source>, Source> {
    wanted
        .iter()
        .map(|wanted| {
            resolve(sources, wanted)
                .map(|found| Source {
                    alias: wanted.alias.clone(),
                    ..found
                })
                .ok_or_else(|| wanted.clone())
        })
        .collect()
}

/// `kind` is `query` or `check`, which has one form for both kinds of query.
fn query_request(kind: &str, sources: &[Source], query: &Query) -> Value {
    let part = |source: Option<&Source>, text: &str, item: &Option<String>| {
        let mut part = json!({ "source": source.map(|source| &source.id), "text": text });
        if let Some(item) = item {
            part["item"] = json!({ "name": item });
        }
        part
    };
    if query.inputs.is_empty() {
        let mut request = part(sources.first(), &query.text, &query.item);
        request["type"] = kind.into();
        return request;
    }
    let input = |input: &agent_runtime::Input| {
        let mut part = part(sources.get(input.source), &input.text, &input.item);
        part["name"] = input.name.clone().into();
        part
    };
    let inputs: Vec<_> = query.inputs.iter().map(input).collect();
    json!({ "type": if kind == "query" { "combine" } else { kind }, "inputs": inputs, "text": query.text })
}

pub(super) fn query_timeout(query: &Query) -> Duration {
    if query.inputs.is_empty() { REQUEST_TIMEOUT } else { COMBINE_TIMEOUT }
}

pub(super) fn bounded(mut text: String, cut: bool) -> String {
    if cut || text.len() > FEEDBACK {
        text.truncate(text.floor_char_boundary(FEEDBACK));
        text.push_str("\n[truncated]");
    }
    text
}

pub(super) fn object_name(item: &Value) -> String {
    let name = item["name"].as_str().unwrap_or_default();
    item["schema"]
        .as_str()
        .filter(|schema| !schema.is_empty())
        .map_or_else(|| name.to_owned(), |schema| format!("{schema}.{name}"))
}

fn object_list(reply: &Value) -> String {
    let mut text = String::new();
    for item in reply["items"].as_array().into_iter().flatten().take(400) {
        text.push_str(&format!("{} ({})\n", object_name(item), item["kind"].as_str().unwrap_or("Table")));
    }
    if text.is_empty() {
        return "No objects match.".into();
    }
    bounded(text, reply["truncated"] == true)
}

fn object_columns(reply: &Value) -> String {
    let mut text = String::new();
    for item in reply["items"].as_array().into_iter().flatten() {
        text.push_str(&format!("{}\n", object_name(item)));
        for column in item["columns"].as_array().into_iter().flatten() {
            text.push_str(&format!(
                "  {} {}",
                column["name"].as_str().unwrap_or_default(),
                column["type"].as_str().unwrap_or("unknown")
            ));
            if column["key"] == true {
                text.push_str(" key");
            }
            if column["nullable"] == true {
                text.push_str(" null");
            }
            if let Some(target) = column["references"].as_str() {
                text.push_str(&format!(" references {target}"));
            }
            text.push('\n');
            if text.len() > FEEDBACK {
                return bounded(text, true);
            }
        }
    }
    if text.is_empty() { "Nothing to describe.".into() } else { text }
}

impl Session {
    pub(super) fn cards_mut(&mut self) -> impl Iterator<Item = &mut Card> {
        self.turns.iter_mut().flat_map(|turn| &mut turn.cards)
    }

    fn holds(&self, sources: &[Source]) -> bool {
        sources.iter().all(|wanted| self.sources.iter().any(|source| source.id == wanted.id))
    }

    /// The prompt of a turn with sources. Such a turn is never resumed by the provider's CLI, whose own log would
    /// keep the shared rows, so it brings the earlier messages and queries along.
    pub(super) fn data_prompt(&self, question: &str, share_local: bool) -> String {
        let mut recent = Vec::new();
        let mut left = RECENT;
        for (card, text) in self
            .turns
            .iter()
            .rev()
            .flat_map(|turn| turn.cards.iter().rev())
            .filter_map(|card| Some((card, self.recent_query(card)?)))
            .take(3)
        {
            let Some(rest) = left.checked_sub(text.len()) else { break };
            left = rest;
            recent.push(format!("{}\n{text}\n", card.query.show.title));
        }
        let mut prompt = String::new();
        if !recent.is_empty() {
            recent.reverse();
            prompt = format!("Queries already run in this chat, for reference:\n{}\n", recent.join("\n"));
        }
        prompt + &self.replay(question, self.provider, share_local)
    }

    /// An earlier query under the aliases of now, `None` when one of its databases is no longer attached.
    fn recent_query(&self, card: &Card) -> Option<String> {
        let alias = |index: usize| {
            let wanted = card.sources.get(index)?;
            self.sources.iter().find(|source| source.same(wanted)).map(|source| source.alias.as_str())
        };
        let query = &card.query;
        if query.inputs.is_empty() {
            return Some(format!("{}: {}", alias(0)?, query.text));
        }
        let mut text = String::new();
        for input in &query.inputs {
            text.push_str(&format!("{} from {}: {}\n", input.name, alias(input.source)?, input.text));
        }
        Some(text + "Final query: " + &query.text)
    }
}

impl Workbench {
    pub(super) fn call_agent_data(&self, request: Value) -> Reply {
        self.host.call("ExtHostCommands", "$executeContributedCommand", vec![json!(COMMAND), request])
    }

    /// Lets the extension refuse a query. It answers without touching the database.
    pub(super) fn call_agent_check(&self, sources: &[Source], query: &Query) -> Reply {
        self.call_agent_data(query_request("check", sources, query))
    }

    pub(super) fn call_agent_query(&self, sources: &[Source], query: &Query, id: &str) -> Reply {
        let mut request = query_request("query", sources, query);
        request["limit"] = MAX_ROWS.into();
        request["id"] = id.into();
        self.call_agent_data(request)
    }

    pub(super) fn cancel_agent_query(&self, sources: &[Source], id: &str) {
        drop(self.call_agent_data(json!({ "type": "cancel", "source": sources.first().map(|source| &source.id), "id": id })));
    }

    /// Asks whether the attached sources are still connected, then sends the draft. At once when there is nothing to ask.
    pub(super) fn with_agent_sources(&mut self, cx: &mut Context<Self>, send: impl FnOnce(&mut Self, &mut Context<Self>) + 'static) {
        let chat = &self.agent_chat;
        let session = chat.active();
        let sources = session.sources.clone();
        if sources.is_empty() || !session.available() || session.detail.is_some() || chat.input_view.marked.is_some() || !self.agent_can_run(session) {
            return send(self, cx);
        }
        let Ok(question) = session.question() else { return send(self, cx) };
        let known = self.agent_sources(cx);
        let session = self.agent_chat.active_mut();
        session.loading = true;
        session.notice = None;
        let origin = session.generation.clone();
        cx.spawn(async move |wb, cx| {
            let known = known.await;
            let found = resolve_all(&known.connected, &sources);
            let _ = wb.update(cx, |wb, cx| {
                wb.agent_chat.sources.open = known.open;
                let active = Arc::ptr_eq(&origin, &wb.agent_chat.active().generation);
                let Some(session) = wb.agent_chat.chats.iter_mut().find(|s| Arc::ptr_eq(&s.generation, &origin)) else {
                    return;
                };
                session.loading = false;
                if session.sources != sources || !active || session.question().as_ref() != Ok(&question) {
                    session.notice = Some("The draft changed while the data sources were checked. Send again.".into());
                } else {
                    match found {
                        Ok(found) => {
                            session.sources = found;
                            send(wb, cx);
                        }
                        Err(source) => session.offer_reconnect(format!("Reconnect {} or remove it.", source.name), source, None),
                    }
                }
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }

    /// `agent_message` checked that `worker` still runs in this chat. A return drops the reply, which ends the turn.
    pub(super) fn agent_data_request(&mut self, key: &str, worker: &Arc<AtomicBool>, request: DataRequest, reply: Sender<String>, cx: &mut Context<Self>) {
        let Some(session) = self.agent_chat.find_mut(key) else { return };
        let attached = session.attached(request.sources());
        let (Some(job), Some(turn)) = (session.job.as_mut(), session.turns.last_mut()) else {
            return;
        };
        let Some(sources) = attached.filter(|_| request.sources().iter().all(|id| job.sources.contains(id))) else {
            let _ = reply.send(REMOVED.into());
            return;
        };
        // The steps name the database once there is a choice.
        let place = if session.sources.len() > 1 {
            format!(" · {}", source_names(&sources))
        } else {
            String::new()
        };
        let (label, request, format): (String, Value, fn(&Value) -> String) = match request {
            DataRequest::Query { query, .. } => {
                self.check_agent_query(
                    key,
                    worker,
                    Pending {
                        query: Arc::new(query),
                        sources,
                        reply,
                    },
                    cx,
                );
                return;
            }
            DataRequest::Tables { source, filter } => (
                if filter.is_empty() {
                    format!("List Tables{place}")
                } else {
                    format!("List Tables{place} · {filter}")
                },
                json!({ "type": "schema", "source": source, "filter": filter, "all": self.database_project }),
                object_list,
            ),
            DataRequest::Describe { source, items } => (
                format!("Describe{place} · {}", items.iter().map(object_name).collect::<Vec<_>>().join(", ")),
                json!({ "type": "describe", "source": source, "items": items }),
                object_columns,
            ),
            DataRequest::Explain { text, item, tables, .. } => {
                if let Some(source) = sources.into_iter().next() {
                    self.agent_explain_request(key, worker, source, text, item, tables, reply, cx);
                }
                return;
            }
            request => {
                if let Some(source) = sources.into_iter().next() {
                    self.agent_project_request(key, worker, source, request, reply, cx);
                }
                return;
            }
        };
        job.label = one_line(&label, 80);
        turn.trail.push(Step::new(StepKind::Data, label));
        let answered = self.call_agent_data(request);
        let limit = cx.background_executor().timer(REQUEST_TIMEOUT);
        cx.notify();
        let (key, worker) = (key.to_owned(), worker.clone());
        // The worker leaves on its own after a stop and then ignores this answer.
        cx.spawn(async move |wb, cx| {
            let (error, hint) = match answer(answered, limit).await {
                Ok(value) => {
                    let _ = reply.send(cx.background_spawn(async move { format(&value) }).await);
                    return;
                }
                Err(failure) => failure.into_texts(),
            };
            let _ = reply.send(format!("Failed: {hint}"));
            let _ = wb.update(cx, |wb, cx| {
                let Some(session) = wb.agent_chat.find_mut(&key) else { return };
                if session.job.as_ref().is_some_and(|job| Arc::ptr_eq(&job.cancel, &worker))
                    && let Some(turn) = session.turns.last_mut()
                {
                    turn.trail.settle(Finished {
                        outcome: StepOutcome::Failed,
                        output: error,
                        ..Default::default()
                    });
                    cx.notify();
                }
            });
        })
        .detach();
    }

    /// Lets the extension refuse a query before the user is asked. It answers without touching the database.
    fn check_agent_query(&mut self, key: &str, worker: &Arc<AtomicBool>, pending: Pending, cx: &mut Context<Self>) {
        let answered = self.call_agent_check(&pending.sources, &pending.query);
        let limit = cx.background_executor().timer(SOURCES_TIMEOUT);
        let (key, worker) = (key.to_owned(), worker.clone());
        cx.spawn(async move |wb, cx| {
            let refusal = match answer(answered, limit).await {
                Ok(_) => None,
                // An older extension checks only when it runs the query.
                Err(Failure::Refused { error, .. }) if error.starts_with("Unknown request") => None,
                Err(failure) => Some(failure.into_texts()),
            };
            let _ = wb.update(cx, |wb, cx| {
                let granted = wb.agent_reads_granted(&pending.sources);
                let permitted = wb.agent_chat.find(&key).is_some_and(|s| wb.agent_can_run(s) && !s.stopped());
                let Some(session) = wb.agent_chat.find_mut(&key).filter(|_| permitted) else {
                    return;
                };
                let attached = session.holds(&pending.sources);
                let (Some(job), Some(turn)) = (session.job.as_mut(), session.turns.last_mut()) else {
                    return;
                };
                if !Arc::ptr_eq(&job.cancel, &worker) {
                    return;
                }
                if !attached {
                    let _ = pending.reply.send(REMOVED.into());
                } else if let Some((error, hint)) = refusal {
                    let shared = granted || job.shares(&pending.sources);
                    turn.trail.push(
                        Step::new(StepKind::Data, format!("Query Blocked · {}", pending.query.show.title))
                            .detail(query_text(&pending.query, &pending.sources))
                            .failed(error.clone()),
                    );
                    let _ = pending.reply.send(format!("Query refused: {}", if shared { error } else { hint }));
                } else if granted || job.shares(&pending.sources) {
                    wb.run_agent_query(&key, &worker, pending, true, cx);
                } else {
                    turn.trail.close();
                    job.permission = Some(Approval {
                        step: None,
                        title: pending.query.show.title.clone(),
                        detail: query_text(&pending.query, &pending.sources).into(),
                        read_only: false,
                        reply: Answer::Query(pending),
                        id: next_permission(),
                    });
                    session.detail = None;
                }
                cx.notify();
            });
        })
        .detach();
    }

    pub(super) fn answer_agent_query(&mut self, key: &str, id: u64, consent: Consent, cx: &mut Context<Self>) {
        let permitted = self.agent_chat.find(key).is_some_and(|s| self.agent_can_run(s) && !s.stopped());
        let Some(session) = self.agent_chat.find_mut(key) else { return };
        let held = session
            .job
            .as_ref()
            .and_then(|job| job.permission.as_ref())
            .is_some_and(|permission| match &permission.reply {
                Answer::Query(pending) => session.holds(&pending.sources),
                Answer::File(_) | Answer::Change(_) => false,
            });
        let Some(job) = session.job.as_mut() else { return };
        let Some(permission) = job.permission.take_if(|p| p.id == id && matches!(p.reply, Answer::Query(_))) else {
            return;
        };
        let Answer::Query(pending) = permission.reply else { return };
        cx.notify();
        // An approval belongs to the sources it named.
        if !held {
            let _ = pending.reply.send(REMOVED.into());
            return;
        }
        if !permitted || consent == Consent::Deny {
            if let Some(turn) = session.turns.last_mut() {
                turn.trail.push(
                    Step::new(StepKind::Data, permission.title.clone())
                        .detail(query_text(&pending.query, &pending.sources))
                        .denied(),
                );
            }
            let _ = pending.reply.send(DENIED.into());
            return;
        }
        // A join shares all of its sources or none: one production database keeps the consent to this query.
        if consent == Consent::ShareTurn && !pending.production() {
            job.share_rows.extend(pending.sources.iter().map(|source| source.id.clone()));
        }
        let worker = job.cancel.clone();
        if consent == Consent::ShareProject {
            self.set_agent_reads(&pending.sources, true);
        }
        self.run_agent_query(key, &worker, pending, consent != Consent::Show, cx);
    }

    fn run_agent_query(&mut self, key: &str, worker: &Arc<AtomicBool>, pending: Pending, share: bool, cx: &mut Context<Self>) {
        let id = new_key();
        let answered = self.call_agent_query(&pending.sources, &pending.query, &id);
        let limit = cx.background_executor().timer(query_timeout(&pending.query));
        let Some(session) = self.agent_chat.find_mut(key) else { return };
        let (Some(job), Some(turn)) = (session.job.as_mut(), session.turns.last_mut()) else {
            return;
        };
        // Stop, a closed chat and lost trust all go through Job::stop, which aborts this.
        let (abort, registration) = AbortHandle::new_pair();
        job.check_abort = Some(abort);
        job.label = format!("Running Query · {}", pending.query.show.title);
        let rows = if share { "Rows Shared" } else { "Rows Private" };
        turn.trail.push(
            Step::new(StepKind::Data, pending.query.show.title.clone())
                .note(rows)
                .detail(query_text(&pending.query, &pending.sources)),
        );
        cx.notify();
        let (key, worker) = (key.to_owned(), worker.clone());
        cx.spawn(async move |wb, cx| {
            let result = Abortable::new(answer(answered, limit), registration).await.unwrap_or(Err(Failure::Abandoned));
            let query = pending.query.clone();
            let result = match result {
                Ok(value) => cx
                    .background_spawn(async move {
                        let loaded = Loaded::new(value, &query)?;
                        let feedback = loaded.feedback(&query, share);
                        Ok((Arc::new(loaded), feedback))
                    })
                    .await
                    .map_err(|error: String| Failure::own(error)),
                Err(failure) => Err(failure),
            };
            let _ = wb.update(cx, |wb, cx| {
                if matches!(result, Err(Failure::Abandoned)) {
                    wb.cancel_agent_query(&pending.sources, &id);
                }
                wb.finish_agent_query(&key, &worker, pending, share, result, cx);
            });
        })
        .detach();
    }

    fn finish_agent_query(
        &mut self,
        key: &str,
        worker: &Arc<AtomicBool>,
        pending: Pending,
        share: bool,
        result: Result<(Arc<Loaded>, String), Failure>,
        cx: &mut Context<Self>,
    ) {
        let permitted = self.agent_chat.find(key).is_some_and(|s| self.agent_can_run(s) && !s.stopped());
        let Some(session) = self.agent_chat.find_mut(key).filter(|_| permitted) else {
            return;
        };
        if !session.job.as_ref().is_some_and(|job| Arc::ptr_eq(&job.cancel, worker)) {
            return;
        }
        let attached = session.holds(&pending.sources);
        let Some(turn) = session.turns.last_mut() else { return };
        let feedback = match result {
            _ if !attached => REMOVED.into(),
            Ok((loaded, feedback)) => {
                let card = Card::new(pending.query, pending.sources, loaded, share);
                let id = card.id;
                turn.cards.push(card);
                release(session.cards_mut());
                if self.agent_chat.active().key == key {
                    self.agent_chat.reveal.set(Some(id));
                }
                feedback
            }
            Err(failure) => {
                let (error, hint) = failure.into_texts();
                turn.trail.settle(Finished {
                    outcome: StepOutcome::Failed,
                    output: error.clone(),
                    ..Default::default()
                });
                format!("Query failed: {}", if share { error } else { hint })
            }
        };
        let _ = pending.reply.send(feedback);
        self.agent_cards_changed(key, cx);
    }

    /// The turns' heights changed: the new card's, and those of the cards it released.
    pub(super) fn agent_cards_changed(&mut self, key: &str, cx: &mut Context<Self>) {
        if self.agent_chat.active().key == key {
            self.agent_chat.list.remeasure_items(0..self.agent_chat.active().turns.len());
        }
        cx.notify();
    }

    pub(super) fn agent_card_mut(&mut self, id: u64) -> Option<(Place, &mut Card)> {
        let AgentChat { chats, tabs, boards, .. } = &mut *self.agent_chat;
        let chat = chats.iter_mut().find_map(|session| {
            let Session { key, turns, .. } = session;
            let card = turns.iter_mut().flat_map(|turn| &mut turn.cards).find(|card| card.id == id)?;
            Some((Place::Chat(key.clone()), card))
        });
        chat.or_else(|| tabs.iter_mut().find(|card| card.id == id).map(|card| (Place::Tab, card)))
            .or_else(|| {
                boards.iter_mut().find_map(|board| {
                    let card = board.cards.iter_mut().find(|card| card.id == id)?;
                    Some((Place::Board(board.path.clone()), card))
                })
            })
    }

    /// After a card's rows came or went: draws what shows it and keeps its page within the budget.
    pub(super) fn agent_place_changed(&mut self, place: &Place, cx: &mut Context<Self>) {
        match place {
            Place::Chat(key) => {
                if let Some(session) = self.agent_chat.find_mut(key) {
                    release(session.cards_mut());
                }
                self.agent_cards_changed(key, cx);
            }
            Place::Tab => {
                release(self.agent_chat.tabs.iter_mut());
                cx.notify();
            }
            Place::Board(path) => {
                if let Some(board) = self.agent_chat.boards.iter_mut().find(|board| board.path == *path) {
                    release_over(board.cards.iter_mut(), super::board::MAX_CARDS);
                }
                cx.notify();
            }
        }
    }

    /// The user's own refresh, which on a board needs its queries approved first.
    pub(super) fn refresh_agent_card(&mut self, id: u64, cx: &mut Context<Self>) {
        match self.agent_card_mut(id) {
            Some((Place::Board(path), _)) => self.refresh_board(&path, Some(id), cx),
            Some(_) => self.run_agent_card(id, cx).detach(),
            None => (),
        }
    }

    /// Reads a card's rows again. The press is the user's consent and the agent learns nothing of it.
    pub(super) fn run_agent_card(&mut self, id: u64, cx: &mut Context<Self>) -> Task<()> {
        let trusted = self.workspace_trust.is_trusted();
        let Some((place, card)) = self.agent_card_mut(id).filter(|(_, card)| card.approved && !card.running) else {
            return Task::ready(());
        };
        if !trusted {
            let reason = Some("Trust the workspace to run this query.".to_owned());
            match place {
                Place::Chat(_) => self.agent_chat.active_mut().notice = reason,
                _ => card.problem = reason,
            }
            cx.notify();
            return Task::ready(());
        }
        card.running = true;
        let (query, wanted) = (card.query.clone(), card.sources.clone());
        let sources = self.agent_sources(cx);
        cx.notify();
        cx.spawn(async move |wb, cx| {
            let mut missing = None;
            let result = match resolve_all(&sources.await.connected, &wanted) {
                Err(source) => {
                    missing = Some(source);
                    Err(None)
                }
                Ok(sources) => {
                    let request = new_key();
                    let Ok((answered, limit)) = wb.update(cx, |wb, cx| {
                        (
                            wb.call_agent_query(&sources, &query, &request),
                            cx.background_executor().timer(query_timeout(&query)),
                        )
                    }) else {
                        return;
                    };
                    match answer(answered, limit).await {
                        Ok(value) => cx
                            .background_spawn(async move { Loaded::new(value, &query) })
                            .await
                            .map(|loaded| (sources, Arc::new(loaded)))
                            .map_err(Some),
                        Err(failure) => {
                            if matches!(failure, Failure::Abandoned) {
                                let _ = wb.update(cx, |wb, _| wb.cancel_agent_query(&sources, &request));
                            }
                            Err(Some(failure.into_texts().0))
                        }
                    }
                }
            };
            let _ = wb.update(cx, |wb, cx| {
                let trusted = wb.workspace_trust.is_trusted();
                let Some((place, card)) = wb.agent_card_mut(id) else { return };
                card.running = false;
                let notice = match result {
                    Ok(_) if !trusted => Some("Workspace trust changed. The rows were discarded.".into()),
                    Ok((sources, loaded)) => {
                        card.replace(sources, loaded);
                        None
                    }
                    Err(error) => error,
                };
                match &place {
                    Place::Chat(key) => {
                        let Some(session) = wb.agent_chat.find_mut(key) else { return };
                        match missing {
                            Some(source) => session.offer_reconnect(format!("Reconnect {} to run this query again.", source.name), source, Some(id)),
                            None => session.notice = notice,
                        }
                    }
                    _ => {
                        card.missing = missing;
                        card.problem = notice;
                    }
                }
                wb.agent_place_changed(&place, cx);
            });
        })
    }

    pub(super) fn agent_query_permission(&self, permission: &Approval, pending: &Pending, window: &Window, cx: &mut Context<Self>) -> Div {
        let muted = self.foreground_or("descriptionForeground");
        self.text_selection.begin(DETAIL);
        let query = div()
            .id("agents-query-text")
            .mx_2()
            .on_mouse_down(MouseButton::Left, |_, window, cx| window.blur(cx))
            .child(self.agent_query_blocks(DETAIL, &blocks(&pending.query, &pending.sources), window));
        let query = self.text_selection_root(DETAIL, query, cx);
        let (key, id) = (self.agent_chat.active().key.clone(), permission.id);
        let mut button = |button_id: &'static str, label: &'static str, consent| {
            let key = key.clone();
            self.agent_answer_button(button_id, label, consent == Consent::Show, cx, move |wb, _, cx| {
                wb.answer_agent_query(&key, id, consent, cx)
            })
        };
        let buttons = div()
            .flex()
            .flex_none()
            .flex_wrap()
            .items_center()
            .gap(px(6.))
            .p(px(10.))
            .child(button("agents-query-show", "Run and Show Me", Consent::Show))
            .child(button("agents-query-share", "Run and Share Rows", Consent::Share))
            .when(!pending.production(), |buttons| {
                buttons.child(button("agents-query-share-turn", "Share Rows This Turn", Consent::ShareTurn))
            })
            .when(self.agent_grantable(&pending.sources), |buttons| {
                buttons.child(button("agents-query-share-project", "Always in This Project", Consent::ShareProject))
            })
            .child(button("agents-deny", "Deny", Consent::Deny))
            .child(self.agent_answer_button("agents-stop", "Stop", false, cx, |wb, _, cx| wb.stop_active_agent(cx)));
        let provider = self.agent_at_work(&key);
        div()
            .flex_1()
            .min_h_0()
            .flex()
            .flex_col()
            .child(
                div()
                    .flex_none()
                    .px_3()
                    .py_1()
                    .child(
                        div()
                            .truncate()
                            .text_color(self.foreground_or("textLink.foreground"))
                            .font_weight(FontWeight::SEMIBOLD)
                            .child(format!("{} · {}", if pending.query.inputs.is_empty() { "Run Query" } else { "Join Databases" }, permission.title)),
                    )
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap_2()
                            .text_size(px(12.))
                            .text_color(muted)
                            .child(div().min_w_0().child(match (&pending.query.item, pending.sources.as_slice()) {
                                (Some(_), sources) => source_line(&pending.query, sources),
                                (None, [source]) => format!("{} · {} · Read-Only", source.name, source.engine_label()),
                                (None, sources) => format!("{} · Read-Only, Joined on This Computer", source_names(sources)),
                            }))
                            .children(pending.production().then(|| self.agent_production_label("agents-query-production"))),
                    ),
            )
            .child(self.scrollable(DETAIL, None, div().id("agents-query-scroll").child(query), cx).flex_1())
            .child(
                div()
                    .flex_none()
                    .px_3()
                    .pt_1()
                    .text_size(px(12.))
                    .line_height(px(16.))
                    .text_color(muted)
                    .child(if pending.query.inputs.is_empty() {
                        format!("Share Rows sends up to 100 rows to {provider}. Show Me sends only the columns and the row count.")
                    } else {
                        format!("Share Rows sends up to 100 rows of the result to {provider}. With Show Me the rows of every source stay on this computer, and only columns and row counts are sent.")
                    }),
            )
            .child(buttons)
    }
}

#[cfg(test)]
pub(super) mod tests;

#[test]
fn a_reconnected_source_is_found_by_name_only_when_it_is_the_only_one() {
    let source = |id: &str, name: &str| Source {
        id: id.into(),
        name: name.into(),
        engine: "sqlite".into(),
        production: false,
        alias: String::new(),
    };
    let wanted = source("1", "Shop");
    assert_eq!(resolve(&[source("2", "Shop"), source("1", "Shop")], &wanted), Some(wanted.clone()));
    assert_eq!(resolve(&[source("2", "Shop"), source("3", "Other")], &wanted), Some(source("2", "Shop")));
    assert_eq!(resolve(&[source("2", "Shop"), source("3", "Shop")], &wanted), None);
    assert_eq!(resolve(&[], &wanted), None);
}
