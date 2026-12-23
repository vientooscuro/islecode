use super::super::islands::tests::{Folder, click, run, set, shown, window};
use super::agent_runtime::{Step, StepKind};
use super::*;

fn turn(question: &str, answer: &str, guest: Option<Guest>) -> Turn {
    let mut turn = Turn { question: question.to_owned().into(), answer: answer.into(), guest, ..Default::default() };
    turn.finish(true);
    turn
}

const REVIEW: Guest = Guest { provider: Provider::Claude, role: Role::Review };

#[test]
fn a_replayed_chat_says_who_spoke() {
    let mut session = Session::new(Provider::Codex);
    session.turns = vec![turn("Write it", "Done", None), turn("Review it", "One bug", Some(REVIEW))];
    let prompt = session.prompt("Fix it", false);
    assert!(prompt.contains("Assistant: Done") && prompt.contains("Review (Claude Code): One bug") && prompt.ends_with("User: Fix it"));
}

#[test]
fn folders_of_one_name_get_numbers_and_a_free_name_ends_the_search() {
    let known = ["app", "app-2", "web"];
    let taken = |name: &str| known.contains(&name);
    assert_eq!(["app", "web", "docs"].map(|name| free_name(name.into(), taken)), ["app-3", "web-2", "docs"]);
}

#[test]
fn a_kept_chat_learns_what_a_guest_said_since_its_last_answer() {
    let mut session = Session::new(Provider::Codex);
    session.remote = Some("kept".into());
    session.turns = vec![turn("a", "old advice", Some(REVIEW)), turn("Write it", "Done", None)];
    assert_eq!(session.prompt("Next", false), "Next", "the provider knows its own chat");
    session.turns.push(turn("Review it", "One bug", Some(REVIEW)));
    let prompt = session.prompt("Fix it", false);
    assert!(prompt.contains("One bug") && !prompt.contains("old advice") && !prompt.contains("Done") && prompt.ends_with("User: Fix it"));
}

#[test]
fn a_guest_leaves_the_provider_s_chat_alone() {
    let mut session = Session::new(Provider::Codex);
    session.remote = Some("kept".into());
    for result in [Ok(None), Err("Failed".to_owned())] {
        session.turns.push(Turn { guest: Some(REVIEW), ..Default::default() });
        session.job = Some(Job::new(Provider::Claude, "Review"));
        session.finish(result);
        assert_eq!(session.remote.as_deref(), Some("kept"));
    }
    session.turns.push(Turn::default());
    session.finish(Ok(None));
    assert_eq!(session.remote, None);
}

#[gpui::test]
fn a_look_at_the_project_asks_until_it_is_allowed_for_good(cx: &mut gpui::TestAppContext) {
    let folder = Folder::new("agent-reads");
    let (wb, cx) = window(&folder, "islands", cx);
    run(&wb, "islecode.agents.focus", cx);
    let ask = |reads: bool, read_only: bool, cx: &mut gpui::VisualTestContext| {
        let (reply, answer) = std::sync::mpsc::channel();
        wb.update(cx, |wb, cx| {
            let folders = wb.workspace_folders();
            let session = wb.agent_chat.active_mut();
            let mut job = Job::new(session.provider, "Running");
            job.reads = reads;
            job.folders = folders;
            let worker = job.cancel.clone();
            session.turns.push(Turn { question: "Look".into(), ..Default::default() });
            session.job = Some(job);
            let key = session.key.clone();
            wb.agent_chat.reset_view();
            let event = Event::Approval { step: Step::new(StepKind::Read, "a.rs"), title: "Read a.rs".into(), detail: "Path: a.rs".into(), read_only, reply };
            wb.agent_message(&key, &worker, Message::Event(event), cx);
        });
        cx.run_until_parked();
        answer
    };
    assert_eq!(ask(false, true, cx).try_recv(), Ok(false), "nothing was offered");
    assert_eq!(ask(true, false, cx).try_recv(), Ok(false), "a chat without a worktree never writes");
    let answer = ask(true, true, cx);
    assert!(answer.try_recv().is_err() && shown(cx, "agents-allow-project").is_some());
    click("agents-allow-project", cx);
    assert_eq!(answer.try_recv(), Ok(true));
    wb.read_with(cx, |wb, _| assert_eq!(wb.agent_chat.active().context_roots, wb.workspace_folders(), "the chat depends on its trust now"));
    assert_eq!(ask(true, true, cx).try_recv(), Ok(true), "the project stays readable");
    wb.update(cx, |wb, _| wb.agent_chat.active_mut().provider = Provider::Claude);
    let other = ask(true, true, cx);
    assert!(other.try_recv().is_err(), "the yes was for Codex");
    wb.update(cx, |wb, _| {
        wb.agent_chat.active_mut().provider = Provider::Codex;
        wb.forget_agent_project_reads();
    });
    let answer = ask(true, true, cx);
    assert!(answer.try_recv().is_err());
    click("agents-allow-everyone", cx);
    assert_eq!(answer.try_recv(), Ok(true));
    for provider in AGENTS {
        wb.update(cx, |wb, _| wb.agent_chat.active_mut().provider = provider);
        assert_eq!(ask(true, true, cx).try_recv(), Ok(true), "{provider:?}");
        assert_eq!(ask(true, false, cx).try_recv(), Ok(false), "a yes to read is none to write");
    }
}

/// The rows of the chat's menu that are about sharing with all agents.
fn sharing(wb: &gpui::Entity<Workbench>, cx: &mut gpui::VisualTestContext) -> Vec<String> {
    wb.update_in(cx, |wb, window, cx| wb.manage_agent_chat(window, cx));
    let rows = super::review::tests::rows(wb, cx);
    rows.into_iter().filter(|row| row.contains("the Project") || row.contains("@local")).collect()
}

#[cfg(unix)]
#[gpui::test]
fn the_menu_lets_every_agent_read_and_takes_it_back(cx: &mut gpui::TestAppContext) {
    use super::review::tests::{chat, choose};
    let folder = Folder::new("agent-read-all");
    let (wb, cx) = chat(&folder, Provider::Codex, vec![turn("Hello", "Hi", None)], cx);
    let (all, back) = ("Let All Agents Read the Project", "Ask Before Reading the Project");
    assert_eq!(sharing(&wb, cx), [all]);
    wb.update(cx, |wb, _| wb.allow_agent_project_reads(&[Provider::Claude]));
    assert_eq!(sharing(&wb, cx), [all, back], "one agent is not all");
    choose(&wb, all, cx);
    wb.read_with(cx, |wb, _| assert!(AGENTS.iter().all(|agent| wb.agent_project_reads().contains(agent))));
    assert_eq!(sharing(&wb, cx), [back]);
    choose(&wb, back, cx);
    wb.read_with(cx, |wb, _| assert!(wb.agent_project_reads().is_empty()));
}

#[gpui::test]
fn local_answers_go_to_the_others_once_the_user_shares_them(cx: &mut gpui::TestAppContext) {
    use super::review::tests::{chat, choose, dialog, press};
    let folder = Folder::new("agent-local-shared");
    let guest = Some(Guest { provider: Provider::Local, role: Role::Answer });
    let (wb, cx) = chat(&folder, Provider::Codex, vec![turn("My salary", "A lot", guest)], cx);
    let copied = |cx: &mut gpui::VisualTestContext| {
        wb.update_in(cx, |wb, window, cx| {
            let (key, chats) = (wb.agent_chat.active().key.clone(), wb.agent_chat.chats.len());
            wb.transfer_agent_answer(window, cx);
            let copied = wb.agent_chat.chats.len() > chats;
            wb.open_chat(&key, window, cx);
            copied
        })
    };
    let (share, keep) = ("Share @local Answers With All Agents...", "Keep @local Answers Local");
    for (button, shared) in [(1, false), (0, true)] {
        assert!(sharing(&wb, cx).contains(&share.to_owned()));
        choose(&wb, share, cx);
        assert!(dialog(&wb, cx).expect("a question").contains("Those of before can go along too"));
        press(&wb, button, cx);
        assert_eq!(wb.read_with(cx, |wb, _| wb.agent_local_shared()), shared);
        assert_eq!(copied(cx), shared);
    }
    assert!(sharing(&wb, cx).contains(&keep.to_owned()));
    choose(&wb, keep, cx);
    assert!(!wb.read_with(cx, |wb, _| wb.agent_local_shared()) && !copied(cx));
}

#[gpui::test]
fn a_panel_hands_over_without_sending_and_without_secrets(cx: &mut gpui::TestAppContext) {
    let folder = Folder::new("agent-handover");
    let (wb, cx) = window(&folder, "islands", cx);
    let hand = |text: &str, cx: &mut gpui::VisualTestContext| {
        wb.update_in(cx, |wb, window, cx| {
            let item = Handover { label: "Failed Test: a".into(), text: text.into(), draft: "Why does it fail?".into(), roots: wb.workspace_folders(), image: None };
            wb.hand_to_agent(item, window, cx)
        })
    };
    hand("\u{1b}[31mexpected 1\u{1b}[0m\nAuthorization: Bearer 0123456789abcdef", cx).unwrap();
    wb.update(cx, |wb, _| {
        let session = wb.agent_chat.active_mut();
        assert_eq!(session.attachments[0].text.as_ref(), "expected 1\nAuthorization: Bearer ***");
        assert_eq!(session.input.value, "Why does it fail?");
        assert!(session.job.is_none() && session.turns.is_empty());
        session.job = Some(Job::new(session.provider, "Running"));
    });
    hand("more", cx).unwrap();
    wb.read_with(cx, |wb, _| {
        assert_eq!(wb.agent_chat.chats.iter().filter(|chat| !chat.attachments.is_empty()).count(), 2, "a chat that works is left alone");
    });
}

#[test]
fn what_a_local_model_was_asked_stays_with_it() {
    let local = |role| Some(Guest { provider: Provider::Local, role });
    let mut session = Session::new(Provider::Codex);
    session.turns = vec![turn("Write it", "Done", None), turn("My salary", "A lot", local(Role::Answer)), turn("Look again", "One bug", local(Role::Review)), turn("Name a color", "Teal", local(Role::Continued))];
    for remote in [None, Some("kept".to_owned())] {
        session.remote = remote;
        for prompt in [session.prompt("Next", false), session.data_prompt("Next", false), session.replay("Next", Provider::Claude, false)] {
            assert!(!prompt.contains("salary") && !prompt.contains("A lot") && !prompt.contains("One bug"), "{prompt}");
            assert!(prompt.contains("Teal"), "the user went on with that one");
        }
    }
    // A fix quotes the review it is about. Its own agent has it, a third one does not get it.
    session.remote = None;
    session.turns.push(Turn { quotes_local: true, ..turn("Fix: one bug", "Fixed", None) });
    assert!(session.prompt("Next", false).contains("Fix: one bug") && !session.replay("Next", Provider::Claude, false).contains("Fix: one bug"));
    let again = session.replay("Next", Provider::Local, false);
    assert!(again.contains("salary") && again.contains("One bug"));
    // Where the user shares them, they are messages as any other.
    let shared = session.replay("Next", Provider::Claude, true);
    assert!(shared.contains("salary") && shared.contains("One bug") && shared.contains("Fix: one bug"), "{shared}");
    session.turns.truncate(2);
    session.remote = Some("kept".into());
    assert!(session.prompt("Next", true).contains("A lot") && session.data_prompt("Next", true).contains("A lot"));
}

#[gpui::test]
fn a_local_answer_is_not_copied_to_another_agent(cx: &mut gpui::TestAppContext) {
    let folder = Folder::new("agent-local-copy");
    let guest = Some(Guest { provider: Provider::Local, role: Role::Answer });
    let (wb, cx) = super::review::tests::chat(&folder, Provider::Codex, vec![turn("My salary", "A lot", guest)], cx);
    wb.update_in(cx, |wb, window, cx| {
        let chats = wb.agent_chat.chats.len();
        wb.transfer_agent_answer(window, cx);
        assert!(wb.agent_chat.chats.len() == chats && wb.agent_chat.active().notice.as_deref().is_some_and(|notice| notice.contains("local model")));
        wb.agent_chat.active_mut().turns[0].guest = Some(REVIEW);
        wb.transfer_agent_answer(window, cx);
        assert_eq!(wb.agent_chat.active().attachments[0].label, "Answer from Claude Code");
    });
}

#[gpui::test]
fn a_quick_question_for_a_local_model_never_goes_elsewhere(cx: &mut gpui::TestAppContext) {
    let folder = Folder::new("agent-quick-local");
    let (wb, cx) = window(&folder, "islands", cx);
    set(&wb, "rscode.agents.quickAgent", serde_json::json!("local"), cx);
    wb.update(cx, |wb, cx| {
        wb.workspace_trust.enabled = false;
        assert_eq!(wb.quick_agent_name(), "Local");
        assert!(wb.ask_quick("Hello", Vec::new(), cx).is_err_and(|error| error.starts_with("There is no server")));
    });
}
