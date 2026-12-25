//! The agent of a chat changes and the chat stays: its messages, draft, worktree and databases. The turns of the earlier
//! agent become those of a guest, and are its own again when it comes back.
use super::review::{DATA_CHANGED, database_names};
use super::*;
use gpui::Div;

/// Who a turn of `own` is by once the chat belongs to `next`.
pub(super) fn handed(guest: Option<Guest>, own: Provider, next: Provider) -> Option<Guest> {
    match guest {
        None => Some(Guest { provider: own, role: Role::Answer }),
        // The user went on with it for the agent of then. The next one gets it as any other of a local model: not at all.
        Some(Guest { provider: Provider::Local, role: Role::Continued }) => (next != Provider::Local).then_some(Guest { provider: Provider::Local, role: Role::Answer }),
        Some(Guest { provider, role: Role::Answer }) if provider == next => None,
        guest => guest,
    }
}

impl Session {
    fn become_agent(&mut self, next: Provider) {
        let own = std::mem::replace(&mut self.provider, next);
        for turn in &mut self.turns {
            turn.guest = handed(turn.guest, own, next);
        }
        // The next message brings the chat along: the new provider has none of it, the old one lacks what follows.
        (self.remote, self.origin) = (None, None);
        // What was to go out by itself was meant for the agent of then.
        (self.waits, self.relay) = (false, None);
        (self.prefer_extension, self.approved_extension) = (false, None);
        let chosen = (own, self.model.take(), self.effort.take());
        self.chosen.retain(|(provider, ..)| *provider != own);
        self.chosen.push(chosen);
    }

    /// The finished turns that stay from the chat's own agent, because a local model was asked them.
    fn withheld(&self, share_local: bool) -> usize {
        self.turns.iter().filter(|turn| turn.complete && !turn.goes_to(self.provider, self.provider, share_local)).count()
    }
}

impl Workbench {
    /// Gives the active chat to `next`. A chat whose history belongs to its provider's CLI goes on in a new one.
    pub(super) fn switch_agent(&mut self, next: Provider, window: &mut Window, cx: &mut Context<Self>) {
        self.load_agent_history();
        let session = self.agent_chat.active();
        let own = session.provider;
        if own == next {
            return;
        }
        if session.rounds.is_some() {
            let key = session.key.clone();
            return self.set_agent_notice(&key, "Stop the rounds of review before you choose another agent.".into(), cx);
        }
        if !self.agent_takes_request(cx) {
            return;
        }
        let session = self.agent_chat.active();
        let key = session.key.clone();
        // Without messages too a draft or an attachment can hold copied rows.
        if session.turns.is_empty() && session.shared.is_none() && session.databases().is_none() {
            return self.give_agent_chat(&key, next, window, cx);
        }
        if let Some(reason) = self.agent_guest_refused(next) {
            return self.set_agent_notice(&key, reason.into(), cx);
        }
        if session.shared.is_some() {
            return self.confirm_agent_successor(next, window, cx);
        }
        let Some(names) = session.databases() else { return self.give_agent_chat(&key, next, window, cx) };
        let (own, name) = (provider_name(own), provider_name(next));
        let detail = format!("With your next message {name} gets the messages of this chat. They can hold rows and names from {}, which {own} got for it. {name} asks before each query of its own, as {own} did.", database_names(&names));
        self.agent_question_box(&format!("Share Data Results With {name}?"), &detail, &["Continue", "Cancel"], window, cx, move |wb, _, window, cx| {
            let session = wb.agent_chat.active();
            if !session.available() || session.databases_beyond(Some(&names)).is_some() {
                return wb.set_agent_notice(&key, DATA_CHANGED.into(), cx);
            }
            wb.give_agent_chat(&key, next, window, cx);
        });
    }

    fn give_agent_chat(&mut self, key: &str, next: Provider, window: &mut Window, cx: &mut Context<Self>) {
        // The model the user had for this agent: here, else in its newest chat.
        let here = self.agent_chat.find(key).and_then(|session| session.chosen.iter().find(|(provider, ..)| *provider == next).cloned());
        let newest = self.agent_chat.chats.iter().find(|chat| chat.provider == next && chat.key != key);
        let extension = newest.map(|chat| (chat.prefer_extension, chat.approved_extension.clone()));
        let chosen = here.map(|(_, model, effort)| (model, effort)).or_else(|| newest.map(|chat| (chat.model.clone(), chat.effort.clone())));
        let Some(session) = self.agent_chat.find_mut(key) else { return };
        session.become_agent(next);
        (session.model, session.effort) = chosen.unwrap_or_default();
        (session.prefer_extension, session.approved_extension) = extension.unwrap_or_default();
        session.notice = None;
        self.store_agent_turns(key);
        self.store_agent_sessions();
        self.refresh_agent_host(cx);
        self.load_agent_models(next, window, cx);
        cx.notify();
    }

    /// Says over the message field that the chat's agent does not have all of the chat.
    pub(super) fn agent_withheld_row(&self, cx: &mut Context<Self>) -> Option<Div> {
        let session = self.agent_chat.active();
        let count = session.withheld(self.agent_local_shared());
        if count == 0 {
            return None;
        }
        let muted = self.foreground_or("descriptionForeground");
        let (messages, stay) = if count == 1 { ("1 message".to_owned(), "stays") } else { (format!("{count} messages"), "stay") };
        let label = format!("{messages} of the local model {stay} on this computer. {} does not see them.", provider_name(session.provider));
        Some(
            div()
                .debug_selector(|| "agents-withheld".into())
                .flex()
                .flex_none()
                .min_w_0()
                .items_center()
                .gap(px(6.))
                .text_size(px(12.))
                .line_height(px(16.))
                .text_color(muted)
                .child(self.icon("lock", 16., 13., muted))
                .child(div().flex_1().min_w_0().child(label))
                .child(self.chip_button("agents-share-local", "Share...", true, cx, |wb, window, cx| wb.share_local_answers(window, cx))),
        )
    }

    pub(super) fn share_local_answers(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let detail = "In this project, what you ask a local model and its answers go to the other agents of a chat as any other message does, with your next message. Those of before go along too.";
        self.agent_question_box("Share @local Answers With All Agents?", detail, &["Share", "Cancel"], window, cx, |wb, _, _, _| {
            for chat in wb.agent_chat.chats.iter_mut().filter(|chat| chat.shared.is_none() && chat.withheld(false) > 0) {
                // The provider's own chat lacks them, so the next message brings the whole chat along.
                chat.remote = None;
            }
            wb.set_agent_local_shared(true);
        });
    }
}

#[cfg(test)]
mod tests {
    use super::super::super::islands::tests::{Folder, shown};
    use super::super::review::tests::{answer, chat, dialog, done, last, notice, press, says, source};
    use super::*;
    use gpui::{Entity, TestAppContext, VisualTestContext};

    fn switch(wb: &Entity<Workbench>, next: Provider, cx: &mut VisualTestContext) {
        wb.update_in(cx, |wb, window, cx| wb.switch_agent(next, window, cx));
        cx.run_until_parked();
    }

    const CLAUDE: Option<Guest> = Some(Guest { provider: Provider::Claude, role: Role::Answer });
    const CODEX: Option<Guest> = Some(Guest { provider: Provider::Codex, role: Role::Answer });

    #[gpui::test]
    fn a_chat_changes_its_agent_and_keeps_everything_else(cx: &mut TestAppContext) {
        let folder = Folder::new("agent-switch");
        let review = Some(Guest { provider: Provider::Claude, role: Role::Review });
        let turns = vec![done("Name a color", "Teal", None), done("Is it?", "It is", CLAUDE), done("Review it", "Fine", review)];
        let (wb, cx) = chat(&folder, Provider::Codex, turns, cx);
        let key = wb.update(cx, |wb, _| {
            let session = wb.agent_chat.active_mut();
            session.input.set_value("My draft".into());
            session.attach("Problems".into(), "one error".into(), Vec::new());
            session.root = Some(folder.0.join("OzmaBot"));
            (session.model, session.remote) = (Some("wide".into()), Some("kept".into()));
            session.key.clone()
        });
        let guests = |cx: &mut VisualTestContext| wb.read_with(cx, |wb, _| wb.agent_chat.active().turns.iter().map(|turn| turn.guest).collect::<Vec<_>>());
        switch(&wb, Provider::Claude, cx);
        assert_eq!(guests(cx), [CODEX, None, review]);
        wb.read_with(cx, |wb, _| {
            let session = wb.agent_chat.active();
            assert_eq!((session.key.as_str(), session.provider, session.model.as_deref()), (key.as_str(), Provider::Claude, None));
            assert!(session.root.is_some() && session.remote.is_none() && session.attachments.len() == 1 && session.input.value == "My draft");
        });
        cx.simulate_keystrokes("enter");
        cx.run_until_parked();
        last(&wb, cx, |request| {
            assert!(request.provider == Provider::Claude && request.resume.is_none());
            assert!(request.prompt.contains("Assistant (Codex): Teal") && request.prompt.contains("\nAssistant: It is") && request.prompt.contains("My draft"), "{}", request.prompt);
        });
        switch(&wb, Provider::Codex, cx);
        assert!(notice(&wb, cx).starts_with("Wait until"), "a chat that works keeps its agent");
        answer(&wb, says("Done"), Ok(()), cx);
        switch(&wb, Provider::Codex, cx);
        assert_eq!(guests(cx), [None, CLAUDE, review, CLAUDE]);
        assert_eq!(wb.read_with(cx, |wb, _| wb.agent_chat.active().model.clone()).as_deref(), Some("wide"), "its model comes back");
    }

    #[gpui::test]
    fn what_a_local_model_was_asked_stays_when_another_agent_takes_the_chat(cx: &mut TestAppContext) {
        let folder = Folder::new("agent-switch-local");
        let (wb, cx) = chat(&folder, Provider::Local, vec![done("My salary", "A lot", None)], cx);
        switch(&wb, Provider::Claude, cx);
        assert!(shown(cx, "agents-withheld").is_some() && dialog(&wb, cx).is_none());
        let prompt = |cx: &mut VisualTestContext| wb.read_with(cx, |wb, _| wb.agent_chat.active().prompt("Next", wb.agent_local_shared()));
        assert_eq!(prompt(cx), "Next");
        wb.update(cx, |wb, cx| {
            wb.set_agent_local_shared(true);
            cx.notify();
        });
        cx.run_until_parked();
        assert!(prompt(cx).contains("A lot") && shown(cx, "agents-withheld").is_none());
        wb.update(cx, |wb, _| {
            wb.set_agent_local_shared(false);
            wb.agent_chat.found = Some(agent_runtime::Found { installed: vec![Provider::Claude], servers: agent_runtime::usual_servers() });
        });
        switch(&wb, Provider::Local, cx);
        assert!(prompt(cx).contains("Assistant: A lot"));
        // A guest in a chat of a local model gets the message meant for it and nothing of before.
        wb.update_in(cx, |wb, window, cx| {
            wb.agent_chat.edit_input(|input| input.set_value("@claude Is it warm?".into()));
            wb.submit_agent_draft(window, cx);
        });
        cx.run_until_parked();
        last(&wb, cx, |request| assert!(request.provider == Provider::Claude && request.prompt == "Is it warm?", "{}", request.prompt));
    }

    #[test]
    fn a_turn_that_quotes_a_local_answer_goes_to_no_third_agent() {
        let mut session = Session::new(Provider::Codex);
        session.turns = vec![Turn { quotes_local: true, ..done("Fix: one bug", "Fixed", None) }];
        assert!(session.prompt("Next", false).contains("one bug"));
        session.become_agent(Provider::Claude);
        assert_eq!((session.prompt("Next", false).as_str(), session.withheld(false)), ("Next", 1));
        assert!(session.replay("Next", Provider::Codex, false).contains("one bug"), "Codex has it already");
        session.become_agent(Provider::Codex);
        assert!(session.prompt("Next", false).contains("one bug"));
        // Nor does an answer the user went on with for the agent of then.
        session.turns = vec![done("Name a color", "Teal", Some(Guest { provider: Provider::Local, role: Role::Continued }))];
        assert!(session.prompt("Next", false).contains("Teal"));
        session.become_agent(Provider::Claude);
        assert_eq!(session.prompt("Next", false), "Next");
    }

    #[gpui::test]
    fn a_chat_with_data_and_a_shared_chat_ask_or_go_on_elsewhere(cx: &mut TestAppContext) {
        let folder = Folder::new("agent-switch-data");
        let (wb, cx) = chat(&folder, Provider::Codex, vec![done("How many?", "Forty", None)], cx);
        wb.update(cx, |wb, _| wb.agent_chat.active_mut().sources = vec![source("Shop")]);
        let own = |cx: &mut VisualTestContext| wb.read_with(cx, |wb, _| (wb.agent_chat.active().provider, wb.agent_chat.active().sources.len(), wb.agent_chat.chats.len()));
        let (codex, chats) = (own(cx).0, own(cx).2);
        // Rows can be in a draft or an attachment of a chat without messages.
        let turns = wb.update(cx, |wb, _| std::mem::take(&mut wb.agent_chat.active_mut().turns));
        switch(&wb, Provider::Claude, cx);
        assert!(dialog(&wb, cx).expect("a question").contains("Shop"));
        press(&wb, 1, cx);
        wb.update(cx, |wb, _| wb.agent_chat.active_mut().turns = turns);
        for (button, provider) in [(1, codex), (0, Provider::Claude)] {
            switch(&wb, Provider::Claude, cx);
            assert!(dialog(&wb, cx).expect("a question").contains("Shop"));
            press(&wb, button, cx);
            assert_eq!(own(cx), (provider, 1, chats));
        }
        wb.update(cx, |wb, _| {
            let session = wb.agent_chat.active_mut();
            (session.sources, session.held) = (Vec::new(), Vec::new());
            session.share(folder.0.join("OzmaBot"));
        });
        switch(&wb, Provider::Codex, cx);
        assert_eq!((own(cx).0, own(cx).2), (Provider::Codex, chats + 1), "its history belongs to the provider");
    }
}
