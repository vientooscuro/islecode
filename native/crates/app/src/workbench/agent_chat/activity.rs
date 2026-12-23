//! What Agent Activity (`workbench/agent_activity.rs`) needs from the chats and from the rules for provider logs.
use super::*;
use std::time::SystemTime;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(in crate::workbench) enum ChatState {
    Waiting,
    Working,
    Idle,
}

/// A chat of the Agents panel. A shared one has a provider log too, which `remote` names.
#[derive(Clone, Debug)]
pub(in crate::workbench) struct ChatRow {
    pub key: String,
    pub provider: Provider,
    pub title: String,
    pub model: Option<String>,
    pub folder: Option<PathBuf>,
    pub remote: Option<String>,
    pub state: ChatState,
    pub step: Option<String>,
    pub input: u64,
    pub output: u64,
}

pub(in crate::workbench) fn provider_label(provider: Provider) -> &'static str {
    provider_name(provider)
}

/// None for a provider that keeps no chats.
pub(in crate::workbench) fn resume_command(provider: Provider, id: &str) -> Option<String> {
    match provider {
        Provider::Codex => Some(format!("codex resume {id}")),
        Provider::Claude => Some(format!("claude --resume {id}")),
        Provider::Cursor | Provider::Local => None,
    }
}

pub(in crate::workbench) fn log_title(provider: Provider, question: &str) -> String {
    provider_log::chat_title(provider, question)
}

pub(in crate::workbench) fn open_log(path: &Path) -> Option<std::fs::File> {
    provider_log::open_log(path)
}

/// The folders of the Codex and the Claude Code logs.
pub(in crate::workbench) fn log_directories() -> Option<(PathBuf, PathBuf)> {
    let home = crate::home_dir().filter(|path| path.is_absolute())?;
    Some((
        import::history_dir(&home, "CODEX_HOME", ".codex").join("sessions"),
        import::history_dir(&home, "CLAUDE_CONFIG_DIR", ".claude").join("projects"),
    ))
}

/// The logs `depth` folders under `dir`, newest folder first, at most `budget` directory entries.
pub(in crate::workbench) fn log_files(dir: &Path, depth: usize, budget: &mut usize) -> Vec<(SystemTime, PathBuf, u64)> {
    let mut files = Vec::new();
    import::candidates(dir, depth, budget, &mut files);
    files
}

impl Workbench {
    pub(in crate::workbench) fn provider_history_enabled(&self) -> bool {
        self.agent_sync_enabled()
    }

    pub(in crate::workbench) fn activity_chats(&self) -> Vec<ChatRow> {
        let started = |session: &&Session| self.agent_session_visible(session) && (session.job.is_some() || !session.turns.is_empty());
        self.agent_chat
            .chats
            .iter()
            .filter(started)
            .map(|session| {
                let approval = session.job.as_ref().and_then(|job| job.permission.as_ref());
                let several = self.agent_chat.answers_of(session).filter(|comparison| comparison.running() > 0);
                let (state, step) = match (&session.job, approval) {
                    (_, Some(approval)) => (ChatState::Waiting, Some(approval.title.clone())),
                    (Some(job), None) => (ChatState::Working, Some(job.label.clone())),
                    (None, None) if let Some(comparison) = several => match comparison.waiting() {
                        Some((_, approval)) => (ChatState::Waiting, Some(approval.title.clone())),
                        None => (ChatState::Working, Some(format!("Asking {}", comparison.names()))),
                    },
                    (None, None) => (ChatState::Idle, session.unread.then(|| "Unread answer".to_owned())),
                };
                let usage = session.turns.iter().filter_map(|turn| turn.usage);
                let (input, output) = usage.fold((0, 0), |(input, output), usage| (input + usage.0, output + usage.1));
                ChatRow {
                    key: session.key.clone(),
                    provider: session.provider,
                    title: session.label(),
                    model: session.turns.iter().rev().find_map(|turn| turn.model.clone()).or_else(|| session.model.clone()),
                    folder: session.tree.as_ref().map(|tree| tree.path.clone()),
                    remote: session.shared.as_ref().and(session.remote.clone()),
                    state,
                    step,
                    input,
                    output,
                }
            })
            .collect()
    }

    /// The question of a recorded turn, while its chat is open.
    pub(in crate::workbench) fn agent_turn_question(&self, session: &str, turn: &str) -> Option<String> {
        let turns = &self.agent_chat.find(session)?.turns;
        let turn = turns.iter().find(|known| known.checkpoint.as_ref().is_some_and(|checkpoint| checkpoint.id() == turn))?;
        turn.question.lines().find(|line| !line.trim().is_empty()).map(|line| line.trim().chars().take(80).collect())
    }

    #[cfg(test)]
    pub(in crate::workbench) fn fake_agent_turn(&mut self, checkpoint: Option<super::super::agent_checkpoints::TurnRef>) {
        let mut turn = Turn { question: "Fix it".into(), answer: "Done.".into(), checkpoint, ..Default::default() };
        turn.finish(true);
        self.agent_chat.active_mut().turns.push(turn);
        self.agent_chat.reset_view();
    }

    /// The worktree task that the panel shows.
    pub(in crate::workbench) fn active_agent_task(&self) -> Option<String> {
        let session = self.agent_chat.active();
        session.root.as_ref().map(|_| session.key.clone())
    }

    /// Whether the Agents panel may show the provider session that started in `root`.
    pub(in crate::workbench) fn can_open_provider_chat(&self, root: &Path) -> bool {
        self.agent_sync_enabled() && self.agent_root_trusted(root)
    }

    pub(in crate::workbench) fn open_chat(&mut self, key: &str, window: &mut Window, cx: &mut Context<Self>) {
        self.agent_chat.select_key(key);
        self.open_panel_view(PANEL, cx);
        self.selected_agent_changed(window, cx);
    }

    /// Shows a provider session as a shared chat, as choosing it in Chat History does. Its log loads when the panel shows it.
    pub(in crate::workbench) fn open_provider_chat(&mut self, provider: Provider, id: &str, root: &Path, title: Option<String>, window: &mut Window, cx: &mut Context<Self>) {
        if !self.can_open_provider_chat(root) {
            return;
        }
        self.load_agent_history();
        let same = |session: &&Session| {
            session.provider == provider && session.remote.as_deref() == Some(id) && session.shared.as_ref().is_some_and(|link| link.root == root)
        };
        if let Some(key) = self.agent_chat.chats.iter().find(same).map(|session| session.key.clone()) {
            self.agent_chat.select_key(&key);
        } else if self.agent_chat.add(provider) {
            let session = self.agent_chat.active_mut();
            session.share(root.to_owned());
            session.remote = Some(id.to_owned());
            // The preview has no name for a chat before its first turn ends.
            session.title = title;
        }
        self.open_panel_view(PANEL, cx);
        self.selected_agent_changed(window, cx);
    }
}
