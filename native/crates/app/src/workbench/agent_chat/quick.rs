//! One question to an agent outside of a chat: a commit message, an edit of the selection, a conflict. It has no tools
//! and no memory, and nothing of it is kept. The caller shows the answer, and only the user puts it to use.
#![allow(dead_code, reason = "the panels take it with the branches of the AI integration")]
use super::*;

/// The setting that names the agent for these questions. `auto` takes the one of the chat used last.
const QUICK: &str = "rscode.agents.quickAgent";

pub(in crate::workbench) enum QuickEvent {
    /// The answer as far as it came.
    Text(String),
    Done(Result<String, String>),
}

/// Dropping it stops the request.
pub(in crate::workbench) struct QuickRun {
    cancel: Arc<AtomicBool>,
    pub events: mpsc::UnboundedReceiver<QuickEvent>,
}

impl Drop for QuickRun {
    fn drop(&mut self) {
        self.cancel.store(true, Ordering::Release);
    }
}

impl QuickRun {
    /// The whole answer, for a caller that does not show it grow.
    pub(in crate::workbench) async fn answer(mut self) -> Result<String, String> {
        while let Some(event) = self.events.next().await {
            if let QuickEvent::Done(result) = event {
                return result;
            }
        }
        Err("The agent stopped.".into())
    }
}

impl Workbench {
    fn quick_agent(&self) -> (Provider, Option<String>, Option<String>) {
        let wanted = match self.setting(QUICK).as_str() {
            Some("codex") => Some(Provider::Codex),
            Some("claude") => Some(Provider::Claude),
            Some("cursor") => Some(Provider::Cursor),
            Some("local") => Some(Provider::Local),
            _ => None,
        };
        // The first chat is the one used last. Its provider's newest chat knows the model.
        let provider = wanted.filter(|provider| self.provider_enabled(*provider)).unwrap_or(self.agent_chat.active().provider);
        let chat = self.agent_chat.chats.iter().find(|chat| chat.provider == provider);
        (provider, chat.and_then(|chat| chat.model.clone()), chat.and_then(|chat| chat.effort.clone()))
    }

    /// Who answers a quick question, for the text that says where the code goes.
    pub(in crate::workbench) fn quick_agent_name(&self) -> &'static str {
        provider_name(self.quick_agent().0)
    }

    /// Sends the prompt at once, so the caller has asked the user. Secrets of a known form are masked.
    pub(in crate::workbench) fn ask_quick(&self, prompt: &str, images: Vec<agent_runtime::ImageAttachment>, cx: &gpui::App) -> Result<QuickRun, String> {
        if !self.workspace_trust.is_trusted() {
            return Err("Trust the workspace to use an agent here.".into());
        }
        let (provider, model, effort) = self.quick_agent();
        if !self.provider_enabled(provider) {
            return Err(format!("{} is turned off in Settings under Agents.", provider_name(provider)));
        }
        // An extension's CLI belongs to a chat, which watches that the extension stays.
        let cli = Cli { extension: None, prefer_extension: false, approved_location: false, ..self.provider_cli(provider, None, cx) };
        let request = Request {
            provider,
            cli,
            images,
            autonomous: false,
            prompt: crate::secret_text::mask(prompt).into_owned(),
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
            tools: Default::default(),
        };
        let (tx, events) = mpsc::unbounded();
        let run = QuickRun { cancel: Arc::default(), events };
        let cancel = run.cancel.clone();
        std::thread::Builder::new()
            .name("agent-quick".into())
            .spawn(move || {
                let mut text = String::new();
                let result = agent_runtime::run(request, cancel, |event| match event {
                    Event::Text(part) => {
                        text.push_str(&part);
                        let _ = tx.unbounded_send(QuickEvent::Text(text.clone()));
                    }
                    Event::Restart => text.clear(),
                    _ => {}
                });
                let _ = tx.unbounded_send(QuickEvent::Done(result.map(|_| text)));
            })
            .map_err(|error| error.to_string())?;
        Ok(run)
    }
}
