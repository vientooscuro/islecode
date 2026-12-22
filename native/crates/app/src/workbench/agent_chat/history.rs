//! A small workspace index is read on project switch. Transcripts stay in the
//! storage cache until the corresponding session is opened.
use super::*;
use serde::{Deserialize, Serialize};

const INDEX: &str = "islecode.agents.v1";
const PREFIX: &str = "islecode.agents.turns.";
// One full-sized successful answer and its prompt must always fit.
const HISTORY_BYTES: usize = 512 * 1024 + LIMIT;
const INDEX_BYTES: usize = 1024 * 1024;
const TRANSCRIPT_BYTES: usize = HISTORY_BYTES * 6 + 1024 * 1024;
pub(in crate::workbench) fn private_storage_key(key: &str) -> bool {
    key.starts_with("islecode.agents.")
}

#[derive(Serialize, Deserialize)]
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
        let history = self
            .workspace_storage
            .lock()
            .unwrap()
            .get(INDEX)
            .filter(|text| text.len() <= INDEX_BYTES)
            .and_then(|text| serde_json::from_str::<History>(text).ok());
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
                    session.model = entry.model.filter(|m| agent_runtime::valid_model(m));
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
        if let Some(stored) = stored {
            match serde_json::from_str::<Transcript>(&stored) {
                Ok(transcript) => {
                    session.context_roots = transcript.context_roots;
                    for turn in transcript.turns.into_iter().take(MAX_TURNS) {
                        let mut row = Turn {
                            sending: message::Sending::restore(&turn.question, turn.own, turn.sent),
                            question: turn.question.into(),
                            answer: turn.answer,
                            model: turn.model,
                            usage: turn.usage,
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
    }

    pub(super) fn store_agent_sessions(&mut self) {
        if !self.agent_chat.storage_ready {
            return;
        }
        let save = self.agent_chat.save;
        let sessions = self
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
            .map(|session| session.record(save))
            .collect::<Vec<_>>();
        if !save && sessions.is_empty() {
            let mut storage = self.workspace_storage.lock().unwrap();
            if storage.get(INDEX).is_some() {
                storage.delete(INDEX);
            }
            return;
        }
        if let Ok(index) = serde_json::to_string(&History { save, sessions })
            && index.len() <= INDEX_BYTES
        {
            self.workspace_storage.lock().unwrap().set(INDEX, index);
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
