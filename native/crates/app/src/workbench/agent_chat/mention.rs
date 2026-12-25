//! `@claude` at the start of a message: that agent answers it as a guest, with the chat so far. Several names answer one
//! after another. A name elsewhere lets the chat's agent ask that one for help.
use super::super::{HoverContent, HoverOptions};
use super::answer::provider_icon;
use super::review::{database_names, listed};
use super::*;
use gpui::{Div, FontWeight, Keystroke, Modifiers, MouseButton, Rgba, Stateful};

#[cfg(test)]
mod tests;

/// The list over the message field that completes a name.
#[derive(Default)]
pub(super) struct Completion {
    pub(super) row: usize,
    /// The text for which Escape closed it.
    closed: Option<String>,
}

pub(super) fn name(provider: Provider) -> &'static str {
    match provider {
        Provider::Codex => "codex",
        Provider::Claude => "claude",
        Provider::Cursor => "cursor",
        Provider::Local => "local",
    }
}

/// The agent a message starts with, and where its words begin. Any other name is a part of the message.
fn mentioned(text: &str) -> Option<(Provider, usize)> {
    let rest = text.trim_start().strip_prefix('@')?;
    let end = rest.find(|c: char| c.is_whitespace() || matches!(c, ',' | ':')).unwrap_or(rest.len());
    let provider = super::AGENTS.into_iter().find(|provider| name(*provider).eq_ignore_ascii_case(&rest[..end]))?;
    let words = rest[end..].trim_start_matches([',', ':']).trim_start();
    Some((provider, text.len() - words.len()))
}

/// The agents a message starts with, each once, and where its words begin.
fn addressed(text: &str) -> (Vec<Provider>, usize) {
    let (mut agents, mut at) = (Vec::new(), 0);
    while let Some((provider, words)) = mentioned(&text[at..]) {
        if !agents.contains(&provider) {
            agents.push(provider);
        }
        at += words;
    }
    (agents, at)
}

/// What a message says to the agents it names.
pub(super) fn words(text: &str) -> &str {
    &text[addressed(text).1..]
}

/// The agents a message names anywhere, as whole words: `@claude/sdk` is a package and `me@codex.dev` an address.
pub(super) fn named(text: &str) -> Vec<Provider> {
    let mut agents = Vec::new();
    for (at, _) in text.match_indices('@') {
        if text[..at].chars().next_back().is_some_and(|before| !before.is_whitespace() && !"([{\"',:;".contains(before)) {
            continue;
        }
        let rest = &text[at + 1..];
        let end = rest.find(|c: char| !c.is_alphanumeric()).unwrap_or(rest.len());
        let mut after = rest[end..].chars();
        if match after.next() {
            Some('/' | '-' | '_' | '@') => true,
            Some('.') => after.next().is_some_and(char::is_alphanumeric),
            _ => false,
        } {
            continue;
        }
        if let Some(provider) = super::AGENTS.into_iter().find(|provider| name(*provider).eq_ignore_ascii_case(&rest[..end]))
            && !agents.contains(&provider)
        {
            agents.push(provider);
        }
    }
    agents
}

impl Turn {
    /// The message as the user typed it to a guest.
    pub(super) fn addressed(&self) -> String {
        match self.guest {
            Some(Guest { provider, role: Role::Answer | Role::Continued }) => format!("@{} {}", name(provider), self.own()),
            _ => self.question.to_string(),
        }
    }
}

impl Session {
    /// The agents the draft goes to. None for an ordinary message to the chat's own one.
    pub(super) fn addressees(&self) -> Vec<Provider> {
        let (agents, _) = addressed(&self.input.value);
        if agents == [self.provider] { Vec::new() } else { agents }
    }

    /// The agents the draft lets the chat's own one ask for help.
    fn helpers(&self) -> Vec<Provider> {
        let mut agents = named(words(&self.input.value));
        agents.retain(|agent| *agent != self.provider);
        agents
    }

    /// The start of a name at the caret: where it begins, what is typed of it, and whether only names stand before it.
    fn mention_at_caret(&self) -> Option<(usize, &str, bool)> {
        let caret = self.input.selected_range();
        if !caret.is_empty() {
            return None;
        }
        let end = self.input.value.char_indices().nth(caret.start).map_or(self.input.value.len(), |(at, _)| at);
        let before = &self.input.value[..end];
        let start = before.rfind('@')?;
        let typed = &before[start + 1..];
        if typed.contains(|c: char| !c.is_ascii_alphabetic()) || before[..start].chars().next_back().is_some_and(|c| !c.is_whitespace() && c != '(') {
            return None;
        }
        Some((before[..start].chars().count(), typed, words(&before[..start]).trim().is_empty()))
    }
}

impl Workbench {
    /// Why an agent cannot take part in a chat.
    pub(super) fn agent_guest_refused(&self, guest: Provider) -> Option<&'static str> {
        if !self.workspace_trust.is_trusted() {
            Some("Trust the workspace before another agent gets this chat.")
        } else if self.provider_enabled(guest) {
            None
        } else {
            Some(if guest == Provider::Cursor { "Cursor is not ready. Choose it in the agent menu to set it up." } else { "No local server runs. Choose Local in the agent menu to set one up." })
        }
    }

    /// Sends the draft: to the agents it names, else to the chat's own. While an agent works it waits for the answer.
    pub(in crate::workbench) fn submit_agent_draft(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let chat = &self.agent_chat;
        let session = chat.active();
        if session.job.is_some() && session.detail.is_none() && chat.input_view.marked.is_none() {
            return self.toggle_waiting_draft(cx);
        }
        let agents = session.addressees();
        if agents.is_empty() {
            return self.send_agent_message(cx);
        }
        if !session.available() || session.detail.is_some() || chat.input_view.marked.is_some() {
            return;
        }
        let key = session.key.clone();
        let own = session.provider;
        let question = match session.question() {
            Ok(question) => question,
            Err(error) => return self.set_agent_notice(&key, error, cx),
        };
        if let Some(reason) = agents.iter().filter(|agent| **agent != own).find_map(|agent| self.agent_guest_refused(*agent)) {
            return self.set_agent_notice(&key, reason.into(), cx);
        }
        let Some(names) = session.databases() else { return self.start_agent_relay(agents, cx) };
        let guests = listed(&agents.iter().filter(|agent| **agent != own).map(|agent| provider_name(*agent)).collect::<Vec<_>>());
        let detail = format!("{guests} get this message and the chat so far. The chat can hold rows and names from {}, which {} got for it. The data source itself stays with {1}.", database_names(&names), provider_name(own));
        self.agent_question_box(&format!("Share Data Results With {guests}?"), &detail, &["Share and Send", "Cancel"], window, cx, move |wb, _, _, cx| {
            let session = wb.agent_chat.active();
            if session.addressees() == agents && session.question().as_ref() == Ok(&question) && session.databases_beyond(Some(&names)).is_none() {
                wb.start_agent_relay(agents, cx);
            } else {
                wb.set_agent_notice(&key, "The draft or the data sources changed. Send it again.".into(), cx);
            }
        });
    }

    /// Marks the draft to go out after the answer, or takes that back.
    pub(super) fn toggle_waiting_draft(&mut self, cx: &mut Context<Self>) {
        let session = self.agent_chat.active_mut();
        session.waits = !session.waits && !words(&session.input.value).trim().is_empty();
        cx.notify();
    }

    /// The draft that waited for the answer goes out. After a failure or a stop it stays for the user.
    pub(super) fn send_waiting_draft(&mut self, key: &str, cx: &mut Context<Self>) {
        let shown = self.agent_chat.active().key == key;
        let composing = shown && self.agent_chat.input_view.marked.is_some();
        let Some(session) = self.agent_chat.find_mut(key).filter(|session| session.waits && session.job.is_none()) else { return };
        if !session.turns.last().is_some_and(|turn| turn.complete) {
            session.waits = false;
            return;
        }
        // Others still answer the message before it.
        if session.relay.is_some() || session.rounds.is_some() {
            return;
        }
        session.waits = false;
        let agents = session.addressees();
        // What asks a question first, or connects a database, needs the user in this chat.
        let asks = !agents.is_empty() && session.databases().is_some() || !session.sources.is_empty() && !shown;
        // An open page covers the field, and a composition is no text yet.
        let covered = composing || session.detail.is_some();
        let refused = agents.iter().any(|agent| self.agent_guest_refused(*agent).is_some());
        if asks || refused || covered || !shown && !agents.is_empty() {
            return self.set_agent_notice(key, "The answer is there. Press Enter to send your next message.".into(), cx);
        }
        match (agents.is_empty(), shown) {
            (true, true) => self.send_agent_message(cx),
            (true, false) => drop(self.start_agent_call_in(key, Call::default(), cx)),
            (false, _) => self.start_agent_relay(agents, cx),
        }
    }

    /// The agents that complete the name at the caret.
    fn agent_completions(&self) -> Vec<Provider> {
        let chat = &self.agent_chat;
        let session = chat.active();
        let Some((_, typed, first)) = session.mention_at_caret() else { return Vec::new() };
        if chat.completion.closed.as_ref() == Some(&session.input.value) || chat.input_view.marked.is_some() {
            return Vec::new();
        }
        let begins = |guest: &Provider| name(*guest).get(..typed.len()).is_some_and(|start| start.eq_ignore_ascii_case(typed));
        let there = if first { addressed(&session.input.value).0 } else { named(&session.input.value) };
        // Beside another name the chat's own agent can be one of those that answer.
        let own = first && !there.is_empty();
        self.agent_guests().filter(|guest| (*guest != session.provider || own) && begins(guest) && (!there.contains(guest) || name(*guest).eq_ignore_ascii_case(typed))).collect()
    }

    /// Types `@` where the caret is, which opens the list.
    pub(super) fn call_another_agent(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.focus_agent_chat(window, cx);
        let input = self.agent_chat.input();
        let caret = input.selection.1;
        let apart = caret.checked_sub(1).and_then(|at| input.value.chars().nth(at)).is_none_or(char::is_whitespace);
        self.edit_input_box(InputId::AgentChat, window, cx, |input| input.insert(None, if apart { "@" } else { " @" }));
    }

    /// The keys of the list. False leaves the key to the field.
    pub(in crate::workbench) fn agent_mention_key(&mut self, keystroke: &Keystroke, window: &mut Window, cx: &mut Context<Self>) -> bool {
        if keystroke.modifiers != Modifiers::default() || !matches!(keystroke.key.as_str(), "up" | "down" | "enter" | "tab" | "escape") {
            return false;
        }
        let found = self.agent_completions();
        if found.is_empty() {
            return false;
        }
        let row = self.agent_chat.completion.row.min(found.len() - 1);
        match keystroke.key.as_str() {
            "up" => self.agent_chat.completion.row = (row + found.len() - 1) % found.len(),
            "down" => self.agent_chat.completion.row = (row + 1) % found.len(),
            "escape" => self.agent_chat.completion.closed = Some(self.agent_chat.input().value.clone()),
            _ => self.complete_agent_mention(found[row], window, cx),
        }
        cx.notify();
        true
    }

    fn complete_agent_mention(&mut self, provider: Provider, window: &mut Window, cx: &mut Context<Self>) {
        let session = self.agent_chat.active();
        let Some((start, typed, _)) = session.mention_at_caret() else { return };
        let end = start + 1 + typed.len();
        let space = if session.input.value.chars().nth(end).is_some_and(char::is_whitespace) { "" } else { " " };
        let text = format!("@{}{space}", name(provider));
        self.edit_input_box(InputId::AgentChat, window, cx, |input| input.insert(Some(start..end), &text));
    }

    /// The list of names over the message field.
    pub(super) fn agent_mention_list(&self, cx: &mut Context<Self>) -> Option<Stateful<Div>> {
        let found = self.agent_completions();
        if found.is_empty() {
            return None;
        }
        let (foreground, muted) = (self.foreground_or("foreground"), self.foreground_or("descriptionForeground"));
        let (chosen, ink, hover) = (self.color("list.activeSelectionBackground"), self.foreground_or("list.activeSelectionForeground"), self.color("list.hoverBackground"));
        let at = self.agent_chat.completion.row.min(found.len() - 1);
        let answers = self.agent_chat.active().mention_at_caret().is_some_and(|(_, _, first)| first);
        let own = self.agent_chat.active().provider;
        let does = if answers { "Answers this message".to_owned() } else { format!("Helps {} with it", provider_name(own)) };
        let rows = found.into_iter().enumerate().map(|(row, provider)| {
            let selected = row == at;
            div()
                .id(("agents-mention", row))
                .debug_selector(move || format!("agents-mention-{row}"))
                .role(gpui::Role::ListBoxOption)
                .aria_label(provider_name(provider))
                .aria_selected(selected)
                .flex()
                .items_center()
                .gap(px(6.))
                .h(px(super::view::CONTROL + 2.))
                .px(px(8.))
                .rounded(px(self.ui_radius(5.)))
                .cursor_pointer()
                .text_color(if selected { ink } else { foreground })
                .map(|item| if selected { item.bg(chosen) } else { item.hover(move |item| item.bg(hover)) })
                .child(self.icon(provider_icon(provider), 16., 13., if selected { ink } else { self.agent_tint(provider) }))
                .child(div().flex_none().font_weight(FontWeight::MEDIUM).child(format!("@{}", name(provider))))
                .child(div().min_w_0().truncate().text_color(if selected { ink } else { muted }).child(does.clone()))
                // The field keeps the focus.
                .on_mouse_down(MouseButton::Left, |_, window, _| window.prevent_default())
                .on_click(cx.listener(move |wb, _, window, cx| wb.complete_agent_mention(provider, window, cx)))
        });
        Some(
            div()
                .id("agents-mentions")
                .debug_selector(|| "agents-mentions".into())
                .role(gpui::Role::ListBox)
                .aria_label("Agents")
                .flex_none()
                .flex()
                .flex_col()
                .max_w(px(260.))
                .p(px(4.))
                .rounded(px(self.ui_radius(8.)))
                .border_1()
                .border_color(self.agent_line())
                .bg(self.color("editorWidget.background"))
                .text_size(px(12.))
                .line_height(px(16.))
                .children(rows),
        )
    }

    /// Who answers the draft, where it is not the chat's own agent.
    pub(super) fn agent_mention_label(&self) -> Option<Div> {
        let session = self.agent_chat.active();
        let own = provider_name(session.provider);
        let agents = session.addressees();
        let helpers = session.helpers();
        let helps = agents.is_empty();
        let provider = *agents.first().or(helpers.first())?;
        let involved = if helps { &helpers } else { &agents };
        let refused = involved.iter().filter(|agent| **agent != session.provider).find_map(|agent| self.agent_guest_refused(*agent));
        let tint = if refused.is_some() { self.color("editorWarning.foreground") } else { self.agent_tint(provider) };
        let names = listed(&involved.iter().map(|agent| provider_name(*agent)).collect::<Vec<_>>());
        let label: SharedString = match refused {
            Some(reason) => reason.into(),
            None if helps => format!("{own} May Ask {names} for Help").into(),
            None if agents.len() > 1 => agents.iter().map(|agent| provider_name(*agent)).collect::<Vec<_>>().join(", Then ").into(),
            None => format!("{names} Answers This Message").into(),
        };
        let help = match refused {
            Some(reason) => reason.to_owned(),
            None if helps => format!("{own} answers. It can ask {names} without a question to you, and shows what it asked and got."),
            None if agents.len() > 1 => format!("Each gets this message and the chat so far, with the answers before its own. {own} stays the agent of this chat."),
            None if provider == Provider::Local && !self.agent_local_shared() => format!("The local model gets this message and the chat so far. {own} stays the agent of this chat and does not get this message or its answer."),
            None => format!("{names} gets this message and the chat so far. {own} stays the agent of this chat."),
        };
        Some(
            self.agent_chip()
                .debug_selector(|| "agents-answers".into())
                .relative()
                .gap(px(4.))
                .pr(px(8.))
                .bg(Rgba { a: 0.14, ..tint })
                .child(self.icon(if refused.is_some() { "warning" } else { provider_icon(provider) }, 16., 13., tint))
                .child(div().min_w_0().truncate().child(label))
                .child(self.hover_target("agents-answers", HoverContent::Text(help), HoverOptions::element()))
                .map(|chip| div().flex().flex_none().max_w_full().child(chip)),
        )
    }
}
