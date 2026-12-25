//! One message to several agents, one after another: each sees what the ones before it said, so they add to each other
//! instead of answering past each other. "Ask Several Agents..." compares answers that know nothing of one another.
use super::agent_runtime::ImageAttachment;
use super::message::Sending;
use super::review::{DATA_CHANGED, Database, STAYS_LOCAL, database_names, listed, row};
use super::*;
use gpui::Div;
use std::collections::VecDeque;

/// What a later agent reads after the message.
const AFTER: &str = "\n\n(Another agent has answered this message above. Give your own view: add what is missing, correct what is wrong and leave out what you agree with.)";

/// The agents that still answer a message.
pub(super) struct Relay {
    next: VecDeque<Provider>,
    question: String,
    sending: Sending,
    images: Vec<ImageAttachment>,
    /// The databases the user agreed to share with all of them.
    agreed: Option<Vec<Database>>,
}

impl Workbench {
    /// Sends the draft to the agents it starts with.
    pub(super) fn start_agent_relay(&mut self, agents: Vec<Provider>, cx: &mut Context<Self>) {
        if agents.contains(&self.agent_chat.active().provider) {
            // The chat's own agent asks the databases, which have to be there.
            return self.with_agent_sources(cx, move |wb, cx| wb.begin_agent_relay(agents, cx));
        }
        self.begin_agent_relay(agents, cx);
    }

    fn begin_agent_relay(&mut self, agents: Vec<Provider>, cx: &mut Context<Self>) {
        let mut next = VecDeque::from(agents);
        let Some(first) = next.pop_front() else { return };
        let session = self.agent_chat.active();
        let key = session.key.clone();
        let Ok((question, sending)) = session.compose() else { return };
        let images = session.attachments.iter().filter_map(|item| item.image.as_ref().map(|image| image.full.clone())).collect();
        let relay = Relay { next, question, sending, images, agreed: session.databases() };
        let guest = (first != session.provider).then_some(Guest { provider: first, role: Role::Answer });
        if self.start_agent_call(Call { guest, share_chat: true, ..Default::default() }, cx)
            && !relay.next.is_empty()
            && let Some(session) = self.agent_chat.find_mut(&key)
        {
            session.relay = Some(relay);
        }
    }

    /// The next agent of the row, once the one before it has answered. A failure keeps the row until its message is tried
    /// again, a stop ends it.
    pub(super) fn advance_agent_relay(&mut self, key: &str, cx: &mut Context<Self>) {
        let Some(session) = self.agent_chat.find_mut(key) else { return };
        let Some(last) = session.turns.last() else { return };
        if !last.complete {
            if last.trouble.as_deref() == Some(trouble::STOPPED) {
                session.relay = None;
            }
            return;
        }
        let Some(relay) = &mut session.relay else { return };
        let Some(agent) = relay.next.pop_front() else { return };
        let (question, sending, images, agreed) = (relay.question.clone(), relay.sending.clone(), relay.images.clone(), relay.agreed.clone());
        if relay.next.is_empty() {
            session.relay = None;
        }
        if session.databases_beyond(agreed.as_deref()).is_some() {
            session.relay = None;
            return self.set_agent_notice(key, DATA_CHANGED.into(), cx);
        }
        let started = self.ask_after_agent(key, agent, Prepared { question, sending, images }, None, cx);
        if !started && let Some(session) = self.agent_chat.find_mut(key) {
            session.relay = None;
        }
    }

    /// A message of the chat to an agent that gets the chat with the answers so far.
    fn ask_after_agent(&mut self, key: &str, agent: Provider, message: Prepared, replaces: Option<u64>, cx: &mut Context<Self>) -> bool {
        let Some(session) = self.agent_chat.find(key) else { return false };
        let guest = (agent != session.provider).then_some(Guest { provider: agent, role: Role::Answer });
        let Prepared { mut question, mut sending, images } = message;
        // The words of the user stay apart from what is added to them.
        sending.own.get_or_insert_with(|| question.clone().into());
        if replaces.is_none() {
            question.push_str(AFTER);
        }
        let call = Call { guest, share_chat: true, prepared: Some(Prepared { question, sending, images }), replaces, follows: replaces.is_none(), ..Default::default() };
        self.start_agent_call_in(key, call, cx)
    }

    /// "Ask Another Agent...": the message of a turn goes to the agent the user picks, also after a failure.
    pub(super) fn ask_other_agent(&mut self, id: u64, window: &mut Window, cx: &mut Context<Self>) {
        if !self.agent_takes_request(cx) {
            return;
        }
        let session = self.agent_chat.active();
        let Some(turn) = session.turn(id) else { return };
        let author = turn.provider(session.provider);
        let rows: Vec<_> = self.agent_guests().filter(|agent| *agent != author && self.agent_ready(*agent)).map(|agent| row(provider_name(agent).into(), "Gets the message and the chat so far", super::answer::provider_icon(agent), agent)).collect();
        if rows.is_empty() {
            let key = session.key.clone();
            return self.set_agent_notice(&key, "No other agent is set up. The agent menu in the message field shows how.".into(), cx);
        }
        self.agent_choice("Ask Another Agent".into(), rows, window, cx, move |wb, agent, window, cx| wb.confirm_other_agent(id, agent, window, cx));
    }

    fn confirm_other_agent(&mut self, id: u64, agent: Provider, window: &mut Window, cx: &mut Context<Self>) {
        let session = self.agent_chat.active();
        let key = session.key.clone();
        let Some(names) = session.databases() else { return self.send_to_other_agent(&key, id, agent, cx) };
        let (own, name) = (provider_name(session.provider), provider_name(agent));
        let detail = format!("{name} gets the message and the chat so far. The chat can hold rows and names from {}, which {own} got for it. {name} gets no access to the data source itself.", database_names(&names));
        self.agent_question_box(&format!("Share Data Results With {name}?"), &detail, &["Share and Send", "Cancel"], window, cx, move |wb, _, _, cx| {
            if wb.agent_chat.active().databases_beyond(Some(&names)).is_some() {
                return wb.set_agent_notice(&key, DATA_CHANGED.into(), cx);
            }
            wb.send_to_other_agent(&key, id, agent, cx);
        });
    }

    pub(super) fn send_to_other_agent(&mut self, key: &str, id: u64, agent: Provider, cx: &mut Context<Self>) {
        let share_local = self.agent_local_shared();
        let Some(session) = self.agent_chat.find(key) else { return };
        let Some(turn) = session.turn(id) else { return };
        if !turn.goes_to(agent, session.provider, share_local) {
            return self.set_agent_notice(key, STAYS_LOCAL.into(), cx);
        }
        let failed = !turn.complete && session.turns.last().is_some_and(|last| last.trail.id == id);
        let images = if failed { session.asked.as_ref().map(|asked| asked.images.clone()).unwrap_or_default() } else { turn.sending.sent.iter().filter_map(|item| item.image.clone()).collect() };
        // What an earlier relay added is not the user's.
        let question = turn.question.strip_suffix(AFTER).unwrap_or(&turn.question).to_owned();
        let message = Prepared { question, sending: turn.sending.clone(), images };
        if !failed && let Some(session) = self.agent_chat.find_mut(key) {
            // Those that waited behind a failure were for another message.
            session.relay = None;
        }
        self.ask_after_agent(key, agent, message, failed.then_some(id), cx);
    }

    /// Who answers after the one that works now.
    pub(super) fn agent_relay_row(&self, cx: &mut Context<Self>) -> Option<Div> {
        let relay = self.agent_chat.active().relay.as_ref()?;
        let muted = self.foreground_or("descriptionForeground");
        let names = listed(&relay.next.iter().map(|agent| provider_name(*agent)).collect::<Vec<_>>());
        Some(
            div()
                .debug_selector(|| "agents-relay".into())
                .flex()
                .flex_none()
                .min_w_0()
                .items_center()
                .gap(px(4.))
                .text_size(px(12.))
                .text_color(muted)
                .children(relay.next.iter().map(|agent| self.icon(super::answer::provider_icon(*agent), 18., 13., self.agent_tint(*agent))))
                .child(div().flex_1().min_w_0().truncate().child(format!("{names} Will Answer Next")))
                .child(self.agent_icon("agents-relay-stop", "close", "Do Not Ask the Others", cx, |wb, _, _| wb.agent_chat.active_mut().relay = None)),
        )
    }
}
