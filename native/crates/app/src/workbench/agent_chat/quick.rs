//! One question to an agent outside of a chat: a commit message, an edit of the selection, a conflict. It has no tools
//! and no memory, and nothing of it is kept. The caller shows the answer, and only the user puts it to use.
use super::*;

/// The setting that names the agent for these questions. `auto` takes the one of the chat used last.
const QUICK: &str = "rscode.agents.quickAgent";

pub(in crate::workbench) enum QuickEvent {
    /// The answer begins.
    Writing,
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
        let provider = wanted.unwrap_or(self.agent_chat.active().provider);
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
        // Never another one in its place: the text may be meant for a local model only.
        // Until the first look at this computer Cursor's own error says what is missing.
        let unknown = provider == Provider::Cursor && self.agent_chat.found.is_none() && self.setting(CURSOR) != serde_json::json!(false);
        if let Some(reason) = self.agent_guest_refused(provider).filter(|_| !unknown) {
            return Err(reason.into());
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
        start_quick(request, None)
    }

    /// Asks an agent that helps another one. With `tree` it can read that worktree.
    pub(super) fn ask_helper(&mut self, request: Request, tree: Option<(PathBuf, String)>) -> Result<QuickRun, String> {
        #[cfg(test)]
        if let Some(asked) = &mut self.agent_chat.asked {
            let (tx, mut messages) = mpsc::unbounded();
            let (events, rx) = mpsc::unbounded();
            asked.push((request, tx));
            std::thread::spawn(move || {
                let mut text = String::new();
                while let Some(message) = futures::executor::block_on(messages.next()) {
                    match message {
                        Message::Event(Event::Text(part)) => text.push_str(&part),
                        Message::Event(_) => {}
                        Message::Done(result) => return drop(events.unbounded_send(QuickEvent::Done(result.map(|_| text)))),
                    }
                }
            });
            return Ok(QuickRun { cancel: Arc::default(), events: rx });
        }
        start_quick(request, tree)
    }
}

/// It may read the folders of the request: the user let it. Anything else is refused, as nobody is there to ask.
fn start_quick(mut request: Request, tree: Option<(PathBuf, String)>) -> Result<QuickRun, String> {
        let (tx, events) = mpsc::unbounded();
        let run = QuickRun { cancel: Arc::default(), events };
        let cancel = run.cancel.clone();
        std::thread::Builder::new()
            .name("agent-quick".into())
            .spawn(move || {
                let mut text = String::new();
                if let Some((root, key)) = tree {
                    match Tree::recover(&root, &key) {
                        Ok(tree) => request.tools.folders = vec![agent_runtime::Folder { name: "worktree".into(), path: tree.path }],
                        Err(error) => return drop(tx.unbounded_send(QuickEvent::Done(Err(error)))),
                    }
                }
                let result = agent_runtime::run(request, cancel, |event| match event {
                    Event::Approval { read_only, reply, .. } => drop(reply.send(read_only)),
                    Event::Text(part) => {
                        if text.is_empty() {
                            let _ = tx.unbounded_send(QuickEvent::Writing);
                        }
                        text.push_str(&part);
                    }
                    Event::Restart => text.clear(),
                    _ => {}
                });
                let _ = tx.unbounded_send(QuickEvent::Done(result.map(|_| text)));
            })
            .map_err(|error| error.to_string())?;
        Ok(run)
}
