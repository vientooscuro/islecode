//! "Send to Agent" of the panels: what they show becomes an attachment of a chat with a drafted question. It never sends.
use super::*;
use crate::commands::Outcome;

/// How much of a draft an extension may fill in.
const MAX_DRAFT: usize = 4 * 1024;

pub(in crate::workbench) struct Handover {
    /// Names the attachment, such as `Failed Test: parses an empty file`.
    pub label: String,
    pub text: String,
    /// What the message field gets when it is empty.
    pub draft: String,
    /// The folders the text comes from. The chat works while they are trusted.
    pub roots: Vec<PathBuf>,
    pub image: Option<agent_runtime::ImageAttachment>,
}

/// How much of a text is looked through for secrets on the main thread. Far more than is kept of it.
const MAX_TEXT: usize = 256 * 1024;

/// The text as an agent may get it: without colors, hidden characters and secrets of a known form.
pub(super) fn clean(text: &str) -> String {
    let text = super::super::debug_console::strip_ansi(text);
    let text: String = text.replace("\r\n", "\n").chars().filter(|&c| !agent_runtime::hidden(c)).collect();
    crate::secret_text::mask(&text).into_owned()
}

impl Workbench {
    /// Attaches the text to the active chat, or to a new one while the active chat works, and shows it.
    pub(in crate::workbench) fn hand_to_agent(&mut self, item: Handover, window: &mut Window, cx: &mut Context<Self>) -> Result<(), String> {
        if !self.workspace_trust.is_trusted() {
            return Err("Trust the workspace to send this to an agent.".into());
        }
        self.open_agent_chat(window, cx);
        let session = self.agent_chat.active();
        let provider = session.provider;
        if (!session.available() || session.detail.is_some()) && !self.agent_chat.add(provider) {
            return Err("Agents cannot open another chat now.".into());
        }
        let session = self.agent_chat.active_mut();
        let text = super::attachments::tail(&clean(&item.text[item.text.ceil_char_boundary(item.text.len().saturating_sub(MAX_TEXT))..]), super::attachments::MAX_CONTEXT - 64);
        session.attach(clean(&item.label), text, item.roots);
        if let Some(notice) = session.notice.clone() {
            return Err(notice);
        }
        if let (Some(image), Some(last)) = (item.image, session.attachments.last_mut()) {
            last.image = Some(image);
        }
        if session.input.value.trim().is_empty() {
            self.agent_chat.edit_input(|input| input.set_value(item.draft));
        }
        self.focus_agent_chat(window, cx);
        cx.notify();
        Ok(())
    }

    /// `_isle.agents.attach` of the built-in extensions: `{label, text, draft}`.
    pub(super) fn attach_from_extension(&mut self, request: Option<&serde_json::Value>, window: &mut Window, cx: &mut Context<Self>) -> Outcome {
        let field = |name: &str| request.and_then(|request| request[name].as_str());
        let (Some(label), Some(text)) = (field("label"), field("text")) else {
            return Outcome::error("Invalid attachment.");
        };
        let draft = field("draft").unwrap_or_default();
        if label.len() > 256 || draft.len() > MAX_DRAFT || text.len() > 1024 * 1024 {
            return Outcome::error("The attachment is too large.");
        }
        let item = Handover { label: label.into(), text: text.into(), draft: clean(draft), roots: self.workspace_folders(), image: None };
        match self.hand_to_agent(item, window, cx) {
            Ok(()) => Outcome::done(),
            Err(error) => Outcome::error(error),
        }
    }
}

#[cfg(test)]
impl Workbench {
    /// The labels and texts attached to the active chat, and its draft, for the tests of the panels.
    pub(in crate::workbench) fn handed_over(&self) -> (Vec<(String, String)>, String) {
        let session = self.agent_chat.active();
        let items = session.attachments.iter().map(|item| (item.label.clone(), item.text.to_string())).collect();
        (items, session.input.value.clone())
    }
}
