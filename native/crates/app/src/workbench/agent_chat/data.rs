//! A connected database in a chat: the attached source, the bridge to the extension that owns the connection,
//! and the consent for each query. The worker only waits for a text, so every way out of here either answers
//! or drops its sender.
use super::super::{HoverContent, HoverOptions, editor_options::FONT_FAMILY, editor_view::font_info::resolve_family};
use super::card::{Card, Loaded, MAX_ROWS, one_line, release};
use super::view::DETAIL;
use super::*;
use agent_runtime::{DataRequest, Query, Source};
use futures::{
    channel::oneshot,
    future::{Abortable, Either, select},
};
use gpui::{Div, FontWeight, MouseButton, Role};
use serde_json::{Value, json};
use std::{sync::mpsc::Sender, time::Duration};

/// The extension's hidden command. An extension that is not running has no sources.
const COMMAND: &str = "_isle.databases.agent";
const SOURCES_TIMEOUT: Duration = Duration::from_secs(5);
/// Over the extension's own limit, whose error says more.
const REQUEST_TIMEOUT: Duration = Duration::from_secs(60);
const REMOVED: &str = "The user removed the data source. Answer now.";
const DENIED: &str = "Denied by user. Do not retry. Answer now.";
const FEEDBACK: usize = 32 * 1024;
const RECENT: usize = 4 * 1024;

/// A query that waits for the user.
pub(super) struct Pending {
    pub query: Arc<Query>,
    pub source: Source,
    pub reply: Sender<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Consent {
    Deny,
    /// The rows stay on this computer, the agent learns their shape.
    Show,
    Share,
    ShareTurn,
}

enum Failure {
    /// Nobody waits for the answer any more, so the database should stop too.
    Abandoned,
    Refused(String),
}

type Reply = oneshot::Receiver<Result<Value, Value>>;

async fn answer(reply: Reply, limit: impl Future<Output = ()> + Unpin) -> Result<Value, Failure> {
    let gone = || Failure::Refused("The database connection is unavailable.".into());
    match select(reply, limit).await {
        Either::Left((Ok(Ok(value)), _)) => match value["error"].as_str() {
            Some(error) => Err(Failure::Refused(one_line(error, 1000))),
            None if value.is_object() => Ok(value),
            None => Err(gone()),
        },
        Either::Left(_) => Err(gone()),
        Either::Right(_) => Err(Failure::Abandoned),
    }
}

/// The source as it is connected now. A new login changes the id but not the name and the engine.
fn resolve(sources: &[Source], wanted: &Source) -> Option<Source> {
    let mut same = sources.iter().filter(|source| source.name == wanted.name && source.engine == wanted.engine);
    let found = sources.iter().find(|source| source.id == wanted.id);
    found.or_else(|| same.next().filter(|_| same.next().is_none())).cloned()
}

fn query_request(kind: &str, source: &Source, query: &Query) -> Value {
    let mut request = json!({ "type": kind, "source": source.id, "text": query.text });
    if let Some(item) = &query.item {
        request["item"] = json!({ "name": item });
    }
    request
}

fn bounded(mut text: String, cut: bool) -> String {
    if cut || text.len() > FEEDBACK {
        text.truncate(text.floor_char_boundary(FEEDBACK));
        text.push_str("\n[truncated]");
    }
    text
}

fn object_name(item: &Value) -> String {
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

/// A database error can quote a value, as in `invalid input syntax for type integer: "…"`. Rows the user kept
/// private must not leave that way, so only what the query itself says stays readable.
fn without_values(error: &str, query: &str) -> String {
    const QUOTES: [char; 3] = ['\'', '"', '`'];
    // A whole word of the query, so that a value never passes for a part of one.
    let known = |text: &str, after: &str| {
        let ends = |c: Option<char>| !c.is_some_and(|c| c.is_alphanumeric() || c == '_');
        let whole = |(at, _)| ends(query[..at].chars().next_back()) && ends(query[at + text.len()..].chars().next());
        ends(after.chars().next()) && query.match_indices(text).any(whole)
    };
    let line = error.lines().next().unwrap_or_default();
    let mut out = String::new();
    let mut rest = line;
    while let Some(open) = rest.find(QUOTES) {
        let quote = rest[open..].chars().next().unwrap_or_default();
        let inner = &rest[open + 1..];
        match inner.find(quote).filter(|&close| known(&inner[..close], &inner[close + 1..])) {
            Some(close) => {
                out.push_str(&rest[..open + close + 2]);
                rest = &inner[close + 1..];
            }
            None => {
                // A value may hold quotes of its own: hide up to the last one.
                out.push_str(&rest[..open]);
                out.push('…');
                rest = inner.rfind(QUOTES).map_or("", |last| &inner[last + 1..]);
                break;
            }
        }
    }
    out.push_str(rest);
    let mut safe = String::new();
    let mut rest = out.as_str();
    while let Some(start) = rest.find(|c: char| c.is_ascii_digit()) {
        let end = rest[start..].find(|c: char| !c.is_ascii_digit()).map_or(rest.len(), |len| start + len);
        safe.push_str(&rest[..start]);
        safe.push_str(if known(&rest[start..end], &rest[end..]) { &rest[start..end] } else { "…" });
        rest = &rest[end..];
    }
    safe + rest
}

impl Session {
    pub(super) fn cards_mut(&mut self) -> impl Iterator<Item = &mut Card> {
        self.turns.iter_mut().flat_map(|turn| &mut turn.cards)
    }

    /// The prompt of a turn with a source. Such a turn is never resumed by the provider's CLI, whose own log would
    /// keep the shared rows, so it brings the earlier messages and queries along.
    pub(super) fn data_prompt(&self, question: &str, source: &Source) -> String {
        let mut recent = Vec::new();
        let mut left = RECENT;
        for card in self
            .turns
            .iter()
            .rev()
            .flat_map(|turn| turn.cards.iter().rev())
            .filter(|card| card.source.engine == source.engine)
            .take(3)
        {
            let Some(rest) = left.checked_sub(card.query.text.len()) else { break };
            left = rest;
            recent.push(format!("{}\n{}\n", card.query.show.title, card.query.text));
        }
        let mut prompt = String::new();
        if !recent.is_empty() {
            recent.reverse();
            prompt = format!("Queries already run in this chat, for reference:\n{}\n", recent.join("\n"));
        }
        prompt + &self.replay(question)
    }
}

impl Workbench {
    fn call_agent_data(&self, request: Value) -> Reply {
        self.host.call("ExtHostCommands", "$executeContributedCommand", vec![json!(COMMAND), request])
    }

    fn call_agent_query(&self, source: &Source, query: &Query, id: &str) -> Reply {
        let mut request = query_request("query", source, query);
        request["limit"] = MAX_ROWS.into();
        request["id"] = id.into();
        self.call_agent_data(request)
    }

    fn cancel_agent_query(&self, source: &Source, id: &str) {
        drop(self.call_agent_data(json!({ "type": "cancel", "source": source.id, "id": id })));
    }

    /// The connected databases, none when the extension does not answer.
    pub(super) fn agent_sources(&self, cx: &Context<Self>) -> impl Future<Output = Vec<Source>> + use<> {
        let reply = self.call_agent_data(json!({ "type": "sources" }));
        let limit = cx.background_executor().timer(SOURCES_TIMEOUT);
        async move {
            let Ok(reply) = answer(reply, limit).await else { return Vec::new() };
            let text = |value: &Value| value.as_str().filter(|text| !text.is_empty()).map(str::to_owned);
            let source = |entry: &Value| {
                Some(Source {
                    id: text(&entry["id"])?,
                    name: one_line(&text(&entry["name"])?, 80),
                    engine: text(&entry["engine"])?,
                })
            };
            reply["sources"].as_array().into_iter().flatten().filter_map(source).collect()
        }
    }

    pub(super) fn attach_agent_source(&mut self, source: Source) {
        let session = self.agent_chat.active_mut();
        if session.shared.is_some() {
            session.notice = Some("Shared chats cannot use a data source. Start a private chat with New Chat.".into());
            return;
        }
        session.source = Some(source);
        session.notice = None;
    }

    /// Asks whether the attached source is still connected, then sends. False when there is nothing to ask.
    pub(super) fn verify_agent_source(&mut self, collaborate: bool, autonomous: bool, cx: &mut Context<Self>) -> bool {
        let chat = &self.agent_chat;
        let session = chat.active();
        let Some(source) = session.source.clone() else { return false };
        if !session.available() || session.detail.is_some() || chat.input_view.marked.is_some() || !self.agent_can_run(session) {
            return false;
        }
        let Ok(question) = session.question() else { return false };
        let sources = self.agent_sources(cx);
        let session = self.agent_chat.active_mut();
        session.loading = true;
        session.notice = None;
        let origin = session.generation.clone();
        cx.spawn(async move |wb, cx| {
            let found = resolve(&sources.await, &source);
            let _ = wb.update(cx, |wb, cx| {
                let active = Arc::ptr_eq(&origin, &wb.agent_chat.active().generation);
                let Some(session) = wb.agent_chat.chats.iter_mut().find(|s| Arc::ptr_eq(&s.generation, &origin)) else {
                    return;
                };
                session.loading = false;
                if session.source.as_ref() != Some(&source) || !active || session.question().as_ref() != Ok(&question) {
                    session.notice = Some("The draft changed while the data source was checked. Send again.".into());
                } else if let Some(found) = found {
                    session.source = Some(found);
                    wb.start_agent_request(collaborate, autonomous, cx);
                } else {
                    session.notice = Some(format!("Reconnect {} or remove it.", source.name));
                }
                cx.notify();
            });
        })
        .detach();
        cx.notify();
        true
    }

    /// `agent_message` checked that `worker` still runs in this chat. A return drops the reply, which ends the turn.
    pub(super) fn agent_data_request(&mut self, key: &str, worker: &Arc<AtomicBool>, request: DataRequest, reply: Sender<String>, cx: &mut Context<Self>) {
        let Some(session) = self.agent_chat.find_mut(key) else { return };
        let (Some(job), Some(turn)) = (session.job.as_mut(), session.turns.last_mut()) else {
            return;
        };
        let Some(source) = session.source.clone() else {
            let _ = reply.send(REMOVED.into());
            return;
        };
        let (label, request, format): (String, Value, fn(&Value) -> String) = match request {
            DataRequest::Query(query) => {
                self.check_agent_query(
                    key,
                    worker,
                    Pending {
                        query: Arc::new(query),
                        source,
                        reply,
                    },
                    cx,
                );
                return;
            }
            DataRequest::Tables(filter) => (
                if filter.is_empty() {
                    "List Tables".into()
                } else {
                    format!("List Tables · {filter}")
                },
                json!({ "type": "schema", "source": source.id, "filter": filter }),
                object_list,
            ),
            DataRequest::Describe(items) => (
                format!("Describe · {}", items.iter().map(object_name).collect::<Vec<_>>().join(", ")),
                json!({ "type": "describe", "source": source.id, "items": items }),
                object_columns,
            ),
        };
        job.label = one_line(&label, 80);
        turn.actions.push(label);
        let answered = self.call_agent_data(request);
        let limit = cx.background_executor().timer(REQUEST_TIMEOUT);
        cx.notify();
        // The worker leaves on its own after a stop and then ignores this answer.
        cx.background_spawn(async move {
            let _ = reply.send(match answer(answered, limit).await {
                Ok(value) => format(&value),
                Err(Failure::Refused(error)) => format!("Failed: {error}"),
                Err(Failure::Abandoned) => "Failed: the database did not answer in time.".into(),
            });
        })
        .detach();
    }

    /// Lets the extension refuse a query before the user is asked. It answers without touching the database.
    fn check_agent_query(&mut self, key: &str, worker: &Arc<AtomicBool>, pending: Pending, cx: &mut Context<Self>) {
        let answered = self.call_agent_data(query_request("check", &pending.source, &pending.query));
        let limit = cx.background_executor().timer(SOURCES_TIMEOUT);
        let (key, worker) = (key.to_owned(), worker.clone());
        cx.spawn(async move |wb, cx| {
            let refusal = match answer(answered, limit).await {
                Ok(_) => None,
                // An older extension checks only when it runs the query.
                Err(Failure::Refused(error)) if error.starts_with("Unknown request") => None,
                Err(Failure::Refused(error)) => Some(error),
                Err(Failure::Abandoned) => Some("The database did not answer in time.".into()),
            };
            let _ = wb.update(cx, |wb, cx| {
                let permitted = wb.agent_chat.find(&key).is_some_and(|s| wb.agent_can_run(s) && !s.stopped());
                let Some(session) = wb.agent_chat.find_mut(&key).filter(|_| permitted) else {
                    return;
                };
                let attached = session.source.as_ref().is_some_and(|source| source.id == pending.source.id);
                let (Some(job), Some(turn)) = (session.job.as_mut(), session.turns.last_mut()) else {
                    return;
                };
                if !Arc::ptr_eq(&job.cancel, &worker) {
                    return;
                }
                if !attached {
                    let _ = pending.reply.send(REMOVED.into());
                } else if let Some(error) = refusal {
                    turn.actions.push(format!("Blocked · Query · {error}"));
                    let _ = pending.reply.send(format!("Query refused: {error}"));
                } else if job.share_rows {
                    wb.run_agent_query(&key, &worker, pending, true, cx);
                } else {
                    job.permission = Some(Approval {
                        title: pending.query.show.title.clone(),
                        detail: pending.query.text.clone().into(),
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
        let Some(job) = session.job.as_mut() else { return };
        let Some(permission) = job.permission.take_if(|p| p.id == id && matches!(p.reply, Answer::Query(_))) else {
            return;
        };
        let Answer::Query(pending) = permission.reply else { return };
        cx.notify();
        if !permitted || consent == Consent::Deny {
            if let Some(turn) = session.turns.last_mut() {
                turn.actions.push(format!("Denied · Query · {}", permission.title));
            }
            let _ = pending.reply.send(DENIED.into());
            return;
        }
        job.share_rows |= consent == Consent::ShareTurn;
        let worker = job.cancel.clone();
        self.run_agent_query(key, &worker, pending, consent != Consent::Show, cx);
    }

    fn run_agent_query(&mut self, key: &str, worker: &Arc<AtomicBool>, pending: Pending, share: bool, cx: &mut Context<Self>) {
        let id = new_key();
        let answered = self.call_agent_query(&pending.source, &pending.query, &id);
        let limit = cx.background_executor().timer(REQUEST_TIMEOUT);
        let Some(session) = self.agent_chat.find_mut(key) else { return };
        let (Some(job), Some(turn)) = (session.job.as_mut(), session.turns.last_mut()) else {
            return;
        };
        // Stop, a closed chat and lost trust all go through Job::stop, which aborts this.
        let (abort, registration) = AbortHandle::new_pair();
        job.check_abort = Some(abort);
        job.label = format!("Running Query · {}", pending.query.show.title);
        let rows = if share { "Rows Shared" } else { "Rows Private" };
        turn.actions
            .push(format!("Query · {} · {rows}\n{}", pending.query.show.title, pending.query.text));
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
                    .map_err(Failure::Refused),
                Err(failure) => Err(failure),
            };
            let _ = wb.update(cx, |wb, cx| {
                if matches!(result, Err(Failure::Abandoned)) {
                    wb.cancel_agent_query(&pending.source, &id);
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
        let attached = session.source.as_ref().is_some_and(|source| source.id == pending.source.id);
        let Some(turn) = session.turns.last_mut() else { return };
        let feedback = match result {
            _ if !attached => REMOVED.into(),
            Ok((loaded, feedback)) => {
                turn.cards.push(Card::new(pending.query, pending.source, loaded, share));
                release(session.cards_mut());
                feedback
            }
            Err(failure) => {
                let error = match failure {
                    Failure::Refused(error) => error,
                    Failure::Abandoned => "The database did not answer in time.".into(),
                };
                turn.actions.push(format!("Query Failed · {error}"));
                format!("Query failed: {}", if share { error } else { without_values(&error, &pending.query.text) })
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

    pub(super) fn agent_card_mut(&mut self, id: u64) -> Option<(&str, &mut Card)> {
        self.agent_chat.chats.iter_mut().find_map(|session| {
            let Session { key, turns, .. } = session;
            turns
                .iter_mut()
                .flat_map(|turn| &mut turn.cards)
                .find(|card| card.id == id)
                .map(|card| (key.as_str(), card))
        })
    }

    /// Reads a card's rows again. The press is the user's consent and the agent learns nothing of it.
    pub(super) fn run_agent_card(&mut self, id: u64, cx: &mut Context<Self>) {
        let trusted = self.workspace_trust.is_trusted();
        let Some((_, card)) = self.agent_card_mut(id) else { return };
        if card.running {
            return;
        }
        if !trusted {
            self.agent_chat.active_mut().notice = Some("Trust the workspace to run this query.".into());
            cx.notify();
            return;
        }
        card.running = true;
        let (query, wanted) = (card.query.clone(), card.source.clone());
        let sources = self.agent_sources(cx);
        cx.notify();
        cx.spawn(async move |wb, cx| {
            let result = match resolve(&sources.await, &wanted) {
                None => Err(format!("Reconnect {} to run this query again.", wanted.name)),
                Some(source) => {
                    let request = new_key();
                    let Ok((answered, limit)) = wb.update(cx, |wb, cx| {
                        (wb.call_agent_query(&source, &query, &request), cx.background_executor().timer(REQUEST_TIMEOUT))
                    }) else {
                        return;
                    };
                    match answer(answered, limit).await {
                        Ok(value) => cx
                            .background_spawn(async move { Loaded::new(value, &query) })
                            .await
                            .map(|loaded| (source, Arc::new(loaded))),
                        Err(Failure::Refused(error)) => Err(error),
                        Err(Failure::Abandoned) => {
                            let _ = wb.update(cx, |wb, _| wb.cancel_agent_query(&source, &request));
                            Err("The database did not answer in time.".into())
                        }
                    }
                }
            };
            let _ = wb.update(cx, |wb, cx| {
                let trusted = wb.workspace_trust.is_trusted();
                let Some((key, card)) = wb.agent_card_mut(id) else { return };
                let key = key.to_owned();
                card.running = false;
                let notice = match result {
                    Ok(_) if !trusted => Some("Workspace trust changed. The rows were discarded.".into()),
                    Ok((source, loaded)) => {
                        card.replace(source, loaded);
                        None
                    }
                    Err(error) => Some(error),
                };
                if let Some(session) = wb.agent_chat.find_mut(&key) {
                    release(session.cards_mut());
                    session.notice = notice;
                }
                wb.agent_cards_changed(&key, cx);
            });
        })
        .detach();
    }

    pub(super) fn agent_source_chip(&self, source: &Source, cx: &mut Context<Self>) -> Div {
        let foreground = self.foreground_or("foreground");
        let hover = self.color("toolbar.hoverBackground");
        let label: SharedString = format!("{} · {}", source.name, source.engine_label()).into();
        let help = format!("{label}\nThe agent can read table names and columns. It asks before each query.");
        div()
            .flex()
            .flex_none()
            .max_w_full()
            .items_center()
            .rounded(px(6.))
            .pl_1()
            .bg(hover)
            .when_some(self.theme.color("contrastBorder"), |chip, border| chip.border_1().border_color(border))
            .child(
                div()
                    .id("agents-source")
                    .debug_selector(|| "agents-source".into())
                    .role(Role::Label)
                    .aria_label(format!("Data Source · {label}"))
                    .flex()
                    .items_center()
                    .min_w_0()
                    .max_w(px(200.))
                    .text_size(px(11.))
                    .text_color(foreground)
                    .child(self.icon("database", 22., 14., self.foreground_or("textLink.foreground")))
                    .child(div().min_w_0().truncate().child(label))
                    .child(self.hover_target("agents-source", HoverContent::Text(help), HoverOptions::element())),
            )
            .child(
                div()
                    .id("agents-source-remove")
                    .debug_selector(|| "agents-source-remove".into())
                    .role(Role::Button)
                    .aria_label("Remove Data Source")
                    .flex_none()
                    .cursor_pointer()
                    .rounded(px(5.))
                    .hover(move |button| button.bg(hover))
                    .child(self.icon("close", 22., 12., foreground))
                    .child(self.hover_target("agents-source-remove", HoverContent::Text("Remove Data Source".into()), HoverOptions::element()))
                    .on_click(cx.listener(|wb, _, _, cx| {
                        let session = wb.agent_chat.active_mut();
                        session.source = None;
                        session.notice = None;
                        cx.notify();
                    })),
            )
    }

    pub(super) fn agent_query_permission(&self, permission: &Approval, pending: &Pending, window: &Window, cx: &mut Context<Self>) -> Div {
        let muted = self.foreground_or("descriptionForeground");
        let text = permission.detail.clone();
        self.text_selection.begin(DETAIL);
        let content = gpui::StyledText::new(text.clone());
        let selection = self.selectable_text(DETAIL, content.layout(), text, "");
        let query = div()
            .id("agents-query")
            .debug_selector(|| "agents-query".into())
            .role(Role::Group)
            .aria_label("Query")
            .mx_2()
            .p_2()
            .rounded(px(self.ui_radius(6.)))
            .bg(self.color("textCodeBlock.background"))
            .font_family(resolve_family(&self.global_editor_option(&FONT_FAMILY), window))
            .text_size(px(12.))
            .line_height(px(18.))
            .on_mouse_down(MouseButton::Left, |_, window, cx| window.blur(cx))
            .child(div().relative().child(selection).child(content));
        let query = self.text_selection_root(DETAIL, query, cx);
        let (key, id) = (self.agent_chat.active().key.clone(), permission.id);
        let mut button = |button_id: &'static str, label: &'static str, consent| {
            let key = key.clone();
            self.debug_chip(button_id, label, consent == Consent::Show, cx, move |wb, _, cx| {
                wb.answer_agent_query(&key, id, consent, cx)
            })
            .role(Role::Button)
            .aria_label(label)
        };
        let buttons = div()
            .flex()
            .flex_none()
            .flex_wrap()
            .items_center()
            .gap_1()
            .p_2()
            .child(button("agents-deny", "Deny", Consent::Deny))
            .child(button("agents-query-show", "Run and Show Me", Consent::Show))
            .child(button("agents-query-share", "Run and Share Rows", Consent::Share))
            .child(button("agents-query-share-turn", "Share Rows This Turn", Consent::ShareTurn))
            .child(
                self.debug_chip("agents-stop", "Stop", false, cx, |wb, _, cx| wb.stop_active_agent(cx))
                    .role(Role::Button)
                    .aria_label("Stop"),
            );
        let provider = provider_name(self.agent_chat.active().provider);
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
                            .child(format!("Run Query · {}", permission.title)),
                    )
                    .child(div().truncate().text_size(px(12.)).text_color(muted).child(match &pending.query.item {
                        Some(item) => format!("{} · {item}", pending.source.name),
                        None => format!("{} · {} · Read-Only", pending.source.name, pending.source.engine_label()),
                    })),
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
                    .child(format!(
                        "Share Rows sends up to 100 rows to {provider}. Show Me sends only the columns and the row count."
                    )),
            )
            .child(buttons)
    }
}

#[cfg(test)]
mod tests;

#[test]
fn database_errors_lose_the_values_they_quote() {
    let query = "select total::int, 'x' from orders where id > 40";
    let hide = |error| without_values(error, query);
    assert_eq!(hide("column \"total\" does not exist"), "column \"total\" does not exist");
    assert_eq!(
        hide("invalid input syntax for type integer: \"ann@example.com\"\nsecond line"),
        "invalid input syntax for type integer: …"
    );
    assert_eq!(hide("Incorrect value: 'a'secret'b' for column 'c' at row 7"), "Incorrect value: … at row …");
    assert_eq!(hide("value 5551234 is out of range, limit 40"), "value … is out of range, limit 40");
    assert_eq!(hide("bad 'secret"), "bad …");
}

#[test]
fn a_reconnected_source_is_found_by_name_only_when_it_is_the_only_one() {
    let source = |id: &str, name: &str| Source {
        id: id.into(),
        name: name.into(),
        engine: "sqlite".into(),
    };
    let wanted = source("1", "Shop");
    assert_eq!(resolve(&[source("2", "Shop"), source("1", "Shop")], &wanted), Some(wanted.clone()));
    assert_eq!(resolve(&[source("2", "Shop"), source("3", "Other")], &wanted), Some(source("2", "Shop")));
    assert_eq!(resolve(&[source("2", "Shop"), source("3", "Shop")], &wanted), None);
    assert_eq!(resolve(&[], &wanted), None);
}
