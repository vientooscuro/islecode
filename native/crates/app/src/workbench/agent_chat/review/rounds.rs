//! "Review Until Approved...": the chat's agent and a reviewer take turns. The user agrees once to the most requests it
//! can take. Every step is a turn of the chat, and the state ends with the first thing that is not as agreed.
use super::*;
use gpui::Div;

#[cfg(test)]
mod tests;

const NAME: &str = "Review Until Approved";
const LIMITS: [u8; 3] = [2, 3, 5];

pub(in crate::workbench::agent_chat) struct Rounds {
    pub(super) id: u64,
    reviewer: Reviewer,
    /// The most reviews. A fix follows each but the last.
    limit: u8,
    reviews: u8,
    autonomous: bool,
    /// One review ended without a verdict.
    unclear: bool,
    /// The databases whose rows the user agreed to share with the reviewer.
    agreed: Option<Vec<Database>>,
}

#[derive(Debug, PartialEq, Eq)]
enum Step {
    Review(u64),
    Fix(u64),
    End(String),
}

/// An answer first where there is a draft, then reviews with a fix between each two.
fn most_requests(limit: u8, drafted: bool) -> u8 {
    2 * limit - 1 + u8::from(drafted)
}

fn plural(count: u8, one: &str) -> String {
    format!("{count} {one}{}", if count == 1 { "" } else { "s" })
}

impl Session {
    /// Whether a fix did something: the files tell in a worktree task, the text elsewhere.
    fn fix_changed(&self, fix: &Turn) -> bool {
        if self.root.is_some() {
            return !matches!(fix.changes(), Changes::None);
        }
        let before = fix.about.and_then(|review| self.turn(self.turn(review)?.about?)).map(|answer| answer.text().trim());
        before != Some(fix.text().trim()) && !last_line(fix.text()).eq_ignore_ascii_case(UNCHANGED)
    }
}

impl Rounds {
    /// What follows the turn that just ended, as far as the user agreed to it.
    fn step(&mut self, session: &Session) -> Step {
        let step = self.next(session);
        match session.databases_beyond(self.agreed.as_deref()).filter(|_| !matches!(step, Step::End(_))) {
            Some(others) => Step::End(format!("{NAME} ended: this chat can hold rows from {} now, which you did not agree to share. Start it again to do so.", database_names(&others))),
            None => step,
        }
    }

    fn next(&mut self, session: &Session) -> Step {
        let Some(turn) = session.turns.last() else { return Step::End(format!("{NAME} ended.")) };
        let id = turn.trail.id;
        if !turn.complete {
            return Step::End(format!("{NAME} ended: {}", session.notice.as_deref().unwrap_or("Stopped")));
        }
        let (own, name) = (provider_name(session.provider), provider_name(self.reviewer.provider));
        if turn.reviews() {
            match verdict(turn.text()) {
                Some(Verdict::Approved) => return Step::End(format!("{name} approved after {}.", plural(self.reviews, "review"))),
                Some(Verdict::Changes) => {}
                None if self.unclear => return Step::End(format!("{NAME} ended: {name} gave no verdict twice.")),
                None => self.unclear = true,
            }
            if self.reviews >= self.limit {
                return Step::End(format!("{NAME} ended after {} without an approval. The last one is above.", plural(self.reviews, "review")));
            }
            return Step::Fix(id);
        }
        if turn.about.is_some() && !session.fix_changed(turn) {
            return Step::End(format!("{NAME} ended: the last fix changed nothing. Read what {own} says to the review."));
        }
        self.reviews += 1;
        Step::Review(id)
    }
}

impl Workbench {
    /// Asks who reviews, how often at most, and whether to start.
    pub(in crate::workbench::agent_chat) fn pick_agent_rounds(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if !self.agent_takes_request(cx) {
            return;
        }
        let session = self.agent_chat.active();
        let drafted = !session.input.value.trim().is_empty();
        let reason = if session.mentions().is_some() {
            Some("The chat's own agent writes in Review Until Approved. Remove the name at the start of the message.")
        } else if !drafted && session.last_answer().is_none() {
            Some("Write a request first, or wait for an answer to review.")
        } else {
            session.history_status()
        };
        if let Some(reason) = reason {
            let key = session.key.clone();
            return self.set_agent_notice(&key, reason.into(), cx);
        }
        self.pick_agent_reviewer("Who Reviews".into(), None, window, cx, move |wb, reviewer, _, window, cx| {
            let rows = Vec::from(LIMITS.map(|limit| row(format!("Up to {limit} Rounds"), &format!("At most {} requests", most_requests(limit, drafted)), "sync", limit)));
            wb.agent_choice(NAME.into(), rows, window, cx, move |wb, limit, window, cx| wb.confirm_agent_rounds(reviewer, limit, window, cx));
        });
    }

    fn confirm_agent_rounds(&mut self, reviewer: Reviewer, limit: u8, window: &mut Window, cx: &mut Context<Self>) {
        self.remember_agent_reviewer(&reviewer);
        let session = self.agent_chat.active();
        if let Some(reason) = self.agent_guest_refused(session.provider, reviewer.provider) {
            let key = session.key.clone();
            return self.set_agent_notice(&key, reason.into(), cx);
        }
        let draft = (!session.input.value.trim().is_empty()).then(|| session.question());
        if let Some(Err(error)) = draft {
            let key = session.key.clone();
            return self.set_agent_notice(&key, error, cx);
        }
        let answer = session.last_answer();
        let task = session.root.is_some();
        let (own, name) = (provider_name(session.provider), provider_name(reviewer.provider));
        let start = if draft.is_some() { format!("{own} answers your message, {name} reviews the answer") } else { format!("{name} reviews the last answer") };
        let mut detail = format!(
            "{start} and {own} fixes what is right in the review. This goes on until {name} approves, a fix changes nothing or {} are done. At most {} requests. Stop ends it at any time.\n\n{name} gets your message and the answers{}.",
            plural(limit, "review"),
            most_requests(limit, draft.is_some()),
            if task { " with the changes of each turn, and can read the worktree" } else { "" },
        );
        let names = session.databases();
        if let Some(names) = &names {
            detail.push_str(&format!(" They can hold rows and names from {}, which {own} got for this chat.", database_names(names)));
        }
        let choices: &[&str] = if task && cfg!(unix) {
            detail.push_str("\n\nCommands and edits ask for your permission as always.");
            &["Start", "Start Autonomously...", "Cancel"]
        } else {
            &["Start", "Cancel"]
        };
        let rounds = Rounds { id: next_permission(), reviewer, limit, reviews: 0, autonomous: false, unclear: false, agreed: names };
        self.agent_question_box(&format!("Start Up to {limit} Rounds of Review?"), &detail, choices, window, cx, move |wb, button, window, cx| {
            if button == 0 {
                return wb.start_agent_rounds(rounds, draft, answer, cx);
            }
            let detail = format!("For every answer and fix of these rounds {} {AUTONOMY}", provider_name(wb.agent_chat.active().provider));
            wb.agent_question_box("Allow Autonomous Execution for These Rounds?", &detail, &["Start Autonomously", "Cancel"], window, cx, move |wb, _, _, cx| {
                wb.start_agent_rounds(Rounds { autonomous: true, ..rounds }, draft, answer, cx);
            });
        });
    }

    /// `draft` and `answer` are what the user saw when the question was asked.
    fn start_agent_rounds(&mut self, mut rounds: Rounds, draft: Option<Result<String, String>>, answer: Option<u64>, cx: &mut Context<Self>) {
        if !self.agent_takes_request(cx) {
            return;
        }
        let session = self.agent_chat.active();
        let key = session.key.clone();
        let present = (!session.input.value.trim().is_empty()).then(|| session.question());
        if present != draft || session.last_answer() != answer || session.databases_beyond(rounds.agreed.as_deref()).is_some() {
            return self.set_agent_notice(&key, "The draft or the chat changed. Start the rounds again.".into(), cx);
        }
        match (draft, answer) {
            (Some(_), _) => {
                // The page of one answer would refuse the draft without a word.
                self.agent_chat.active_mut().detail = None;
                self.with_agent_sources(cx, move |wb, cx| {
                    // A refusal has its notice, and leaves no rounds behind that a later message would wake.
                    if wb.start_agent_call(Call { autonomous: rounds.autonomous, ..Default::default() }, cx)
                        && let Some(session) = wb.agent_chat.find_mut(&key)
                    {
                        session.rounds = Some(rounds);
                    }
                });
            }
            (None, Some(answer)) => {
                rounds.reviews = 1;
                self.go_on_with_agent_rounds(&key, rounds, Step::Review(answer), cx);
            }
            (None, None) => {}
        }
    }

    /// Called at the end of every request.
    pub(in crate::workbench::agent_chat) fn advance_agent_rounds(&mut self, key: &str, cx: &mut Context<Self>) {
        let Some(session) = self.agent_chat.find_mut(key) else { return };
        let Some(mut rounds) = session.rounds.take() else { return };
        let step = rounds.step(session);
        self.go_on_with_agent_rounds(key, rounds, step, cx);
    }

    fn go_on_with_agent_rounds(&mut self, key: &str, rounds: Rounds, step: Step, cx: &mut Context<Self>) {
        let (reviewer, autonomous, own, run) = (rounds.reviewer.clone(), rounds.autonomous, format!("{REVIEW} · {} of {}", rounds.reviews, rounds.limit), rounds.id);
        if let Some(session) = self.agent_chat.find_mut(key) {
            session.rounds = Some(rounds);
        }
        let started = match step {
            Step::Review(answer) => self.start_agent_review(key, answer, reviewer, false, Some((run, own)), cx),
            Step::Fix(review) => self.start_agent_fix(key, review, autonomous, Some(run), cx),
            Step::End(notice) => {
                self.set_agent_notice(key, notice, cx);
                false
            }
        };
        if !started && let Some(session) = self.agent_chat.find_mut(key) {
            session.rounds = None;
        }
    }

    /// Ends the rounds of the active chat with the request that runs.
    pub(in crate::workbench::agent_chat) fn stop_agent_rounds(&mut self, cx: &mut Context<Self>) {
        let session = self.agent_chat.active_mut();
        if session.rounds.is_some() {
            session.rounds = None;
            // Between two requests there is no job to say so.
            session.notice = Some(format!("{NAME} ended: Stopped"));
        }
        self.stop_active_agent(cx);
        cx.notify();
    }

    /// Over the message field, where the rounds stand. It shows between two requests too.
    pub(in crate::workbench::agent_chat) fn agent_rounds_row(&self, cx: &mut Context<Self>) -> Option<Div> {
        let rounds = self.agent_chat.active().rounds.as_ref()?;
        let muted = self.foreground_or("descriptionForeground");
        let label = format!("{NAME} · {} · Review {} of {}", self.reviewer_label(&rounds.reviewer), rounds.reviews.max(1), rounds.limit);
        Some(
            div()
                .debug_selector(|| "agents-rounds".into())
                .flex()
                .flex_none()
                .min_w_0()
                .items_center()
                .gap(px(4.))
                .text_size(px(12.))
                .text_color(muted)
                .child(self.icon("sync", 18., 13., muted))
                .child(div().flex_1().min_w_0().truncate().child(label))
                .child(self.agent_icon("agents-rounds-stop", "debug-stop", "Stop the Rounds", cx, |wb, _, cx| wb.stop_agent_rounds(cx))),
        )
    }
}
