//! An answer that did not come: why, in the provider's words, and what the user can do about it from here.
use super::*;
use gpui::{Rgba, Role as Aria, Stateful};

pub(super) const STOPPED: &str = "Stopped";

/// What helps against the cause, beside another try and another agent.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Remedy {
    SmallerPictures,
    SignIn,
    Model,
}

/// Reads the reason of a failure. The words are those of the providers and of their APIs, so a guess offers a button and
/// never acts.
pub(super) fn remedy(reason: &str, pictures: bool) -> Option<Remedy> {
    let reason = reason.to_ascii_lowercase();
    let has = |words: &[&str]| words.iter().any(|word| reason.contains(word));
    if pictures && has(&["support image", "image input", "support vision", "multimodal"]) {
        return Some(Remedy::Model);
    }
    if pictures && (has(&["request too large", "payload", "413", "too many bytes"]) || has(&["image", "picture", "media", "pixel"]) && has(&["exceed", "too large", "too big", "maximum", "dimension", "size", "limit", "process", "valid"])) {
        return Some(Remedy::SmallerPictures);
    }
    if has(&["not signed in", "/login", "log in", "login", "sign in", "authentication", "unauthorized", "invalid api key", "401"]) {
        return Some(Remedy::SignIn);
    }
    (reason.contains("model") && has(&["not supported", "not exist", "not found", "not offer", "not available", "no access", "not in settings"])).then_some(Remedy::Model)
}

/// The request that ended last, for another try. Consent to run without questions was for that one alone.
#[derive(Clone)]
pub(super) struct Asked {
    guest: Option<Guest>,
    model: Option<String>,
    effort: Option<String>,
    share_chat: bool,
    about: Option<u64>,
    pub(super) images: Vec<agent_runtime::ImageAttachment>,
    follows: bool,
}

impl Asked {
    pub(super) fn of(call: &Call, images: &[agent_runtime::ImageAttachment]) -> Self {
        Self { guest: call.guest, model: call.model.clone(), effort: call.effort.clone(), share_chat: call.share_chat, about: call.about, images: images.to_vec(), follows: call.follows }
    }
}

impl Workbench {
    /// Sends the last message again. Its answer takes the place of the one that failed, unless that changed files.
    pub(super) fn retry_agent_turn(&mut self, id: u64, smaller: bool, cx: &mut Context<Self>) {
        if !self.agent_takes_request(cx) {
            return;
        }
        let session = self.agent_chat.active();
        let key = session.key.clone();
        let Some((turn, asked)) = session.turns.last().filter(|turn| turn.trail.id == id).zip(session.asked.clone()) else { return };
        // The chat can have another agent now. It gets the message only as any other of the chat.
        let target = asked.guest.map_or(session.provider, |guest| guest.provider);
        if !turn.goes_to(target, session.provider, self.agent_local_shared()) {
            return self.set_agent_notice(&key, super::review::STAYS_LOCAL.into(), cx);
        }
        let (question, sending) = (turn.question.to_string(), turn.sending.clone());
        // A guest that has the chat now answers as its own agent, with the chat's model.
        let guest = asked.guest.filter(|guest| guest.role != Role::Answer || guest.provider != session.provider);
        let call = Call { guest, model: asked.model, effort: asked.effort, share_chat: asked.share_chat, about: asked.about, follows: asked.follows, ..Default::default() };
        let images = asked.images;
        self.prepare_agent_call(
            &key,
            Call { replaces: Some(id), ..call },
            None,
            move || {
                let images = if smaller { images.iter().map(|image| media::smaller(image).unwrap_or_else(|| image.clone())).collect() } else { images };
                Prepared { question, sending, images }
            },
            cx,
        );
    }

    /// The reason under a turn without a whole answer, and the buttons of the newest one.
    pub(super) fn agent_trouble(&self, turn: &Turn, newest: bool, cx: &mut Context<Self>) -> Stateful<gpui::Div> {
        let muted = self.foreground_or("descriptionForeground");
        let session = self.agent_chat.active();
        let reason = turn.trouble.clone().unwrap_or_else(|| STOPPED.into());
        let stopped = reason.as_ref() == STOPPED;
        let error = self.foreground_or("errorForeground");
        let mut buttons = Vec::new();
        let id = turn.trail.id;
        if newest && session.available() {
            let pictures = session.asked.as_ref().is_some_and(|asked| !asked.images.is_empty());
            let provider = turn.provider(session.provider);
            match remedy(&reason, pictures).filter(|_| !stopped) {
                Some(Remedy::SmallerPictures) => buttons.push(self.agent_answer_button("agents-retry-smaller", "Send Smaller Pictures", true, cx, move |wb, _, cx| wb.retry_agent_turn(id, true, cx))),
                Some(Remedy::SignIn) if provider != Provider::Local => buttons.push(self.agent_answer_button("agents-sign-in", "Sign In...", true, cx, move |wb, window, cx| wb.sign_in_agent(provider, window, cx))),
                Some(Remedy::Model) if turn.guest.is_none() => buttons.push(self.agent_answer_button("agents-other-model", "Choose Model...", true, cx, |wb, window, cx| wb.pick_agent_model(window, cx))),
                _ => {}
            }
            if session.asked.is_some() {
                // Of the chat's own agent now, where the user chose another one meanwhile.
                let label = match session.asked.as_ref().and_then(|asked| asked.guest).map_or(session.provider, |guest| guest.provider) {
                    target if target == provider => "Try Again",
                    Provider::Codex => "Try Again With Codex",
                    Provider::Claude => "Try Again With Claude Code",
                    Provider::Cursor => "Try Again With Cursor",
                    Provider::Local => "Try Again With Local",
                };
                buttons.push(self.agent_answer_button("agents-retry", label, false, cx, move |wb, _, cx| wb.retry_agent_turn(id, false, cx)));
            }
            if !turn.reviews() {
                buttons.push(self.agent_answer_button("agents-ask-other", "Ask Another Agent...", false, cx, move |wb, window, cx| wb.ask_other_agent(id, window, cx)));
            }
        }
        let line = div()
            .flex()
            .gap(px(8.))
            .text_size(px(12.5))
            .line_height(px(18.))
            .child(self.icon(if stopped { "circle-slash" } else { "error" }, 18., 14., if stopped { muted } else { error }))
            .child(
                div()
                    .min_w_0()
                    .flex_1()
                    .child(div().text_color(if stopped { muted } else { self.foreground_or("foreground") }).child(reason))
                    .when(newest && !turn.text().trim().is_empty(), |text| text.child(div().text_size(px(11.5)).text_color(muted).child("The next messages go without this answer."))),
            );
        let card = div()
            .id(("agents-trouble", id as usize))
            .debug_selector(|| "agents-trouble".into())
            .role(Aria::Alert)
            .w_full()
            .min_w_0()
            .flex()
            .flex_col()
            .gap(px(8.))
            .child(line)
            .when(!buttons.is_empty(), |card| card.child(div().flex().flex_wrap().gap(px(6.)).children(buttons)));
        match stopped {
            true => card,
            false => card.p(px(10.)).rounded(px(self.ui_radius(8.))).border_1().border_color(Rgba { a: 0.35, ..error }).bg(Rgba { a: 0.06, ..error }),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::super::super::islands::tests::{Folder, click, shown};
    use super::super::review::tests::{answer, asked, chat, done, last, says};
    use super::*;

    #[test]
    fn the_words_of_a_failure_lead_to_what_helps() {
        for (reason, pictures, expected) in [
            ("Claude Code: image exceeds 5 MB maximum: 9000000 bytes > 5242880 bytes", true, Some(Remedy::SmallerPictures)),
            ("Claude Code: At least one of the image dimensions exceed max allowed size: 8000 pixels", true, Some(Remedy::SmallerPictures)),
            ("Codex: Request too large", true, Some(Remedy::SmallerPictures)),
            ("Codex: Request too large", false, None),
            ("Ollama: this model does not support image input", true, Some(Remedy::Model)),
            ("Claude Code: Invalid API key · Please run /login", false, Some(Remedy::SignIn)),
            ("Cursor is not signed in. Run cursor-agent login in a terminal.", false, Some(Remedy::SignIn)),
            ("Codex: The 'nope' model is not supported when using Codex with a ChatGPT account.", false, Some(Remedy::Model)),
            ("Claude Code: You have hit your limit", false, None),
            ("Stopped", true, None),
        ] {
            assert_eq!(remedy(reason, pictures), expected, "{reason}");
        }
    }

    fn picture() -> media::Picture {
        let mut png = std::io::Cursor::new(Vec::new());
        image::DynamicImage::new_rgb8(2600, 20).write_to(&mut png, image::ImageFormat::Png).unwrap();
        media::read(png.into_inner()).unwrap()
    }

    #[gpui::test]
    fn a_failed_message_goes_again_as_it_was_or_with_smaller_pictures(cx: &mut gpui::TestAppContext) {
        let folder = Folder::new("agent-retry");
        let (wb, cx) = chat(&folder, Provider::Claude, vec![done("Hello", "Hi", None)], cx);
        let picture = picture();
        let sent = picture.full.id;
        wb.update_in(cx, |wb, window, cx| {
            let session = wb.agent_chat.active_mut();
            session.input.set_value("What is it?".into());
            session.attach_picture("Shot".into(), "[image]".into(), picture, Vec::new());
            wb.submit_agent_draft(window, cx);
        });
        answer(&wb, Vec::new(), Err("Claude Code: image exceeds 5 MB maximum"), cx);
        assert!(shown(cx, "agents-trouble").is_some() && shown(cx, "agents-sign-in").is_none());
        click("agents-retry", cx);
        last(&wb, cx, |request| assert!(request.images[0].id == sent && request.prompt.contains("What is it?")));
        answer(&wb, Vec::new(), Err("Claude Code: image exceeds 5 MB maximum"), cx);
        click("agents-retry-smaller", cx);
        last(&wb, cx, |request| {
            assert_eq!(image::load_from_memory(&request.images[0].bytes).unwrap().width(), 2048);
            assert_eq!(request.prompt.matches("What is it?").count(), 1);
        });
        answer(&wb, says("A line"), Ok(()), cx);
        wb.read_with(cx, |wb, _| {
            let session = wb.agent_chat.active();
            assert_eq!(session.turns.iter().map(|turn| (turn.text(), turn.complete)).collect::<Vec<_>>(), [("Hi", true), ("A line", true)], "the tries that failed are gone");
            assert!(session.asked.is_none(), "the pictures are released");
            assert_eq!(session.turns[1].sending.sent.len(), 1);
        });
        assert_eq!(asked(&wb, cx), 3);
        assert!(shown(cx, "agents-trouble").is_none());
    }

    #[gpui::test]
    fn another_try_after_a_switch_goes_to_the_new_agent_but_not_what_a_local_model_was_asked(cx: &mut gpui::TestAppContext) {
        let folder = Folder::new("agent-retry-switched");
        for (first, count) in [(Provider::Local, 1), (Provider::Codex, 2)] {
            let (wb, cx) = chat(&folder, first, Vec::new(), cx);
            wb.update_in(cx, |wb, window, cx| {
                wb.agent_chat.found = Some(agent_runtime::Found { installed: vec![Provider::Codex, Provider::Claude], servers: agent_runtime::usual_servers() });
                wb.agent_chat.edit_input(|input| input.set_value("My salary?".into()));
                wb.submit_agent_draft(window, cx);
            });
            answer(&wb, Vec::new(), Err("no"), cx);
            wb.update_in(cx, |wb, window, cx| wb.switch_agent(Provider::Claude, window, cx));
            cx.run_until_parked();
            click("agents-retry", cx);
            assert_eq!(asked(&wb, cx), count, "{first:?}");
            if count == 2 {
                last(&wb, cx, |request| assert_eq!(request.provider, Provider::Claude));
            }
        }
    }
}
