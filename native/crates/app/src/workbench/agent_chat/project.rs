//! What a database project adds to its chats: its databases are attached from the start, the agent knows what is
//! open and can open it or save a query, reading can be allowed once for the project, and a change waits for Apply.
use super::card::one_line;
use super::data::{DENIED, Failure, REQUEST_TIMEOUT, answer, object_name};
use super::source::parse;
use super::*;
use crate::commands::Outcome;
use agent_runtime::{DataRequest, Finished, Source, Step, StepKind, StepOutcome};
use gpui::Div;
use serde_json::{Value, json};
use std::sync::mpsc::Sender;

/// The connections whose rows the user shares without being asked, by the extension's name of their address.
const GRANTS: &str = "islecode.agents.dataGrants";
const CONTEXT: usize = 3;
const MAX_SOURCE: usize = 128 * 1024;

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
    /// Sends code to the provider. It can hold a secret, so it is asked for like rows.
    Share(Value),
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

/// The source with one fragment replaced. The fragment has to be in it exactly once.
fn replaced(source: &str, old: &str, new: &str) -> Result<String, String> {
    if old.is_empty() {
        return Err("text must be a fragment of the current source, copied exactly.".into());
    }
    match source.matches(old).count() {
        1 => Ok(source.replacen(old, new, 1)),
        0 => Err("text is not in the current source. Read it again with source and copy the fragment exactly.".into()),
        _ => Err("text is in the source more than once. Give a longer fragment.".into()),
    }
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

fn source_text(value: &Value) -> String {
    let text = value["text"].as_str().unwrap_or_default();
    if text.len() > MAX_SOURCE { "The source is too long to share. Ask the user to open it.".into() } else { text.to_owned() }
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

    fn agent_grants(&self) -> Vec<String> {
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
        match request {
            DataRequest::Open { item, .. } => {
                let label = format!("Open · {}", object_name(&item));
                self.ask_agent_project(key, worker, label, json!({ "type": "open", "source": id, "item": item }), reply, |_| "Opened for the user.".into(), cx);
            }
            DataRequest::Save { name, text, .. } => {
                let label = format!("Save Query · {name}");
                let request = json!({ "type": "save", "source": id, "name": name, "text": text });
                self.ask_agent_project(key, worker, label, request, reply, |value| format!("Saved as queries/{}.", value["name"].as_str().unwrap_or_default()), cx);
            }
            DataRequest::Source { item, .. } => {
                let title = format!("Read Source · {}", object_name(&item));
                let request = json!({ "type": "source", "source": id, "item": item });
                if self.agent_reads_granted(std::slice::from_ref(&source)) {
                    self.ask_agent_project(key, worker, title, request, reply, source_text, cx);
                } else {
                    let detail = format!("Sends the code of {} to {}.", object_name(&item), self.agent_chat.find(key).map_or("the provider", |session| provider_name(session.provider)));
                    self.propose_agent_change(key, worker, title, detail, Change { source, act: Act::Share(request), warning: None, reply }, cx);
                }
            }
            DataRequest::Change { text, title, .. } => {
                let warning = warning(&text, &source.engine);
                let request = json!({ "type": "apply", "source": id, "text": text });
                self.propose_agent_change(key, worker, title, text, Change { source, act: Act::Apply(request), warning, reply }, cx);
            }
            // A refusal says something about the code, so it is only given to a chat that has read it.
            DataRequest::Publish { item, .. } if !self.agent_reads_granted(std::slice::from_ref(&source)) && !self.agent_shares_code(key, &id, &item) => {
                let step = Step::new(StepKind::Data, format!("Publish Blocked · {}", object_name(&item))).failed("The source was not read in this turn.");
                self.agent_step(key, worker, step, cx);
                let _ = reply.send("Read the source of this object first.".into());
            }
            DataRequest::Publish { item, old, new, .. } => self.prepare_agent_publish(key, worker, source, item, old, new, reply, cx),
            _ => {}
        }
    }

    fn agent_shares_code(&self, key: &str, source: &str, item: &Value) -> bool {
        let job = self.agent_chat.find(key).and_then(|session| session.job.as_ref());
        job.is_some_and(|job| job.share_code.iter().any(|(id, name)| id == source && *name == object_name(item)))
    }

    /// Sends a request that needs no approval and passes its answer on as text.
    fn ask_agent_project(&mut self, key: &str, worker: &Arc<AtomicBool>, label: String, request: Value, reply: Sender<String>, format: fn(&Value) -> String, cx: &mut Context<Self>) {
        self.agent_step(key, worker, Step::new(StepKind::Data, label), cx);
        let answered = self.call_agent_data(request);
        let limit = cx.background_executor().timer(REQUEST_TIMEOUT);
        let (key, worker) = (key.to_owned(), worker.clone());
        cx.spawn(async move |wb, cx| {
            let text = match answer(answered, limit).await {
                Ok(value) => format(&value),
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

    fn agent_step(&mut self, key: &str, worker: &Arc<AtomicBool>, step: Step, cx: &mut Context<Self>) {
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
    fn prepare_agent_publish(&mut self, key: &str, worker: &Arc<AtomicBool>, source: Source, item: Value, old: String, new: String, reply: Sender<String>, cx: &mut Context<Self>) {
        let answered = self.call_agent_data(json!({ "type": "source", "source": source.id, "item": item }));
        let limit = cx.background_executor().timer(REQUEST_TIMEOUT);
        let (key, worker) = (key.to_owned(), worker.clone());
        cx.spawn(async move |wb, cx| {
            let prepared = match answer(answered, limit).await {
                Ok(value) => {
                    let before = value["text"].as_str().unwrap_or_default();
                    replaced(before, &old, &new).map(|after| (diff(before, &after), after, value["revision"].clone()))
                }
                Err(failure) => Err(failure.into_texts().1),
            };
            let _ = wb.update(cx, |wb, cx| match prepared {
                Ok((detail, after, revision)) => {
                    let title = format!("Publish {}", object_name(&item));
                    let request = json!({ "type": "publish", "source": source.id, "item": item, "text": after, "revision": revision });
                    let warning = Some("This replaces the code for everyone on this instance.".into());
                    wb.propose_agent_change(&key, &worker, title, detail, Change { source, act: Act::Apply(request), warning, reply }, cx);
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
        let Some(permission) = job.permission.take_if(|p| p.id == id && matches!(p.reply, Answer::Change(_))) else { return };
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
            Act::Share(request) => {
                if let Some(job) = self.agent_chat.find_mut(key).and_then(|session| session.job.as_mut()) {
                    job.share_code.push((change.source.id.clone(), object_name(&request["item"])));
                }
                return self.ask_agent_project(key, &worker, permission.title, request, change.reply, source_text, cx);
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
        let (key, id, shares) = (self.agent_chat.active().key.clone(), permission.id, matches!(change.act, Act::Share(_)));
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
            .child(button("agents-change-apply", if shares { "Share Code" } else { "Apply" }, true))
            .child(button("agents-change-deny", "Deny", false))
            .child(self.agent_answer_button("agents-stop", "Stop", false, cx, |wb, _, cx| wb.stop_active_agent(cx)));
        // A statement and a difference read as code, a request to share it is a sentence.
        let block = super::query_view::Block { label: None, engine: change.source.engine.clone(), text: permission.detail.clone() };
        let code: Vec<_> = (!shares).then_some(block).into_iter().collect();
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
            .child(self.agent_detail(if shares { permission.title.clone() } else { format!("Proposed Change · {}", permission.title) }, permission.detail.clone(), &code, None, window, cx))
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
