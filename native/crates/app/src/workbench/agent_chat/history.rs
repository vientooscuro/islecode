//! A small workspace index is read on project switch. Transcripts stay in the
//! storage cache until the corresponding session is opened.
use super::*;
use serde::{Deserialize, Serialize};

const INDEX: &str = "islecode.agents.v1";
const PREFIX: &str = "islecode.agents.turns.";
// The chats of providers the v1 index cannot hold (`Provider::in_v1_index`).
// Older versions clear all keys under PREFIX on opt-out. Keep only task links outside it.
const NEWER_HISTORY: &str = "islecode.agents.turns.newer";
/// The key of the Databases extension's workspace state.
const DATABASES: &str = "rscode.databases";
const NEWER_TASKS: &str = "islecode.agents.newerTasks.v1";
// One full-sized successful answer and its prompt must always fit.
const HISTORY_BYTES: usize = 512 * 1024 + LIMIT;
const INDEX_BYTES: usize = 1024 * 1024;
const TRANSCRIPT_BYTES: usize = HISTORY_BYTES * 6 + 1024 * 1024;
pub(in crate::workbench) fn private_storage_key(key: &str) -> bool {
    key.starts_with("islecode.agents.")
}

#[derive(Default, Serialize, Deserialize)]
struct History {
    save: bool,
    sessions: Vec<Record>,
}
#[derive(Serialize, Deserialize)]
struct Record {
    key: String,
    provider: Provider,
    title: Option<String>,
    model: Option<String>,
    remote: Option<String>,
    #[serde(default)]
    origin: Option<agent_runtime::Origin>,
    root: Option<PathBuf>,
    #[serde(default)]
    scratch: Option<String>,
    #[serde(default)]
    prefer_extension: bool,
    #[serde(default)]
    effort: Option<String>,
}

#[derive(Serialize, Deserialize)]
struct Transcript {
    // Only the submitted transcript depends on these folders. Keep them together
    // so large multi-root workspaces cannot crowd task links out of the index.
    context_roots: Vec<PathBuf>,
    turns: Vec<Exchange>,
    /// The databases whose rows can be in the turns, always written. Older versions read past it and write none, which
    /// is not the same as an empty list.
    #[serde(default)]
    databases: Option<Vec<review::Database>>,
}
#[derive(Serialize, Deserialize)]
struct Exchange {
    question: String,
    answer: String,
    model: Option<String>,
    usage: Option<(u64, u64)>,
    /// The length of the user's own words at the start of the question, when attachments follow them.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    own: Option<usize>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    sent: Vec<message::Sent>,
    /// Older versions read past it and show the answer as the chat's own.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    guest: Option<Guest>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    quotes_local: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    follows: bool,
}

impl Provider {
    /// Old clients reject the whole v1 index on a provider they do not know.
    fn in_v1_index(self) -> bool {
        match self {
            Self::Codex | Self::Claude => true,
            Self::Cursor | Self::Local => false,
        }
    }
}

impl History {
    /// Old clients rewrite the v1 index on every save. Splice the newer providers
    /// back into the order without changing the records an old client sees.
    fn read(storage: &storage::Storage) -> Option<Self> {
        let get = |key: &str| storage.get(key).filter(|text| text.len() <= INDEX_BYTES);
        let mut history = get(INDEX).and_then(|text| serde_json::from_str::<Self>(text).ok()).unwrap_or_default();
        let newer = if history.save { get(NEWER_HISTORY).or_else(|| get(NEWER_TASKS)) } else { get(NEWER_TASKS) };
        if let Some(rows) = newer.and_then(|text| serde_json::from_str::<Vec<(usize, Record)>>(text).ok()) {
            history.sessions.truncate(MAX_CHATS);
            for (at, row) in rows.into_iter().take(MAX_CHATS) {
                if !row.provider.in_v1_index() {
                    history.sessions.insert(at.min(history.sessions.len()), row);
                }
            }
        }
        (history.save || !history.sessions.is_empty()).then_some(history)
    }
}

impl Session {
    fn record(&self, save: bool) -> Record {
        Record {
            key: self.key.clone(),
            provider: self.provider,
            title: (save && (self.title.is_some() || !self.turns.is_empty())).then(|| self.label()),
            model: save.then(|| self.model.clone()).flatten(),
            effort: save.then(|| self.effort.clone()).flatten(),
            // A CLI can update the saved thread before it has emitted success.
            // After a crash replay the committed snapshot instead of that thread.
            remote: if save && self.job.is_none() { self.remote.clone() } else { None },
            origin: if save && self.remote.is_some() { self.origin.clone() } else { None },
            root: self.root.clone(),
            prefer_extension: save && self.prefer_extension,
            scratch: if save { self.scratch.clone() } else { None },
        }
    }
    fn transcript(&self) -> Vec<Exchange> {
        let mut remaining = HISTORY_BYTES;
        let mut turns = Vec::new();
        for turn in self.turns.iter().rev().filter(|turn| turn.complete) {
            let Some(answer) = turn.finished.as_ref() else { continue };
            let size = answer.len() + turn.question.len();
            if size > remaining {
                break;
            }
            turns.push(Exchange {
                question: turn.question.to_string(),
                answer: answer.to_string(),
                model: turn.model.clone(),
                usage: turn.usage,
                own: turn.sending.own_length(&turn.question),
                sent: turn.sending.sent.clone(),
                guest: turn.guest,
                quotes_local: turn.quotes_local,
                follows: turn.follows,
            });
            remaining -= size;
        }
        turns.reverse();
        turns
    }
}

impl Workbench {
    pub(in crate::workbench) fn reset_agent_sessions(&mut self) {
        self.cancel_agent_jobs();
        self.agent_chat.chats = vec![Session::new(Provider::Codex)];
        self.agent_chat.save = false;
        self.agent_chat.storage_ready = false;
        self.agent_chat.reset_view();
    }

    pub(in crate::workbench) fn restore_agent_sessions(&mut self) {
        self.cancel_agent_jobs();
        self.agent_chat.storage_ready = true;
        let history = History::read(&self.workspace_storage.lock().unwrap());
        self.agent_chat.chats.clear();
        self.agent_chat.save = false;
        if let Some(history) = history {
            self.agent_chat.save = history.save;
            for entry in history.sessions.into_iter().take(MAX_CHATS) {
                if entry.key.len() != 32
                    || !entry.key.bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
                    || self.agent_chat.find(&entry.key).is_some()
                    || (!history.save && entry.root.is_none())
                {
                    continue;
                }
                let mut session = Session::new(entry.provider);
                session.key = entry.key;
                session.root = entry.root;
                if history.save {
                    session.prefer_extension = entry.prefer_extension;
                    session.scratch = entry
                        .scratch
                        .filter(|key| key.len() == 32 && key.bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase()));
                    session.title = entry.title;
                    session.model = entry.model.filter(|m| agent_runtime::valid_model_for(session.provider, m));
                    session.effort = entry.effort.filter(|effort| agent_runtime::valid_effort(effort));
                    session.remote = entry.remote.filter(|id| agent_runtime::valid_id(id));
                    session.origin = entry.origin;
                    session.pending_history = true;
                }
                self.agent_chat.chats.push(session);
            }
        }
        if self.agent_chat.chats.is_empty() {
            self.agent_chat.chats.push(Session::new(Provider::Codex));
        }
        self.agent_chat.reset_view();
    }

    pub(super) fn load_agent_history(&mut self) {
        let session = self.agent_chat.active_mut();
        if !std::mem::take(&mut session.pending_history) {
            return;
        }
        let key = format!("{PREFIX}{}", session.key);
        let stored = self
            .workspace_storage
            .lock()
            .unwrap()
            .get(&key)
            .filter(|text| text.len() <= TRANSCRIPT_BYTES)
            .map(str::to_owned);
        let mut untold = false;
        if let Some(stored) = stored {
            match serde_json::from_str::<Transcript>(&stored) {
                Ok(transcript) => {
                    session.context_roots = transcript.context_roots;
                    untold = transcript.databases.is_none() && !transcript.turns.is_empty();
                    session.held = transcript.databases.unwrap_or_default();
                    for turn in transcript.turns.into_iter().take(MAX_TURNS) {
                        let mut row = Turn {
                            sending: message::Sending::restore(&turn.question, turn.own, turn.sent),
                            question: turn.question.into(),
                            answer: turn.answer,
                            model: turn.model,
                            usage: turn.usage,
                            guest: turn.guest,
                            quotes_local: turn.quotes_local,
                            follows: turn.follows,
                            ..Default::default()
                        };
                        row.finish(true);
                        session.turns.push(row);
                    }
                }
                Err(_) => {
                    session.remote = None;
                    session.notice = Some("Saved messages could not be loaded. Start a new chat.".into());
                }
            }
        }
        if session.turns.is_empty() {
            session.remote = None;
        }
        let count = session.turns.len();
        self.agent_chat.list.reset(count);
        self.agent_chat.list.scroll_to_end();
        if untold && self.project_has_data() {
            self.agent_chat.active_mut().held = vec![review::Database::unnamed()];
        }
    }

    /// Whether a chat of this project could have asked a database: it is a database project, or has connections or
    /// permissions to read some.
    fn project_has_data(&self) -> bool {
        let chat = &self.agent_chat;
        if self.database_project || !chat.project.is_empty() || !chat.sources.connected.is_empty() || !chat.sources.saved.is_empty() || !self.agent_grants().is_empty() {
            return true;
        }
        // The workspace state of the extension. Its answer to a question would come after the chat is on screen.
        let storage = self.workspace_storage.lock().unwrap();
        let state = storage.get(DATABASES).and_then(|text| serde_json::from_str::<serde_json::Value>(text).ok());
        state.is_some_and(|state| state["connections"].as_array().is_some_and(|connections| !connections.is_empty()))
    }

    pub(super) fn store_agent_sessions(&mut self) {
        if !self.agent_chat.storage_ready {
            return;
        }
        let save = self.agent_chat.save;
        let mut history = History { save, sessions: Vec::new() };
        let mut newer = Vec::new();
        let mut tasks = Vec::new();
        for (position, session) in self
            .agent_chat
            .chats
            .iter()
            .filter(|s| s.shared.is_none())
            .filter(|session| {
                session.root.is_some()
                    || (save
                        && (!session.turns.is_empty()
                            || session.pending_history
                            || session.model.is_some()
                            || session.effort.is_some()
                            || session.prefer_extension
                            || session.title.is_some()))
            })
            .enumerate()
        {
            if session.provider.in_v1_index() {
                history.sessions.push(session.record(save));
                continue;
            }
            if save {
                newer.push((position, session.record(true)));
            }
            if session.root.is_some() {
                tasks.push((position, session.record(false)));
            }
        }
        let encoded = (serde_json::to_string(&history), serde_json::to_string(&newer), serde_json::to_string(&tasks));
        if let (Ok(index), Ok(messages), Ok(links)) = encoded
            && index.len() + messages.len() + links.len() <= INDEX_BYTES
        {
            let mut storage = self.workspace_storage.lock().unwrap();
            for (key, text, keep) in [
                (INDEX, index, save || !history.sessions.is_empty()),
                (NEWER_HISTORY, messages, !newer.is_empty()),
                (NEWER_TASKS, links, !tasks.is_empty()),
            ] {
                if keep {
                    storage.set(key, text);
                } else if storage.get(key).is_some() {
                    storage.delete(key);
                }
            }
        } else {
            self.agent_chat.active_mut().notice = Some("Could not save the chat index. The previous index was kept.".into());
        }
    }

    pub(super) fn store_agent_turns(&mut self, key: &str) {
        if !self.agent_chat.save {
            return;
        }
        let Some(session) = self.agent_chat.find_mut(key).filter(|s| s.shared.is_none() && !s.pending_history) else {
            return;
        };
        let transcript = Transcript {
            context_roots: session.context_roots.clone(),
            turns: session.transcript(),
            databases: Some(session.held.clone()),
        };
        if let Ok(text) = serde_json::to_string(&transcript)
            && text.len() <= TRANSCRIPT_BYTES
        {
            self.workspace_storage.lock().unwrap().set(&format!("{PREFIX}{key}"), text);
        } else {
            session.remote = None;
            session.notice = Some("Could not save this conversation. The previous transcript was kept.".into());
        }
    }

    pub(super) fn forget_agent_history(&mut self, key: &str) {
        if !self.agent_chat.storage_ready {
            return;
        }
        self.workspace_storage.lock().unwrap().delete(&format!("{PREFIX}{key}"));
    }

    pub(super) fn set_agent_history(&mut self, save: bool) {
        if !self.agent_chat.storage_ready {
            self.agent_chat.active_mut().notice = Some("Project storage is unavailable. Reopen the workspace.".into());
            return;
        }
        if self.agent_chat.running() != 0 {
            self.agent_chat.active_mut().notice = Some("Wait for active sessions to finish before changing history.".into());
            return;
        }
        self.agent_chat.save = save;
        if save {
            for key in self.agent_chat.chats.iter().map(|s| s.key.clone()).collect::<Vec<_>>() {
                self.store_agent_turns(&key);
            }
        } else {
            for session in &mut self.agent_chat.chats {
                if session.shared.is_some() {
                    continue;
                }
                session.remote = None;
                session.pending_history = false;
            }
            let mut db = self.workspace_storage.lock().unwrap();
            let keys = db.items_with_prefix(PREFIX).map(|(key, _)| key.to_owned()).collect::<Vec<_>>();
            for key in keys {
                db.delete(&key);
            }
        }
        self.store_agent_sessions();
    }
}

#[test]
fn history_includes_a_large_successful_exchange() {
    let mut s = Session::new(Provider::Claude);
    for (q, a) in [("first".into(), "earlier".into()), ("p".repeat(LIMIT), "x".repeat(512 * 1024))] {
        let mut turn = Turn {
            question: SharedString::from(q),
            answer: a,
            ..Default::default()
        };
        turn.finish(true);
        s.turns.push(turn);
    }
    let exchanges = s.transcript();
    assert_eq!(exchanges.len(), 1);
    assert_eq!(exchanges[0].answer.len(), 512 * 1024);
}

#[gpui::test]
fn newer_providers_survive_an_older_client_rewriting_the_index(cx: &mut gpui::TestAppContext) {
    use super::super::part_grid::tests::{open, stores};
    let stores = stores();
    let (wb, cx) = open(None, &stores, cx);
    wb.update(cx, |wb, _| {
        let providers = [Provider::Local, Provider::Codex, Provider::Cursor, Provider::Local, Provider::Claude, Provider::Cursor];
        wb.agent_chat.chats = providers.into_iter().map(Session::new).collect();
        for session in &mut wb.agent_chat.chats {
            session.title = Some("saved".into());
        }
        let local = wb.agent_chat.active_mut();
        local.model = Some("0123456789abcdef0123456789abcdef/model".into());
        local.root = Some(PathBuf::from("task"));
        wb.agent_chat.chats[2].root = Some(PathBuf::from("cursor-task"));
        let keys = [0, 2].map(|at| wb.agent_chat.chats[at].key.clone());
        wb.set_agent_history(true);
        {
            let mut db = stores.workspace.lock().unwrap();
            let mut legacy: History = serde_json::from_str(db.get(INDEX).unwrap()).unwrap();
            assert_eq!(legacy.sessions.iter().map(|row| row.provider).collect::<Vec<_>>(), [Provider::Codex, Provider::Claude]);
            legacy.sessions[0].title = Some("renamed".into());
            db.set(INDEX, serde_json::to_string(&legacy).unwrap());
        }
        wb.restore_agent_sessions();
        assert_eq!(wb.agent_chat.chats.iter().map(|s| s.provider).collect::<Vec<_>>(), providers);
        assert_eq!(wb.agent_chat.chats[1].title.as_deref(), Some("renamed"));
        assert_eq!(wb.agent_chat.active().model.as_deref(), Some("0123456789abcdef0123456789abcdef/model"));

        // The old client disables history by deleting every transcript and its own index.
        {
            let mut db = stores.workspace.lock().unwrap();
            db.delete(INDEX);
            for key in db.items_with_prefix(PREFIX).map(|(key, _)| key.to_owned()).collect::<Vec<_>>() {
                db.delete(&key);
            }
            assert!(!db.items_with_prefix("islecode.agents.").any(|(_, value)| value.contains("saved") || value.contains("0123456789abcdef0123456789abcdef/model")));
        }
        wb.restore_agent_sessions();
        let tasks = wb.agent_chat.chats.iter().map(|s| (s.provider, s.key.as_str(), s.root.as_deref())).collect::<Vec<_>>();
        assert_eq!(tasks, [
            (Provider::Local, keys[0].as_str(), Some(Path::new("task"))),
            (Provider::Cursor, keys[1].as_str(), Some(Path::new("cursor-task"))),
        ]);
        assert!(!wb.agent_chat.save && wb.agent_chat.chats.iter().all(|s| s.title.is_none() && s.model.is_none()));

        // A Cursor row in the v1 index is still read, and the next save moves it out.
        let row = Session::new(Provider::Cursor).record(true);
        let key = row.key.clone();
        {
            let mut db = stores.workspace.lock().unwrap();
            db.delete(NEWER_TASKS);
            db.set(INDEX, serde_json::to_string(&History { save: true, sessions: vec![row] }).unwrap());
        }
        wb.restore_agent_sessions();
        assert_eq!((wb.agent_chat.active().provider, &wb.agent_chat.active().key), (Provider::Cursor, &key));
        wb.store_agent_sessions();
        assert!(!stores.workspace.lock().unwrap().get(INDEX).unwrap().contains(&key));
        wb.restore_agent_sessions();
        assert_eq!(wb.agent_chat.active().key, key);
    });
}
