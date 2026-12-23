//! `@claude` at the start of a message: that agent answers it as a guest, with the chat so far.
use super::super::{HoverContent, HoverOptions};
use super::answer::provider_icon;
use super::review::database_names;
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

fn name(provider: Provider) -> &'static str {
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
    let provider = [Provider::Codex, Provider::Claude, Provider::Cursor, Provider::Local].into_iter().find(|provider| name(*provider).eq_ignore_ascii_case(&rest[..end]))?;
    let words = rest[end..].trim_start_matches([',', ':']).trim_start();
    Some((provider, text.len() - words.len()))
}

/// What a message says to the agent it names.
pub(super) fn words(text: &str) -> &str {
    mentioned(text).map_or(text, |(_, at)| &text[at..])
}

impl Turn {
    /// The message as the user typed it to a guest.
    pub(super) fn addressed(&self) -> String {
        match self.guest {
            Some(Guest { provider, role: Role::Answer | Role::Continued }) => format!("@{} {}", name(provider), self.question),
            _ => self.question.to_string(),
        }
    }
}

impl Session {
    /// The guest the draft names. The chat's own agent is none.
    pub(super) fn mentions(&self) -> Option<Provider> {
        mentioned(&self.input.value).map(|(provider, _)| provider).filter(|provider| *provider != self.provider)
    }
}

impl Workbench {
    /// Why an agent cannot be a guest in a chat of `own`.
    pub(super) fn agent_guest_refused(&self, own: Provider, guest: Provider) -> Option<&'static str> {
        if own == Provider::Local && guest != Provider::Local {
            Some("A chat with a local model never goes on to another provider.")
        } else if !self.workspace_trust.is_trusted() {
            Some("Trust the workspace before another agent gets this chat.")
        } else if self.provider_enabled(guest) {
            None
        } else {
            Some(if guest == Provider::Cursor { "Cursor is off. Turn it on in Settings under Agents." } else { "There is no server. Add one in Settings under Agents: Local Servers." })
        }
    }

    /// Sends the draft: to the agent it names, else to the chat's own.
    pub(in crate::workbench) fn submit_agent_draft(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let chat = &self.agent_chat;
        let session = chat.active();
        let Some(provider) = session.mentions() else { return self.send_agent_message(cx) };
        if !session.available() || session.detail.is_some() || chat.input_view.marked.is_some() {
            return;
        }
        let key = session.key.clone();
        let question = match session.question() {
            Ok(question) => question,
            Err(error) => return self.set_agent_notice(&key, error, cx),
        };
        if let Some(reason) = self.agent_guest_refused(session.provider, provider) {
            return self.set_agent_notice(&key, reason.into(), cx);
        }
        let Some(names) = session.databases() else { return self.start_agent_guest(provider, cx) };
        let (own, guest) = (provider_name(session.provider), provider_name(provider));
        let detail = format!("{guest} gets this message and the chat so far. The chat can hold rows and names from {}, which {own} got for it. {guest} gets no access to the data source itself.", database_names(&names));
        self.agent_question_box(&format!("Share Data Results With {guest}?"), &detail, &["Share and Send", "Cancel"], window, cx, move |wb, _, _, cx| {
            let session = wb.agent_chat.active();
            if session.mentions() == Some(provider) && session.question().as_ref() == Ok(&question) && session.databases_beyond(Some(&names)).is_none() {
                wb.start_agent_guest(provider, cx);
            } else {
                wb.set_agent_notice(&key, "The draft or the data sources changed. Send it again.".into(), cx);
            }
        });
    }

    fn start_agent_guest(&mut self, provider: Provider, cx: &mut Context<Self>) {
        let guest = Some(Guest { provider, role: Role::Answer });
        self.start_agent_call(Call { guest, share_chat: true, ..Default::default() }, cx);
    }

    /// The agents that complete what is typed, while the field has nothing but the start of a name.
    fn agent_completions(&self) -> Vec<Provider> {
        let chat = &self.agent_chat;
        let session = chat.active();
        let Some(typed) = session.input.value.strip_prefix('@') else { return Vec::new() };
        if chat.completion.closed.as_ref() == Some(&session.input.value) || chat.input_view.marked.is_some() || !session.input.caret_at_end() {
            return Vec::new();
        }
        let begins = |guest: &Provider| name(*guest).get(..typed.len()).is_some_and(|start| start.eq_ignore_ascii_case(typed));
        self.agent_guests().filter(|guest| *guest != session.provider && begins(guest)).collect()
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
        let all = 0..self.agent_chat.input().len();
        let text = format!("@{} ", name(provider));
        self.edit_input_box(InputId::AgentChat, window, cx, |input| input.insert(Some(all), &text));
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
                .child(div().min_w_0().truncate().text_color(if selected { ink } else { muted }).child(provider_name(provider)))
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
        let provider = session.mentions()?;
        let refused = self.agent_guest_refused(session.provider, provider);
        let tint = if refused.is_some() { self.color("editorWarning.foreground") } else { self.agent_tint(provider) };
        let label: SharedString = refused.map_or_else(|| format!("{} Answers This Message", provider_name(provider)).into(), Into::into);
        let help = match refused {
            Some(reason) => reason.to_owned(),
            None if provider == Provider::Local => format!("The local model gets this message and the chat so far. {} stays the agent of this chat and does not get this message or its answer.", provider_name(session.provider)),
            None => format!("{} gets this message and the chat so far. {} stays the agent of this chat.", provider_name(provider), provider_name(session.provider)),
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
