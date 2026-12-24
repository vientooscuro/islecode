//! "Ask Several Agents...": one message to two or three agents at the same time. Each answer is a request of its own beside
//! the chat, and all of them stand in an editor tab (`compare_view.rs`). The one the user goes on with becomes a turn of
//! the chat.
use super::actions::BAR;
use super::agent_runtime::{Folder, Origin, Tools};
use super::message::Sending;
use super::review::{DATA_CHANGED, Database, Row, database_names, listed, row};
use super::tab::ANSWERS_SCHEME;
use super::*;
use crate::quick_input::{Entry, Item, Kind, Look, Popover, QuickInput, Severity};
use crate::secret_text::mask;
use crate::workbench::{editor_groups::MAIN_PART, layout::Part};
use serde::{Deserialize, Serialize};
use std::{cell::Cell, rc::Rc};

#[cfg(test)]
mod tests;

/// The agents asked last, kept with the workspace.
const ASKED: &str = "islecode.agents.several";
const LEAST: usize = 2;
pub(super) const MOST: usize = 3;
/// The tabs with answers kept at once. The oldest says that its answers are gone.
const MAX_KEPT: usize = 8;
const COUNT: &str = "Choose two or three agents.";
const BUSY: &str = "Wait until this chat has answered, or stop it first.";
const CLOSED: &str = "The chat of these answers is closed. Copy the answer to use it elsewhere.";
const SHARE: i64 = 100;
const MODELS: i64 = 101;

/// The model of an agent as the user chose it here.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
enum Model {
    /// The one of the agent's newest chat, with its effort.
    #[default]
    Chat,
    Cli,
    Own(String),
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
struct Choice {
    provider: Provider,
    #[serde(default)]
    model: Model,
}

/// One of the agents with the model it answers with.
#[derive(Clone, Debug, PartialEq, Eq)]
struct Asked {
    provider: Provider,
    model: Option<String>,
    effort: Option<String>,
}

/// The draft as the user saw it when they agreed: its text and its images.
#[derive(Clone, Debug, PartialEq, Eq)]
struct Draft {
    question: String,
    images: Vec<u64>,
}

/// One agent's answer.
pub(super) struct Candidate {
    pub(super) provider: Provider,
    /// It names the agent as a guest, also the chat's own one.
    pub(super) turn: Turn,
    pub(super) job: Option<Job>,
    /// Why there is no whole answer.
    pub(super) trouble: Option<SharedString>,
    /// A long answer shows to its end.
    pub(super) whole: bool,
    pub(super) list: ListState,
}

pub(super) struct Comparison {
    pub(super) id: u64,
    /// The chat that asked, by its generation: a cleared chat is another one.
    chat: Arc<()>,
    draft: Draft,
    /// The message as it went out.
    pub(super) question: SharedString,
    pub(super) sending: Sending,
    pub(super) answers: Vec<Candidate>,
    /// The folders the messages and the answers can hold text of.
    roots: Vec<PathBuf>,
    /// The databases whose rows the message and the answers can repeat.
    databases: Vec<review::Database>,
    /// The user let all of them read until they are done.
    allow_reads: bool,
    /// The answer the chat went on with.
    pub(super) continued: Option<usize>,
    pub(super) notice: Option<String>,
    /// The answer on top where they do not stand side by side.
    pub(super) shown: usize,
    pub(super) width: Rc<Cell<f32>>,
}

impl Candidate {
    pub(super) fn answered(&self) -> bool {
        self.turn.complete && !self.turn.text().trim().is_empty()
    }

    fn works_for(&self, worker: &Arc<AtomicBool>) -> bool {
        self.job.as_ref().is_some_and(|job| Arc::ptr_eq(&job.cancel, worker))
    }

    /// Its body in rows: the work, each block of the answer, and what stands under it. Only rows in sight are drawn.
    /// The blocks before the last two are as they were when the text grew.
    pub(super) fn sync_rows(&self, blocks: usize) {
        let (known, count) = (self.list.item_count(), blocks + 2);
        if known != count {
            let from = known.min(count).saturating_sub(2).max(1).min(known);
            self.list.splice(from..known, count - from);
        }
    }
}

impl Comparison {
    pub(super) fn running(&self) -> usize {
        self.answers.iter().filter(|answer| answer.job.is_some()).count()
    }

    /// The first question of an agent that waits for the user.
    pub(super) fn waiting(&self) -> Option<(&Candidate, &Approval)> {
        self.answers.iter().find_map(|answer| Some((answer, answer.job.as_ref()?.permission.as_ref()?)))
    }

    pub(super) fn names(&self) -> String {
        listed(&self.answers.iter().map(|answer| provider_name(answer.provider)).collect::<Vec<_>>())
    }

    pub(super) fn own(&self) -> &SharedString {
        self.sending.own.as_ref().unwrap_or(&self.question)
    }

    fn stop(&mut self) {
        self.answers.iter_mut().filter_map(|answer| answer.job.as_mut()).for_each(Job::stop);
    }
}

pub(super) fn answers_path(id: u64) -> PathBuf {
    PathBuf::from(format!("/{id}"))
}

/// The message without secrets of a known form. Its attachments keep their places in it.
fn masked(question: &str, sending: &Sending) -> (String, Sending) {
    if let std::borrow::Cow::Borrowed(_) = mask(question) {
        return (question.to_owned(), sending.clone());
    }
    let mut text = String::with_capacity(question.len());
    let mut sent = sending.sent.clone();
    let mut at = 0;
    for item in &mut sent {
        text.push_str(&mask(&question[at..item.text.start]));
        let start = text.len();
        text.push_str(&mask(&question[item.text.clone()]));
        at = item.text.end;
        item.text = start..text.len();
    }
    text.push_str(&mask(&question[at..]));
    (text, Sending { own: sending.own.as_ref().map(|own| mask(own).into_owned().into()), sent })
}

impl Turn {
    /// The finished turn with its steps, for another place.
    fn copy(&self) -> Self {
        Self {
            question: self.question.clone(),
            sending: self.sending.clone(),
            finished: self.finished.clone(),
            complete: self.complete,
            replacement: self.replacement.clone(),
            model: self.model.clone(),
            usage: self.usage,
            thinking: self.thinking,
            trail: self.trail.copy(),
            guest: self.guest,
            ..Default::default()
        }
    }
}

impl Session {
    /// The draft and what of it the chat shows, as `compose` gives it.
    fn several_draft(&self) -> Result<(Draft, Sending), String> {
        let (question, sending) = self.compose()?;
        let images = self.attachments.iter().filter_map(|item| item.image.as_ref().map(|image| image.full.id)).collect();
        Ok((Draft { question, images }, sending))
    }
}

impl AgentChat {
    pub(super) fn comparison(&self, id: u64) -> Option<&Comparison> {
        self.several.iter().find(|comparison| comparison.id == id)
    }

    pub(super) fn comparison_mut(&mut self, id: u64) -> Option<&mut Comparison> {
        self.several.iter_mut().find(|comparison| comparison.id == id)
    }

    /// The answer with this trail.
    pub(super) fn candidate(&self, trail: u64) -> Option<&Candidate> {
        self.several.iter().flat_map(|comparison| &comparison.answers).find(|answer| answer.turn.trail.id == trail)
    }

    pub(super) fn chat_of(&self, comparison: &Comparison) -> Option<&Session> {
        self.chats.iter().find(|session| Arc::ptr_eq(&session.generation, &comparison.chat))
    }

    /// The newest answers of a chat that did not go on with one of them.
    pub(super) fn answers_of(&self, session: &Session) -> Option<&Comparison> {
        self.several.iter().rev().find(|comparison| comparison.continued.is_none() && Arc::ptr_eq(&session.generation, &comparison.chat))
    }

    pub(super) fn several_running(&self) -> usize {
        self.several.iter().map(Comparison::running).sum()
    }

    pub(super) fn several_jobs(&mut self) -> impl Iterator<Item = &mut Job> {
        self.several.iter_mut().flat_map(|comparison| &mut comparison.answers).filter_map(|answer| answer.job.as_mut())
    }

    /// Ends the requests of `every` comparison, or of those whose chat is gone.
    pub(super) fn stop_several(&mut self, every: bool) {
        let chats = &self.chats;
        for comparison in &mut self.several {
            if every || !chats.iter().any(|session| Arc::ptr_eq(&session.generation, &comparison.chat)) {
                comparison.stop();
            }
        }
    }

    /// Drops the answers whose tab is closed, which ends their requests.
    pub(super) fn release_several(&mut self, open: impl Fn(u64) -> bool) {
        let gone: Vec<u64> = self.several.extract_if(.., |comparison| !open(comparison.id)).flat_map(|comparison| comparison.answers).map(|answer| answer.turn.trail.id).collect();
        if !gone.is_empty() {
            self.folds.retain(|(turn, _), _| !gone.contains(turn));
        }
    }
}

impl Workbench {
    fn agent_asked(&self, choice: &Choice) -> Asked {
        let chat = self.agent_chat.chats.iter().find(|chat| chat.provider == choice.provider);
        let usual = chat.and_then(|chat| chat.model.clone());
        let model = match &choice.model {
            Model::Chat => usual.clone(),
            Model::Cli => None,
            Model::Own(id) => Some(id.clone()),
        };
        // An effort belongs to the model it was chosen for.
        let effort = chat.filter(|_| model == usual).and_then(|chat| chat.effort.clone());
        Asked { provider: choice.provider, model, effort }
    }

    fn asked_label(&self, asked: &Asked) -> String {
        match &asked.model {
            Some(model) => format!("{} ({})", provider_name(asked.provider), self.agent_guest_model(asked.provider, model)),
            None => provider_name(asked.provider).into(),
        }
    }

    /// The agents asked last, or the chat's own and the one it usually works with.
    fn several_choices(&self) -> Vec<Choice> {
        let stored = self.workspace_storage.lock().unwrap().get(ASKED).and_then(|text| serde_json::from_str::<Vec<Choice>>(text).ok());
        let mut choices: Vec<Choice> = stored.unwrap_or_default();
        choices.retain(|choice| self.agent_guests().any(|guest| guest == choice.provider));
        for choice in &mut choices {
            if matches!(&choice.model, Model::Own(id) if !agent_runtime::valid_model_for(choice.provider, id)) {
                choice.model = Model::Chat;
            }
        }
        if (LEAST..=MOST).contains(&choices.len()) {
            return choices;
        }
        let own = self.agent_chat.active().provider;
        [own, own.other()].map(|provider| Choice { provider, model: Model::Chat }).into()
    }

    /// Why the active chat cannot ask several agents now.
    fn several_refused(&self) -> Option<String> {
        let session = self.agent_chat.active();
        let reason = if !self.workspace_trust.is_trusted() {
            "Trust the workspace before other agents get this message."
        } else if session.shared.is_some() && !self.agent_sync_enabled() {
            "Enable Provider History Sync to continue this shared chat."
        } else if let Some(reason) = session.history_status() {
            reason
        } else if !self.agent_can_run(session) {
            "This chat contains context from an unavailable or untrusted folder. Restore trust or start a new chat."
        } else {
            return session.several_draft().err();
        };
        Some(reason.into())
    }

    /// Why there is no room for so many requests.
    fn several_crowded(&self, count: usize) -> Option<String> {
        let running = self.agent_chat.running();
        (running + count > MAX_RUNNING).then(|| {
            let now = if running == 1 { "1 runs".to_owned() } else { format!("{running} run") };
            format!("{MAX_RUNNING} requests can run at once, and {now} now. Stop one, wait for it or choose fewer agents.")
        })
    }

    pub(super) fn ask_several_agents(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.agent_chat.input_view.marked.is_some() || !self.agent_takes_request(cx) {
            return;
        }
        if let Some(reason) = self.several_refused() {
            let key = self.agent_chat.active().key.clone();
            return self.set_agent_notice(&key, reason, cx);
        }
        let choices = self.several_choices();
        let checked = choices.iter().map(|choice| choice.provider).collect();
        self.pick_several_agents(choices, checked, false, false, None, window, cx);
    }

    /// A checkbox for every agent. `choices` has the models chosen before.
    #[allow(clippy::too_many_arguments, reason = "the marks of the list, which opens again after a wrong number of agents")]
    fn pick_several_agents(&mut self, choices: Vec<Choice>, checked: Vec<Provider>, share: bool, models: bool, problem: Option<&str>, window: &mut Window, cx: &mut Context<Self>) {
        let session = self.agent_chat.active();
        let origin = session.generation.clone();
        let continues = session.turns.iter().any(|turn| turn.complete);
        let agents: Vec<Choice> = self
            .agent_guests()
            .map(|provider| choices.iter().find(|choice| choice.provider == provider).cloned().unwrap_or(Choice { provider, model: Model::Chat }))
            .collect();
        let item = |handle: i64, (entry, _): Row<()>, picked: bool| match entry {
            Entry::Item(item) => Entry::Item(Item { handle, picked, ..item }),
            entry => entry,
        };
        let mut entries: Vec<Entry> = agents
            .iter()
            .enumerate()
            .map(|(at, choice)| {
                let model = self.agent_asked(choice).model.map_or_else(|| "The CLI chooses the model".into(), |id| self.agent_guest_model(choice.provider, &id));
                item(at as i64, row(provider_name(choice.provider).into(), &model, super::answer::provider_icon(choice.provider), ()), checked.contains(&choice.provider))
            })
            .collect();
        entries.push(Entry::Separator(Some("Options".into())));
        if continues {
            entries.push(item(SHARE, row("Include the Chat So Far".into(), "Without it only this message and its attachments go out", "history", ()), share));
        }
        entries.push(item(MODELS, row("Choose Other Models...".into(), "Asks for the model of each agent next", "settings", ()), models));
        let mut input = QuickInput::new(0, Kind::QuickPick);
        input.title = Some("Ask Several Agents".into());
        input.placeholder = Some("Choose two or three agents".into());
        input.ok_label = Some("Continue".into());
        (input.can_select_many, input.hide_check_all, input.match_on_detail) = (true, true, true);
        input.popover = Some(Popover { look: Look::Menu, anchor: Some((BAR, "agents-manage")) });
        if let Some(problem) = problem {
            (input.validation_message, input.severity) = (Some(problem.into()), Severity::Warning);
        }
        input.set_items(entries);
        let picked = self.choose(input, window, cx);
        cx.spawn_in(window, async move |wb, cx| {
            let Some(serde_json::Value::Array(handles)) = picked.await.ok().and_then(Result::ok) else { return };
            let has = |handle: i64| handles.iter().any(|picked| picked.as_i64() == Some(handle));
            let (share, models) = (has(SHARE), has(MODELS));
            let chosen: Vec<Choice> = agents.iter().enumerate().filter(|(at, _)| has(*at as i64)).map(|(_, choice)| choice.clone()).collect();
            let _ = wb.update_in(cx, |wb, window, cx| {
                if !Self::owns_window_focus(window, cx) || !Arc::ptr_eq(&origin, &wb.agent_chat.active().generation) {
                    return;
                }
                if !(LEAST..=MOST).contains(&chosen.len()) {
                    let checked = chosen.iter().map(|choice| choice.provider).collect();
                    wb.pick_several_agents(agents, checked, share, models, Some(COUNT), window, cx);
                } else if models {
                    wb.pick_several_models(chosen, 0, share, window, cx);
                } else {
                    wb.confirm_several_agents(chosen, share, window, cx);
                }
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }

    fn pick_several_models(&mut self, mut choices: Vec<Choice>, at: usize, share: bool, window: &mut Window, cx: &mut Context<Self>) {
        let Some(choice) = choices.get(at) else { return self.confirm_several_agents(choices, share, window, cx) };
        let (provider, known) = (choice.provider, self.agent_asked(choice).model);
        self.pick_guest_model(provider, known, format!("Model of {}", provider_name(provider)), window, cx, move |wb, model, window, cx| {
            choices[at].model = model.map_or(Model::Cli, Model::Own);
            wb.pick_several_models(choices, at + 1, share, window, cx);
        });
    }

    /// Says who gets what before anything goes out.
    fn confirm_several_agents(&mut self, choices: Vec<Choice>, share: bool, window: &mut Window, cx: &mut Context<Self>) {
        let session = self.agent_chat.active();
        let key = session.key.clone();
        let refused = self.several_refused().or_else(|| choices.iter().find_map(|choice| self.agent_guest_refused(choice.provider)).map(Into::into)).or_else(|| self.several_crowded(choices.len()));
        let draft = match (refused, session.several_draft()) {
            (Some(error), _) | (None, Err(error)) => return self.set_agent_notice(&key, error, cx),
            (None, Ok((draft, _))) => draft,
        };
        let asked: Vec<Asked> = choices.iter().map(|choice| self.agent_asked(choice)).collect();
        let labels: Vec<String> = asked.iter().map(|asked| self.asked_label(asked)).collect();
        let who = listed(&labels.iter().map(String::as_str).collect::<Vec<_>>());
        let count = asked.len();
        let attached = match session.attachments.len() {
            0 => String::new(),
            1 => " and its attachment".into(),
            many => format!(" and its {many} attachments"),
        };
        let mut detail = format!("{who} get this message{attached}. This makes {count} requests, one for each agent.");
        let earlier = session.turns.iter().filter(|turn| turn.complete).count();
        detail.push_str(match (earlier, share) {
            (0, _) => "",
            (_, false) => "\n\nThe earlier messages of this chat stay here.",
            (_, true) => "\n\nThe chat so far goes along: the earlier messages and their answers, the newest first as far as they fit.",
        });
        let withheld = |choice: &Choice| session.turns.iter().any(|turn| turn.complete && !turn.goes_to(choice.provider, session.provider, self.agent_local_shared()));
        if share && choices.iter().any(withheld) {
            detail.push_str(" What a local model was asked or said goes to no other agent.");
        }
        let names = session.databases();
        if let Some(names) = &names {
            let what = if share && earlier > 0 { "This text" } else { "The message" };
            detail.push_str(&format!("\n\n{what} can hold rows and names from {}, which {} got for this chat. None of them gets access to the data source itself.", database_names(names), provider_name(session.provider)));
        }
        if session.root.is_some() {
            detail.push_str("\n\nThey can ask to read the worktree. None of them changes it.");
        }
        let title = format!("Ask {}?", listed(&asked.iter().map(|asked| provider_name(asked.provider)).collect::<Vec<_>>()));
        self.agent_question_box(&title, &detail, &[&format!("Ask {count} Agents"), "Cancel"], window, cx, move |wb, _, window, cx| {
            wb.start_several_agents(choices, asked, share, draft, names, window, cx);
        });
    }

    /// `draft` and `agreed` are what the question showed.
    #[allow(clippy::too_many_arguments, reason = "what the user agreed to")]
    fn start_several_agents(&mut self, choices: Vec<Choice>, asked: Vec<Asked>, share: bool, draft: Draft, agreed: Option<Vec<Database>>, window: &mut Window, cx: &mut Context<Self>) {
        let key = self.agent_chat.active().key.clone();
        if !self.agent_takes_request(cx) {
            return;
        }
        let session = self.agent_chat.active();
        let refused = if session.databases_beyond(agreed.as_deref()).is_some() {
            Some(DATA_CHANGED.into())
        } else {
            self.several_refused().or_else(|| asked.iter().find_map(|asked| self.agent_guest_refused(asked.provider)).map(Into::into)).or_else(|| self.several_crowded(asked.len()))
        };
        let sending = match (refused, session.several_draft()) {
            (Some(error), _) | (None, Err(error)) => return self.set_agent_notice(&key, error, cx),
            (None, Ok((now, sending))) if now == draft => sending,
            _ => return self.set_agent_notice(&key, "The draft changed. Ask again.".into(), cx),
        };
        let (question, sending) = masked(&draft.question, &sending);
        let share_local = self.agent_local_shared();
        let prompts: Vec<_> = asked.iter().map(|asked| if share { mask(&session.replay(&question, asked.provider, share_local)).into_owned() } else { question.clone() }).collect();
        let images: Vec<_> = session.attachments.iter().filter_map(|item| item.image.as_ref().map(|image| image.full.clone())).collect();
        let databases = session.databases().unwrap_or_default();
        let mut roots = if share { session.context_roots.clone() } else { Vec::new() };
        add_roots(&mut roots, session.root.as_slice());
        add_roots(&mut roots, session.inline_roots());
        session.attachments.iter().for_each(|item| add_roots(&mut roots, &item.roots));
        let folders = if session.root.is_none() { self.agent_folders(session) } else { Vec::new() };
        let (root, chat) = (session.root.clone(), session.generation.clone());
        let id = next_permission();
        let mut answers = Vec::with_capacity(asked.len());
        for (Asked { provider, model, effort }, prompt) in asked.into_iter().zip(prompts) {
            let cli = self.guest_cli(provider, cx);
            let mut job = Job::new(provider, "Starting");
            job.extension = cli.extension.clone().map(ExtensionLaunch::new);
            job.reads = root.is_some() || !folders.is_empty();
            job.folders = folders.iter().map(|folder| folder.path.clone()).collect();
            let mut turn = Turn {
                question: question.clone().into(),
                sending: sending.clone(),
                model: model.clone().filter(|_| provider != Provider::Local),
                guest: Some(Guest { provider, role: Role::Answer }),
                ..Default::default()
            };
            let request = Request {
                provider,
                cli,
                images: images.clone(),
                autonomous: false,
                prompt,
                model,
                effort,
                resume: None,
                resume_origin: None,
                persist: false,
                shared_root: None,
                worktree: None,
                session_key: new_key(),
                replay: None,
                sources: Vec::new(),
                project: None,
                tools: Tools { folders: folders.clone(), rg: search::ripgrep::rg_path(&self.app_root), ..Default::default() },
            };
            let trouble = self.start_several_worker(request, &job, root.clone().map(|root| (root, key.clone())), cx).err();
            if trouble.is_some() {
                turn.finish(false);
            }
            answers.push(Candidate {
                provider,
                turn,
                job: trouble.is_none().then_some(job),
                trouble: trouble.map(Into::into),
                whole: false,
                list: ListState::new(2, ListAlignment::Top, px(200.)),
            });
        }
        if let Ok(text) = serde_json::to_string(&choices) {
            self.workspace_storage.lock().unwrap().set(ASKED, text);
        }
        self.agent_chat.active_mut().notice = None;
        let kept = &mut self.agent_chat.several;
        while kept.len() >= MAX_KEPT {
            let Some(oldest) = kept.iter().position(|comparison| comparison.running() == 0) else { break };
            kept.remove(oldest);
        }
        kept.push(Comparison {
            id,
            chat,
            draft,
            question: question.into(),
            sending,
            answers,
            roots,
            databases,
            allow_reads: false,
            continued: None,
            notice: None,
            shown: 0,
            width: Default::default(),
        });
        self.open_agent_page(ANSWERS_SCHEME, &answers_path(id), window, cx);
    }

    /// `task` is the chat's worktree, by its root and the key of the chat, which the agents may read and never write.
    fn start_several_worker(&mut self, request: Request, job: &Job, task: Option<(PathBuf, String)>, cx: &mut Context<Self>) -> Result<(), String> {
        let (worker, cancel, extension) = (job.cancel.clone(), job.cancel.clone(), job.extension.clone());
        let (tx, rx) = mpsc::unbounded();
        let work = move |mut request: Request, tx: mpsc::UnboundedSender<Message>| {
            let result = (|| {
                if let Some((root, key)) = task {
                    let tree = Tree::recover(&root, &key)?;
                    request.tools.folders = vec![Folder { name: "worktree".into(), path: tree.path }];
                }
                if cancel.load(Ordering::Acquire) {
                    return Err("Stopped".into());
                }
                agent_runtime::run(request, cancel.clone(), |event| {
                    if matches!(event, Event::CliOrigin(Origin::Extension(_))) && !extension.as_ref().is_some_and(ExtensionLaunch::claim) {
                        cancel.store(true, Ordering::Release);
                    }
                    let _ = tx.unbounded_send(Message::Event(event));
                })
            })();
            let _ = tx.unbounded_send(Message::Done(result));
        };
        self.start_agent_worker(request, tx, work).map_err(|error| error.to_string())?;
        let ticking = worker.clone();
        Self::follow_agent_worker(rx, cx, move |wb, cx| wb.several_tick(&ticking, cx), move |wb, message, cx| wb.several_message(&worker, message, cx));
        Ok(())
    }

    /// Whether the folders these answers can hold text of are still trusted, and their chat is still there.
    fn several_can_run(&self, comparison: &Comparison) -> bool {
        self.workspace_trust.is_trusted() && self.agent_chat.chat_of(comparison).is_some() && comparison.roots.iter().all(|root| self.agent_root_trusted(root))
    }

    fn several_of(&self, worker: &Arc<AtomicBool>) -> Option<&Comparison> {
        self.agent_chat.several.iter().find(|comparison| comparison.answers.iter().any(|answer| answer.works_for(worker)))
    }

    fn several_tick(&mut self, worker: &Arc<AtomicBool>, cx: &mut Context<Self>) {
        let Some(comparison) = self.several_of(worker) else { return };
        let id = comparison.id;
        // An agent that thinks for long sends nothing that would tell.
        if !self.several_can_run(comparison) {
            self.stop_agent_answers(id, None, cx);
        }
        self.redraw_agent_answers(id, cx);
    }

    fn several_message(&mut self, worker: &Arc<AtomicBool>, message: Message, cx: &mut Context<Self>) {
        let Some(comparison) = self.several_of(worker) else { return };
        let (id, permitted, granted) = (comparison.id, self.several_can_run(comparison), self.agent_project_reads());
        let Some(Comparison { answers, roots, allow_reads, .. }) = self.agent_chat.comparison_mut(id) else { return };
        let Some(answer) = answers.iter_mut().find(|answer| answer.works_for(worker)) else { return };
        let Some(job) = answer.job.as_mut() else { return };
        if !permitted {
            job.stop();
        }
        let stopped = job.cancel.load(Ordering::Acquire);
        let event = match message {
            Message::Done(result) => {
                let result = if stopped { Err("Stopped".into()) } else { result };
                answer.job = None;
                answer.turn.finish(result.is_ok());
                answer.trouble = result.err().map(Into::into);
                answer.list.remeasure_items(0..answer.list.item_count());
                return self.several_answered(id, cx);
            }
            Message::Event(_) if stopped => return,
            Message::Event(event) => event,
        };
        let rows = answer.list.item_count();
        match event {
            Event::CliOrigin(origin) => {
                if matches!(origin, Origin::Standalone(_)) {
                    job.extension = None;
                }
                return;
            }
            Event::Approval { mut step, title, detail, read_only, reply } => {
                // Its place is in a worktree or a project, not in the chat on screen, so there is nothing to open.
                step.path = None;
                answer.list.remeasure_items(0..1);
                if !read_only || !job.reads {
                    let _ = reply.send(false);
                } else if *allow_reads || granted.contains(&job.provider) {
                    add_roots(roots, &job.folders);
                    answer.turn.trail.push(step);
                    let _ = reply.send(true);
                } else {
                    answer.turn.trail.close();
                    job.permission = Some(Approval { step: Some(step), title, detail: detail.into(), read_only, reply: Answer::File(reply), id: next_permission() });
                    // The line in the chat and the badge say so too.
                    return cx.notify();
                }
            }
            // Neither is offered, and a dropped reply refuses it.
            Event::Host { .. } | Event::Data { .. } => return,
            event => {
                let text = matches!(event, Event::Text(_) | Event::Restart);
                answer.turn.follow(job, event);
                answer.list.remeasure_items(0..1);
                if text {
                    answer.list.remeasure_items(rows.saturating_sub(3)..rows);
                }
            }
        }
        self.redraw_agent_answers(id, cx);
    }

    /// One of them is done: the line in the chat counts it.
    fn several_answered(&mut self, id: u64, cx: &mut Context<Self>) {
        let seen = !self.agent_answers_groups(id).is_empty();
        let Some(comparison) = self.agent_chat.comparison(id) else { return };
        let chat = comparison.chat.clone();
        let shown = seen || (Arc::ptr_eq(&self.agent_chat.active().generation, &chat) && self.panel_view_visible(PANEL));
        if comparison.running() == 0
            && !shown
            && let Some(session) = self.agent_chat.chats.iter_mut().find(|session| Arc::ptr_eq(&session.generation, &chat))
        {
            session.unread = true;
        }
        cx.notify();
    }

    /// The groups whose shown tab has these answers.
    fn agent_answers_groups(&self, id: u64) -> Vec<u32> {
        let path = answers_path(id);
        let own = self.editors.active().filter(|editor| editor.document().is(ANSWERS_SCHEME, &path)).map(|_| self.editors.id);
        let others = self.editors.other_groups.iter().filter(|group| group.active_index().is_some_and(|index| group.editors[index].document().is(ANSWERS_SCHEME, &path)));
        own.into_iter().chain(others.map(|group| group.id)).collect()
    }

    /// Draws the editors again where these answers are on screen, and no other part of the window.
    fn redraw_agent_answers(&self, id: u64, cx: &mut Context<Self>) {
        let groups = self.agent_answers_groups(id);
        if groups.is_empty() {
            return;
        }
        if groups.iter().all(|group| self.part_of_group(*group) == Some(MAIN_PART)) {
            self.notify_parts(&[CachedPart::Grid(Part::Editor)], cx);
        } else {
            cx.notify();
        }
    }

    /// Ends the request of one answer, or of all.
    pub(super) fn stop_agent_answers(&mut self, id: u64, only: Option<usize>, cx: &mut Context<Self>) {
        let Some(comparison) = self.agent_chat.comparison_mut(id) else { return };
        match only {
            Some(at) => comparison.answers.get_mut(at).and_then(|answer| answer.job.as_mut()).into_iter().for_each(Job::stop),
            None => comparison.stop(),
        }
        cx.notify();
    }

    /// What holds for longer than once holds for all of them.
    pub(super) fn answer_several_permission(&mut self, permission: u64, allow: bool, remember: Remember, cx: &mut Context<Self>) {
        let asks = |answer: &Candidate| answer.job.as_ref().and_then(|job| job.permission.as_ref()).is_some_and(|asked| asked.id == permission);
        let Some(comparison) = self.agent_chat.several.iter().find(|comparison| comparison.answers.iter().any(asks)) else { return };
        let (id, valid) = (comparison.id, self.several_can_run(comparison));
        let every = valid && allow && remember != Remember::No;
        let Some(Comparison { answers, roots, allow_reads, .. }) = self.agent_chat.comparison_mut(id) else { return };
        *allow_reads |= every;
        let mut readers = Vec::new();
        for answer in answers.iter_mut().filter(|answer| every || asks(answer)) {
            let Some(job) = &mut answer.job else { continue };
            let Some(Approval { step, reply: Answer::File(reply), .. }) = job.permission.take() else { continue };
            let granted = valid && allow && !job.cancel.load(Ordering::Acquire);
            if granted {
                add_roots(roots, &job.folders);
                readers.push(job.provider);
            }
            if let Some(step) = step {
                answer.turn.trail.push(if granted { step } else { step.denied() });
                answer.list.remeasure_items(0..1);
            }
            let _ = reply.send(granted);
        }
        match remember {
            Remember::Project if every => self.allow_agent_project_reads(&readers),
            Remember::Everyone if every => self.allow_agent_project_reads(&super::AGENTS),
            _ => {}
        }
        cx.notify();
    }

    fn several_notice(&mut self, id: u64, notice: &str, cx: &mut Context<Self>) {
        if let Some(comparison) = self.agent_chat.comparison_mut(id) {
            comparison.notice = Some(notice.into());
            cx.notify();
        }
    }

    /// The question and this answer become a turn of the chat. Nothing is sent: the next message goes on from there.
    pub(super) fn continue_agent_answer(&mut self, id: u64, at: usize, window: &mut Window, cx: &mut Context<Self>) {
        let Some(comparison) = self.agent_chat.comparison(id).filter(|comparison| comparison.continued.is_none()) else { return };
        let Some(answer) = comparison.answers.get(at).filter(|answer| answer.answered()) else { return };
        let (chat, provider) = (comparison.chat.clone(), answer.provider);
        let Some(session) = self.agent_chat.chat_of(comparison) else { return self.several_notice(id, CLOSED, cx) };
        if !session.available() {
            return self.several_notice(id, BUSY, cx);
        }
        // The provider keeps a shared chat itself and never got this message, so it learns of it as of a guest's.
        let own = provider == session.provider && session.shared.is_none();
        // The press hands on also what a local model said.
        let role = if provider == Provider::Local { Role::Continued } else { Role::Answer };
        let turn = Turn { guest: (!own).then_some(Guest { provider, role }), ..answer.turn.copy() };
        let (draft, roots, databases) = (comparison.draft.clone(), comparison.roots.clone(), comparison.databases.clone());
        let Some(session) = self.agent_chat.chats.iter_mut().find(|session| Arc::ptr_eq(&session.generation, &chat)) else { return };
        let key = session.key.clone();
        let unchanged = session.several_draft().is_ok_and(|(now, _)| now == draft);
        if unchanged {
            session.submit_context();
            (session.input, session.suggested, session.retry) = (InputBox::default(), None, None);
        }
        add_roots(&mut session.context_roots, &roots);
        session.hold_databases(databases);
        if own {
            // Its provider does not have this turn either: the next message brings the chat along.
            session.remote = None;
        }
        session.notice = None;
        let gone = session.push_turn(turn);
        self.agent_chat.folds.retain(|(turn, _), _| !gone.contains(turn));
        if let Some(comparison) = self.agent_chat.comparison_mut(id) {
            (comparison.continued, comparison.notice) = (Some(at), None);
        }
        self.store_agent_turns(&key);
        self.open_chat(&key, window, cx);
        if self.agent_chat.active().key == key {
            self.agent_chat.show_newest();
        }
        cx.notify();
    }

    /// "Compare Differences...": two answers in the diff editor. With three, a menu asks which.
    pub(super) fn compare_agent_answers(&mut self, id: u64, window: &mut Window, cx: &mut Context<Self>) {
        let Some(comparison) = self.agent_chat.comparison(id) else { return };
        let done: Vec<(usize, &str)> = comparison.answers.iter().enumerate().filter(|(_, answer)| answer.answered()).map(|(at, answer)| (at, provider_name(answer.provider))).collect();
        let mut pairs = Vec::new();
        for (index, (first, left)) in done.iter().enumerate() {
            for (second, right) in &done[index + 1..] {
                pairs.push(row(format!("{left} and {right}"), "", "diff", (*first, *second)));
            }
        }
        match pairs.as_slice() {
            [] => {}
            [(_, Some(pair))] => self.show_answer_differences(id, *pair, window, cx),
            _ => self.agent_choice("Compare Differences".into(), pairs, window, cx, move |wb, pair, window, cx| wb.show_answer_differences(id, pair, window, cx)),
        }
    }

    fn show_answer_differences(&mut self, id: u64, (first, second): (usize, usize), window: &mut Window, cx: &mut Context<Self>) {
        const TEXT: &str = "isle-answer-text";
        let Some(comparison) = self.agent_chat.comparison(id) else { return };
        let texts: Vec<(&str, String)> = [first, second].into_iter().filter_map(|at| comparison.answers.get(at)).map(|answer| (provider_name(answer.provider), answer.turn.text().to_owned())).collect();
        let mut sides = Vec::with_capacity(2);
        for (name, text) in &texts {
            let path = PathBuf::from(format!("/{id}/{name}.md"));
            if self.try_open_document(&crate::editor::uri_value(TEXT, &path), &serde_json::Value::Null, &serde_json::json!(text), false, cx).is_err() {
                return self.several_notice(id, "The answers cannot be shown as a diff.", cx);
            }
            sides.push(crate::diff_editor::Side { scheme: TEXT.into(), path });
        }
        let ([left, right], [(a, _), (b, _)]) = (&sides[..], &texts[..]) else { return };
        self.compare_resources(left.clone(), right.clone(), Some(format!("{a} ↔ {b}")), window, cx);
    }
}
