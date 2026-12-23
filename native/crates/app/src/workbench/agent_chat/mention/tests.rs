use super::super::super::islands::tests::{Folder, click, run, set, shown};
use super::super::review::tests::{answer, asked, chat, dialog, done, last, notice, press, says, source};
use super::*;
use gpui::{Entity, TestAppContext, VisualTestContext};

fn typed(wb: &Entity<Workbench>, cx: &mut VisualTestContext) -> String {
    wb.read_with(cx, |wb, _| wb.agent_chat.input().value.clone())
}

fn write(wb: &Entity<Workbench>, text: &str, cx: &mut VisualTestContext) {
    wb.update(cx, |wb, cx| {
        wb.agent_chat.edit_input(|input| input.set_value(text.into()));
        cx.notify();
    });
    cx.run_until_parked();
}

#[test]
fn only_a_known_name_at_the_start_is_a_mention() {
    let read = |text: &'static str| mentioned(text).map(|(provider, at)| (provider, &text[at..]));
    for (text, provider, rest) in [
        ("@claude Почему так?", Provider::Claude, "Почему так?"),
        ("  @Codex, look\nhere", Provider::Codex, "look\nhere"),
        ("@cursor:\nfix it", Provider::Cursor, "fix it"),
        ("@local\r\nfix it", Provider::Local, "fix it"),
        ("@claude @codex is wrong", Provider::Claude, "@codex is wrong"),
        ("@claude", Provider::Claude, ""),
    ] {
        assert_eq!(read(text), Some((provider, rest)), "{text}");
    }
    for text in ["", "@", "@gemini hi", "@claude/sdk is a package", "@claude.md", "@claude's view", "ask @claude", "claude hi", "@ claude", "@клод привет"] {
        assert_eq!((read(text), words(text)), (None, text), "{text}");
    }
}

#[gpui::test]
fn a_named_agent_answers_with_the_chat_so_far(cx: &mut TestAppContext) {
    let folder = Folder::new("agent-mention");
    let (wb, cx) = chat(&folder, Provider::Codex, vec![done("Name a color", "Teal", None)], cx);
    write(&wb, "@claude Is it a color?", cx);
    assert!(shown(cx, "agents-answers").is_some());
    cx.simulate_keystrokes("enter");
    cx.run_until_parked();
    last(&wb, cx, |request| {
        assert!(request.provider == Provider::Claude && !request.persist);
        assert!(request.prompt.contains("Assistant: Teal") && request.prompt.ends_with("User: Is it a color?"), "{}", request.prompt);
    });
    answer(&wb, says("It is"), Ok(()), cx);
    wb.read_with(cx, |wb, _| {
        let session = wb.agent_chat.active();
        let turn = session.turns.last().unwrap();
        assert_eq!((turn.question.as_ref(), turn.guest), ("Is it a color?", Some(Guest { provider: Provider::Claude, role: Role::Answer })));
        assert!(session.input.value.is_empty() && session.provider == Provider::Codex);
        assert!(session.replay("Next", Provider::Codex, false).contains("Assistant (Claude Code): It is"));
    });
    assert!(shown(cx, "agents-answers").is_none());
    // Its own agent by name is an ordinary message without the name, an unknown name stays in it.
    for (draft, sent) in [("@codex And now?", "And now?"), ("@gemini And now?", "@gemini And now?")] {
        write(&wb, draft, cx);
        assert!(shown(cx, "agents-answers").is_none());
        cx.simulate_keystrokes("enter");
        cx.run_until_parked();
        assert!(last(&wb, cx, |request| request.provider == Provider::Codex && request.prompt.ends_with(&format!("User: {sent}"))), "{draft}");
        answer(&wb, says("Fine"), Ok(()), cx);
    }
}

#[gpui::test]
fn a_mention_that_cannot_be_answered_says_why(cx: &mut TestAppContext) {
    let folder = Folder::new("agent-mention-refused");
    let (wb, cx) = chat(&folder, Provider::Codex, Vec::new(), cx);
    for (draft, reason) in [("@cursor hi", "Cursor is off"), ("@local hi", "There is no server"), ("@claude  ", "Type a message")] {
        write(&wb, draft, cx);
        cx.simulate_keystrokes("enter");
        cx.run_until_parked();
        assert!(notice(&wb, cx).starts_with(reason), "{draft}: {}", notice(&wb, cx));
        assert_eq!((asked(&wb, cx), typed(&wb, cx).as_str()), (0, draft), "the draft stays");
    }
    wb.update(cx, |wb, _| wb.agent_chat.active_mut().provider = Provider::Local);
    write(&wb, "@claude hi", cx);
    assert!(shown(cx, "agents-answers").is_some(), "the reason shows before it is sent");
    cx.simulate_keystrokes("enter");
    cx.run_until_parked();
    assert!(asked(&wb, cx) == 0 && notice(&wb, cx).contains("never goes on to another provider"));
}

#[gpui::test]
fn a_chat_with_data_asks_before_a_guest_gets_it(cx: &mut TestAppContext) {
    let folder = Folder::new("agent-mention-data");
    let (wb, cx) = chat(&folder, Provider::Codex, vec![done("How many?", "Forty", None)], cx);
    wb.update(cx, |wb, _| wb.agent_chat.active_mut().sources = vec![source("Shop")]);
    let send = |cx: &mut VisualTestContext| {
        write(&wb, "@claude Is that much?", cx);
        cx.simulate_keystrokes("enter");
        cx.run_until_parked();
        assert!(dialog(&wb, cx).expect("a question").contains("Shop"));
    };
    send(cx);
    press(&wb, 1, cx);
    assert_eq!((asked(&wb, cx), typed(&wb, cx).as_str()), (0, "@claude Is that much?"));
    send(cx);
    wb.update(cx, |wb, _| wb.agent_chat.edit_input(|input| input.set_value("@claude Something else".into())));
    press(&wb, 0, cx);
    assert!(asked(&wb, cx) == 0 && notice(&wb, cx).starts_with("The draft or the data sources changed"));
    send(cx);
    press(&wb, 0, cx);
    assert!(last(&wb, cx, |request| request.provider == Provider::Claude && request.sources.is_empty()));
}

#[gpui::test]
fn names_complete_by_keyboard_and_mouse(cx: &mut TestAppContext) {
    let folder = Folder::new("agent-mention-list");
    let (wb, cx) = chat(&folder, Provider::Codex, Vec::new(), cx);
    set(&wb, CURSOR, serde_json::json!(true), cx);
    run(&wb, "islecode.agents.focus", cx);
    cx.simulate_input("@");
    cx.run_until_parked();
    assert!(shown(cx, "agents-mention-1").is_some() && shown(cx, "agents-mention-2").is_none(), "Claude and Cursor, not the chat's own");
    cx.simulate_keystrokes("down enter");
    cx.run_until_parked();
    assert_eq!((typed(&wb, cx).as_str(), asked(&wb, cx)), ("@cursor ", 0), "Enter completes and does not send");
    assert!(shown(cx, "agents-mentions").is_none() && shown(cx, "agents-answers").is_some());
    write(&wb, "", cx);
    cx.simulate_input("@CL");
    cx.run_until_parked();
    click("agents-mention-0", cx);
    assert_eq!(typed(&wb, cx), "@claude ");
    cx.simulate_input("hi");
    assert_eq!(typed(&wb, cx), "@claude hi", "the field keeps the focus");
    write(&wb, "", cx);
    cx.simulate_input("@c");
    cx.simulate_keystrokes("escape");
    cx.run_until_parked();
    assert!(shown(cx, "agents-mentions").is_none());
    cx.simulate_input("l");
    cx.run_until_parked();
    assert!(shown(cx, "agents-mentions").is_some(), "another text opens it again");
    write(&wb, "@x", cx);
    assert!(shown(cx, "agents-mentions").is_none());
}
