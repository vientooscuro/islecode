use super::super::feed::MAX_INLINE;
use super::super::review::tests::{HIDDEN, asked, chat, choose, dialog, done, notice, press, rows, says, source};
use super::*;
use crate::workbench::agent_runtime::{Step, StepKind, StepOutcome, Usage};
use crate::workbench::islands::tests::{Folder, click, run, set, shown};
use gpui::{Entity, TestAppContext, VisualTestContext, size};
use std::sync::mpsc::Receiver;

const SEVERAL: &str = "islecode.agents.several";

fn draft(wb: &Entity<Workbench>, text: &str, cx: &mut VisualTestContext) {
    wb.update(cx, |wb, cx| {
        wb.agent_chat.edit_input(|input| input.set_value(text.into()));
        cx.notify();
    });
    cx.run_until_parked();
}

/// The marks of the open picker as they are.
fn go_on(cx: &mut VisualTestContext) {
    click("quick-input-ok", cx);
}

/// The names of the checked rows.
fn marks(wb: &Entity<Workbench>, cx: &mut VisualTestContext) -> Vec<String> {
    wb.read_with(cx, |wb, _| wb.quick_inputs.current().map(|input| input.rows.iter().filter(|row| row.checked).map(|row| row.item.label.clone()).collect()).unwrap_or_default())
}

/// Asks the agents the picker marks from the start.
fn ask(wb: &Entity<Workbench>, text: &str, cx: &mut VisualTestContext) {
    draft(wb, text, cx);
    run(wb, SEVERAL, cx);
    go_on(cx);
    press(wb, 0, cx);
}

fn request<R>(wb: &Entity<Workbench>, at: usize, cx: &mut VisualTestContext, look: impl FnOnce(&Request) -> R) -> R {
    wb.read_with(cx, |wb, _| look(&wb.agent_chat.asked.as_ref().unwrap()[at].0))
}

/// Events of the request `at`, by the order in which they were asked.
fn send(wb: &Entity<Workbench>, at: usize, events: Vec<Event>, cx: &mut VisualTestContext) {
    wb.read_with(cx, |wb, _| events.into_iter().for_each(|event| wb.agent_chat.asked.as_ref().unwrap()[at].1.unbounded_send(Message::Event(event)).unwrap()));
    cx.run_until_parked();
}

fn end(wb: &Entity<Workbench>, at: usize, end: Result<(), &str>, cx: &mut VisualTestContext) {
    wb.read_with(cx, |wb, _| wb.agent_chat.asked.as_ref().unwrap()[at].1.unbounded_send(Message::Done(end.map(|()| None).map_err(str::to_owned))).unwrap());
    cx.run_until_parked();
}

fn answered(wb: &Entity<Workbench>, at: usize, text: &str, cx: &mut VisualTestContext) {
    send(wb, at, says(text), cx);
    end(wb, at, Ok(()), cx);
}

fn newest<R>(wb: &Entity<Workbench>, cx: &mut VisualTestContext, look: impl FnOnce(&Comparison) -> R) -> R {
    wb.read_with(cx, |wb, _| look(wb.agent_chat.several.last().expect("answers")))
}

/// Whether each answer still works, and what kept it from a whole answer.
fn states(wb: &Entity<Workbench>, cx: &mut VisualTestContext) -> Vec<(bool, String)> {
    newest(wb, cx, |comparison| comparison.answers.iter().map(|answer| (answer.job.is_some(), answer.trouble.as_deref().unwrap_or_default().to_owned())).collect())
}

fn asks_to_read(file: &str) -> (Event, Receiver<bool>) {
    let (reply, answer) = std::sync::mpsc::channel();
    let step = Step { path: Some(file.into()), ..Step::new(StepKind::Read, file) };
    (Event::Approval { step, title: format!("Read {file}"), detail: format!("Path: {file}"), read_only: true, reply }, answer)
}

fn works() -> (bool, String) {
    (true, String::new())
}

fn failed(why: &str) -> (bool, String) {
    (false, why.into())
}

#[test]
fn a_masked_message_keeps_the_places_of_its_attachments() {
    let mut session = Session::new(Provider::Codex);
    session.input.set_value(format!("Why? password = \"{HIDDEN}\""));
    session.attach("Output".into(), format!("token: \"{HIDDEN}\" end"), Vec::new());
    session.attach("Problems".into(), "one error".into(), Vec::new());
    let (question, sending) = session.compose().unwrap();
    let (text, sent) = masked(&question, &sending);
    assert!(!text.contains(HIDDEN) && !sent.own.as_ref().unwrap().contains(HIDDEN), "{text}");
    let parts: Vec<_> = sent.sent.iter().map(|item| &text[item.text.clone()]).collect();
    assert_eq!(parts, ["token: *** end", "one error"]);
    assert_eq!(sent.own_length(&text), Some(sent.own.as_ref().unwrap().len()));
    assert_eq!(masked("Why?", &Sending::default()), ("Why?".into(), Sending::default()));
}

#[gpui::test]
fn two_or_three_agents_are_asked_and_remembered(cx: &mut TestAppContext) {
    let folder = Folder::new("agent-several-pick");
    let (wb, cx) = chat(&folder, Provider::Codex, Vec::new(), cx);
    run(&wb, SEVERAL, cx);
    assert!(rows(&wb, cx).is_empty() && notice(&wb, cx).starts_with("Type a message"));
    set(&wb, CURSOR, serde_json::json!(true), cx);
    set(&wb, LOCAL_SERVERS, serde_json::json!({ "Home": "http://localhost:1" }), cx);
    draft(&wb, "Name a color", cx);
    run(&wb, SEVERAL, cx);
    assert_eq!(rows(&wb, cx), ["Codex", "Claude Code", "Cursor", "Local", "Choose Other Models..."]);
    assert_eq!(marks(&wb, cx), ["Codex", "Claude Code"]);
    // One is too few and four are too many. The marks stay, with the reason over them.
    let problem = |cx: &mut VisualTestContext| wb.read_with(cx, |wb, _| wb.quick_inputs.current().and_then(|input| input.validation_message.clone()));
    choose(&wb, "Claude Code", cx);
    go_on(cx);
    assert_eq!((marks(&wb, cx), problem(cx).as_deref()), (vec!["Codex".to_owned()], Some(COUNT)));
    for agent in ["Claude Code", "Cursor", "Local"] {
        choose(&wb, agent, cx);
    }
    go_on(cx);
    assert_eq!((marks(&wb, cx).len(), problem(cx).as_deref()), (4, Some(COUNT)));
    choose(&wb, "Codex", cx);
    go_on(cx);
    let text = dialog(&wb, cx).expect("a confirmation");
    assert!(text.contains("Ask Claude Code, Cursor and Local?") && text.contains("get this message. This makes 3 requests, one for each agent."), "{text}");
    assert!(!text.contains("earlier messages") && !text.contains("rows and names"), "{text}");
    press(&wb, 1, cx);
    assert!(asked(&wb, cx) == 0 && shown(cx, "agents-answers").is_none(), "nothing without the confirmation");
    run(&wb, SEVERAL, cx);
    assert_eq!(marks(&wb, cx), ["Codex", "Claude Code"], "a cancelled choice is not remembered");
    for agent in ["Codex", "Local"] {
        choose(&wb, agent, cx);
    }
    go_on(cx);
    press(&wb, 0, cx);
    let providers: Vec<_> = wb.read_with(cx, |wb, _| wb.agent_chat.asked.as_ref().unwrap().iter().map(|(request, _)| request.provider).collect());
    assert_eq!(providers, [Provider::Claude, Provider::Local]);
    assert!(shown(cx, "agents-answers").is_some());
    run(&wb, "islecode.agents.focus", cx);
    run(&wb, SEVERAL, cx);
    assert_eq!(marks(&wb, cx), ["Claude Code", "Local"]);
}

#[gpui::test]
fn each_agent_answers_with_the_model_of_its_newest_chat_or_a_chosen_one(cx: &mut TestAppContext) {
    let folder = Folder::new("agent-several-models");
    let (wb, cx) = chat(&folder, Provider::Codex, Vec::new(), cx);
    let model = |id: &str, name: &str| agent_runtime::Model { id: id.into(), name: name.into(), description: String::new(), generation: agent_runtime::Generation::Latest, efforts: Vec::new(), variants: Vec::new() };
    wb.update(cx, |wb, cx| {
        let session = wb.agent_chat.active_mut();
        (session.model, session.effort) = (Some("gpt-5".into()), Some("high".into()));
        let mut other = Session::new(Provider::Claude);
        other.model = Some("opus".into());
        wb.agent_chat.chats.push(other);
        for (provider, models) in [(Provider::Codex, vec![model("gpt-5", "GPT-5")]), (Provider::Claude, vec![model("opus", "Opus"), model("haiku", "Haiku")])] {
            wb.agent_chat.models[provider as usize] = Some((wb.guest_cli(provider, cx), models));
        }
    });
    let asked_with = |at: usize, cx: &mut VisualTestContext| request(&wb, at, cx, |request| (request.model.clone().unwrap_or_default(), request.effort.clone().unwrap_or_default()));
    let is = |model: &str, effort: &str| (model.to_owned(), effort.to_owned());
    draft(&wb, "Name a color", cx);
    run(&wb, SEVERAL, cx);
    go_on(cx);
    assert!(dialog(&wb, cx).unwrap().contains("Codex (GPT-5) and Claude Code (Opus) get this message."));
    press(&wb, 0, cx);
    assert_eq!([0, 1].map(|at| asked_with(at, cx)), [is("gpt-5", "high"), is("opus", "")]);
    run(&wb, "islecode.agents.focus", cx);
    run(&wb, SEVERAL, cx);
    choose(&wb, "Choose Other Models...", cx);
    go_on(cx);
    choose(&wb, "CLI Default", cx);
    choose(&wb, "Haiku", cx);
    press(&wb, 0, cx);
    assert_eq!([2, 3].map(|at| asked_with(at, cx)), [is("", ""), is("haiku", "")]);
    wb.read_with(cx, |wb, _| {
        assert_eq!(wb.several_choices().into_iter().map(|choice| choice.model).collect::<Vec<_>>(), [Model::Cli, Model::Own("haiku".into())]);
        assert_eq!(wb.agent_chat.active().model.as_deref(), Some("gpt-5"), "the chats keep their own");
    });
}

#[gpui::test]
fn only_the_message_goes_out_unless_the_chat_is_included(cx: &mut TestAppContext) {
    let folder = Folder::new("agent-several-sent");
    let (wb, cx) = chat(&folder, Provider::Codex, vec![done("Name a color", "Teal", None)], cx);
    wb.update(cx, |wb, _| {
        let session = wb.agent_chat.active_mut();
        session.sources = vec![source("Shop")];
        session.remote = Some("kept".into());
        session.attach("Output".into(), format!("token: \"{HIDDEN}\""), Vec::new());
    });
    draft(&wb, "Now a darker one", cx);
    run(&wb, SEVERAL, cx);
    assert_eq!(rows(&wb, cx)[2..], ["Include the Chat So Far", "Choose Other Models..."]);
    assert_eq!(marks(&wb, cx), ["Codex", "Claude Code"], "off by default");
    go_on(cx);
    let text = dialog(&wb, cx).unwrap();
    for part in ["get this message and its attachment.", "2 requests", "earlier messages of this chat stay here", "The message can hold rows and names from Shop, which Codex got", "None of them gets access to the data source"] {
        assert!(text.contains(part), "{part}: {text}");
    }
    press(&wb, 0, cx);
    let keys: Vec<_> = [0, 1].map(|at| {
        request(&wb, at, cx, |request| {
            assert_eq!(request.prompt, "Now a darker one\n\nOutput\ntoken: ***");
            assert!(!request.persist && !request.autonomous && request.resume.is_none() && request.replay.is_none() && request.shared_root.is_none());
            assert!(request.sources.is_empty() && request.project.is_none() && request.worktree.is_none() && request.tools.host.is_empty());
            assert_eq!(request.tools.folders.is_empty(), !cfg!(unix), "they may ask to read the project");
            request.session_key.clone()
        })
    }).into();
    let own = wb.read_with(cx, |wb, _| wb.agent_chat.active().key.clone());
    assert!(keys[0] != keys[1] && !keys.contains(&own));
    wb.read_with(cx, |wb, _| {
        let session = wb.agent_chat.active();
        assert!(session.turns.len() == 1 && session.available() && session.remote.is_some());
        assert_eq!((session.input.value.as_str(), session.attachments.len()), ("Now a darker one", 1), "the draft waits for the choice");
    });
    run(&wb, "islecode.agents.focus", cx);
    run(&wb, SEVERAL, cx);
    choose(&wb, "Include the Chat So Far", cx);
    go_on(cx);
    let text = dialog(&wb, cx).unwrap();
    assert!(text.contains("The chat so far goes along") && text.contains("This text can hold rows"), "{text}");
    press(&wb, 0, cx);
    request(&wb, 2, cx, |request| assert!(request.prompt.contains("User: Name a color\nAssistant: Teal") && request.prompt.contains("Now a darker one") && !request.prompt.contains(HIDDEN), "{}", request.prompt));
}

#[gpui::test]
fn a_worktree_task_is_read_and_never_written(cx: &mut TestAppContext) {
    let folder = Folder::new("agent-several-task");
    let (wb, cx) = chat(&folder, Provider::Codex, Vec::new(), cx);
    let image: agent_runtime::ImageAttachment = Arc::new(gpui::Image::from_bytes(gpui::ImageFormat::Png, vec![1]));
    wb.update(cx, |wb, _| {
        let session = wb.agent_chat.active_mut();
        session.root = Some(folder.0.join("OzmaBot"));
        session.attachments.push(ContextItem { image: Some(image.clone()), path: None, label: "Clipboard".into(), text: "[image]".into(), roots: Vec::new() });
    });
    draft(&wb, "What does it do?", cx);
    run(&wb, SEVERAL, cx);
    go_on(cx);
    assert!(dialog(&wb, cx).unwrap().contains("They can ask to read the worktree. None of them changes it."));
    press(&wb, 0, cx);
    for at in [0, 1] {
        request(&wb, at, cx, |request| assert!(request.worktree.is_none() && !request.autonomous && request.tools.host.is_empty() && request.images.len() == 1));
    }
    let (event, answer) = asks_to_read("a.rs");
    send(&wb, 0, vec![event], cx);
    assert!(answer.try_recv().is_err() && shown(cx, "agents-several-permission").is_some());
    newest(&wb, cx, |comparison| assert_eq!(comparison.roots, [folder.0.join("OzmaBot")]));
    // Another picture is another draft.
    wb.update(cx, |wb, _| {
        let session = wb.agent_chat.active_mut();
        let before = session.several_draft().unwrap().0;
        session.attachments[0].image = Some(Arc::new(gpui::Image::from_bytes(gpui::ImageFormat::Png, vec![2])));
        assert_ne!(session.several_draft().unwrap().0, before);
    });
}

#[gpui::test]
fn a_changed_draft_or_other_databases_need_another_question(cx: &mut TestAppContext) {
    let folder = Folder::new("agent-several-changed");
    let (wb, cx) = chat(&folder, Provider::Codex, Vec::new(), cx);
    let confirm = |cx: &mut VisualTestContext| {
        draft(&wb, "Name a color", cx);
        run(&wb, SEVERAL, cx);
        go_on(cx);
        assert!(dialog(&wb, cx).is_some());
    };
    confirm(cx);
    draft(&wb, "Something else", cx);
    press(&wb, 0, cx);
    assert!(asked(&wb, cx) == 0 && notice(&wb, cx).contains("draft changed"));
    confirm(cx);
    wb.update(cx, |wb, _| wb.agent_chat.active_mut().sources = vec![source("Shop")]);
    press(&wb, 0, cx);
    assert!(asked(&wb, cx) == 0 && notice(&wb, cx) == DATA_CHANGED);
}

#[gpui::test]
fn requests_without_room_are_refused(cx: &mut TestAppContext) {
    let folder = Folder::new("agent-several-room");
    let (wb, cx) = chat(&folder, Provider::Codex, Vec::new(), cx);
    ask(&wb, "First", cx);
    wb.update(cx, |wb, _| {
        let mut busy = Session::new(Provider::Claude);
        busy.job = Some(Job::new(Provider::Claude, "Running"));
        wb.agent_chat.chats.push(busy);
        assert_eq!(wb.agent_chat.running(), 3);
    });
    run(&wb, "islecode.agents.focus", cx);
    run(&wb, SEVERAL, cx);
    go_on(cx);
    assert!(dialog(&wb, cx).is_none() && asked(&wb, cx) == 2);
    assert_eq!(notice(&wb, cx), "4 requests can run at once, and 3 run now. Stop one, wait for it or choose fewer agents.");
    // The chat counts them too.
    wb.update(cx, |wb, cx| {
        let mut busy = Session::new(Provider::Claude);
        busy.job = Some(Job::new(Provider::Claude, "Running"));
        wb.agent_chat.chats.push(busy);
        assert!(!wb.start_agent_call(Call::default(), cx));
    });
    assert!(notice(&wb, cx).starts_with("Wait for an active job"));
}

#[gpui::test]
fn a_failure_or_a_stop_leaves_the_other_answers(cx: &mut TestAppContext) {
    let folder = Folder::new("agent-several-stop");
    let (wb, cx) = chat(&folder, Provider::Codex, Vec::new(), cx);
    ask(&wb, "Name a color", cx);
    assert_eq!(states(&wb, cx), [works(), works()]);
    send(&wb, 0, says("Te"), cx);
    end(&wb, 0, Err("Codex is not signed in."), cx);
    assert_eq!(states(&wb, cx), [failed("Codex is not signed in."), works()]);
    assert!(shown(cx, "agents-answer-trouble").is_some() && shown(cx, "agents-answer-continue-0").is_none());
    let usage = Usage { input: 10, output: 20, thinking: 0 };
    send(&wb, 1, vec![Event::Text("Ma".into()), Event::Usage(usage), Event::Text("roon".into())], cx);
    end(&wb, 1, Ok(()), cx);
    newest(&wb, cx, |comparison| {
        let answer = &comparison.answers[1];
        assert_eq!((answer.turn.text(), answer.turn.usage), ("Maroon", Some((10, 20))));
        assert!(answer.turn.trail.took().is_some());
    });

    ask(&wb, "Name a city", cx);
    if shown(cx, "agents-answers-tab-1").is_some() {
        click("agents-answers-tab-1", cx);
    }
    click("agents-answer-stop-1", cx);
    end(&wb, 3, Ok(()), cx);
    assert_eq!(states(&wb, cx), [works(), failed("Stopped")]);
    answered(&wb, 2, "Lisbon", cx);
    assert_eq!(states(&wb, cx), [failed(""), failed("Stopped")]);

    ask(&wb, "Name a river", cx);
    click("agents-answers-stop", cx);
    send(&wb, 4, says("Too late"), cx);
    for at in [4, 5] {
        end(&wb, at, Ok(()), cx);
    }
    assert_eq!(states(&wb, cx), [failed("Stopped"), failed("Stopped")]);
    assert_eq!(newest(&wb, cx, |comparison| comparison.answers[0].turn.text().to_owned()), "");
    assert!(shown(cx, "agents-answers-stop").is_none());
}

#[gpui::test]
fn one_answer_lets_all_of_them_read(cx: &mut TestAppContext) {
    if !cfg!(unix) {
        return;
    }
    let folder = Folder::new("agent-several-reads");
    let (wb, cx) = chat(&folder, Provider::Codex, Vec::new(), cx);
    ask(&wb, "What is in it?", cx);
    let ask_for = |at: usize, file: &str, cx: &mut VisualTestContext| {
        let (event, answer) = asks_to_read(file);
        send(&wb, at, vec![event], cx);
        answer
    };
    // Nobody of them writes, whatever is asked.
    let (reply, written) = std::sync::mpsc::channel();
    send(&wb, 0, vec![Event::Approval { step: Step::new(StepKind::Edit, "a.rs"), title: "Edit a.rs".into(), detail: String::new(), read_only: false, reply }], cx);
    assert_eq!(written.try_recv(), Ok(false));
    let first = ask_for(0, "a.rs", cx);
    assert!(shown(cx, "agents-several-permission").is_some() && first.try_recv().is_err());
    newest(&wb, cx, |comparison| assert_eq!(comparison.waiting().map(|(answer, asked)| (answer.provider, asked.title.clone())), Some((Provider::Codex, "Read a.rs".into()))));
    wb.read_with(cx, |wb, _| assert!(wb.agent_badge().unwrap().description.contains("1 waiting")));
    click("agents-several-deny", cx);
    assert_eq!(first.try_recv(), Ok(false));
    let (once, other) = (ask_for(0, "b.rs", cx), ask_for(1, "c.rs", cx));
    click("agents-several-allow", cx);
    assert!(once.try_recv() == Ok(true) && other.try_recv().is_err(), "once is for one question");
    let again = ask_for(0, "d.rs", cx);
    click("agents-several-allow-reads", cx);
    assert_eq!((again.try_recv(), other.try_recv()), (Ok(true), Ok(true)));
    assert!(shown(cx, "agents-several-permission").is_none());
    assert_eq!(ask_for(1, "e.rs", cx).try_recv(), Ok(true), "until they are done");
    newest(&wb, cx, |comparison| {
        let steps: Vec<_> = comparison.answers[0].turn.trail.entries.iter().map(|entry| (entry.step.title.as_str(), entry.step.outcome, entry.step.path.is_some())).collect();
        assert_eq!(steps[..2], [("a.rs", StepOutcome::Denied, false), ("b.rs", StepOutcome::Done, false)]);
    });
    // Another question of the user asks anew, and Escape denies.
    end(&wb, 0, Ok(()), cx);
    end(&wb, 1, Ok(()), cx);
    ask(&wb, "And now?", cx);
    let later = ask_for(2, "f.rs", cx);
    cx.simulate_keystrokes("escape");
    cx.run_until_parked();
    assert_eq!(later.try_recv(), Ok(false));
    let stopped = ask_for(3, "g.rs", cx);
    click("agents-answers-stop", cx);
    assert_eq!(stopped.try_recv(), Ok(false));
    // One yes for the project counts for every agent, also for those that were not asked.
    end(&wb, 2, Err("Stopped"), cx);
    end(&wb, 3, Err("Stopped"), cx);
    ask(&wb, "Once more?", cx);
    let everyone = ask_for(4, "h.rs", cx);
    click("agents-several-allow-everyone", cx);
    assert_eq!(everyone.try_recv(), Ok(true));
    wb.read_with(cx, |wb, _| assert!(AGENTS.iter().all(|agent| wb.agent_project_reads().contains(agent))));
}

#[gpui::test]
fn the_chat_goes_on_from_an_answer_of_its_own_agent(cx: &mut TestAppContext) {
    let folder = Folder::new("agent-several-own");
    let (wb, cx) = chat(&folder, Provider::Codex, vec![done("Name a color", "Teal", None)], cx);
    wb.update(cx, |wb, _| {
        let session = wb.agent_chat.active_mut();
        session.remote = Some("kept".into());
        session.attach("Output".into(), "one error".into(), Vec::new());
    });
    ask(&wb, "Now a darker one", cx);
    send(&wb, 0, vec![Event::Thinking { text: "Hm".into(), tokens: 3 }], cx);
    answered(&wb, 0, "Petrol", cx);
    answered(&wb, 1, "Navy", cx);
    assert!(shown(cx, "agents-several").is_some(), "the chat leads to the answers");
    click("agents-answer-continue-0", cx);
    wb.read_with(cx, |wb, _| {
        let session = wb.agent_chat.active();
        let turn = session.turns.last().unwrap();
        assert!(session.turns.len() == 2 && turn.complete && turn.guest.is_none() && turn.trail.entries.len() == 1);
        assert_eq!((turn.own().as_ref(), turn.text(), turn.sending.sent.len()), ("Now a darker one", "Petrol", 1));
        assert!(session.input.value.is_empty() && session.attachments.is_empty() && session.job.is_none(), "the draft is sent now");
        assert!(session.remote.is_none(), "its provider does not know this turn");
        let next = session.prompt("Lighter", false);
        assert!(next.contains("Teal") && next.contains("Petrol") && !next.contains("Navy"), "{next}");
    });
    assert!(asked(&wb, cx) == 2 && shown(cx, "agents-several").is_none());
    newest(&wb, cx, |comparison| assert!(comparison.continued == Some(0) && comparison.answers[1].turn.text() == "Navy", "the others stay in the tab"));
    assert!(shown(cx, "agents-answer-continued").is_some() && shown(cx, "agents-answer-continue-1").is_none());
    // Only one of them goes on.
    wb.update_in(cx, |wb, window, cx| {
        let id = wb.agent_chat.several[0].id;
        wb.continue_agent_answer(id, 1, window, cx);
        assert_eq!(wb.agent_chat.active().turns.len(), 2);
    });
}

#[gpui::test]
fn the_chat_goes_on_from_the_answer_of_a_guest(cx: &mut TestAppContext) {
    let folder = Folder::new("agent-several-guest");
    let (wb, cx) = chat(&folder, Provider::Codex, vec![done("Name a color", "Teal", None)], cx);
    wb.update(cx, |wb, _| {
        wb.agent_chat.save = true;
        wb.agent_chat.active_mut().remote = Some("kept".into());
    });
    ask(&wb, "Now a darker one", cx);
    answered(&wb, 1, "Navy", cx);
    // The user wrote on, and the chat may work meanwhile.
    draft(&wb, "And a lighter one", cx);
    wb.update(cx, |wb, _| {
        let session = wb.agent_chat.active_mut();
        session.job = Some(Job::new(session.provider, "Running"));
    });
    let go_on_from = |cx: &mut VisualTestContext| {
        wb.update_in(cx, |wb, window, cx| {
            let id = wb.agent_chat.several[0].id;
            wb.continue_agent_answer(id, 0, window, cx);
            assert_eq!(wb.agent_chat.active().turns.len(), 1, "that answer is not there yet");
            wb.continue_agent_answer(id, 1, window, cx);
        });
        cx.run_until_parked();
    };
    go_on_from(cx);
    assert!(shown(cx, "agents-answers-notice").is_some(), "the reason shows in the tab");
    wb.update(cx, |wb, _| {
        assert_eq!(wb.agent_chat.active().turns.len(), 1);
        wb.agent_chat.active_mut().job = None;
        // The message held an answer with rows, and the chat forgot of them with the next draft.
        wb.agent_chat.several[0].databases = vec![review::Database::of(&source("Shop"))];
        assert!(wb.agent_chat.active().databases().is_none());
    });
    go_on_from(cx);
    wb.read_with(cx, |wb, _| {
        let session = wb.agent_chat.active();
        assert_eq!(session.turns.last().unwrap().guest, Some(Guest { provider: Provider::Claude, role: Role::Answer }));
        assert_eq!(session.input.value, "And a lighter one", "another draft stays");
        assert_eq!(session.remote.as_deref(), Some("kept"));
        assert_eq!(session.databases().map(|databases| databases.len()), Some(1), "the next guest is asked about");
        let next = session.prompt("Lighter", false);
        assert!(next.starts_with(GUESTS_SAID) && next.contains("Assistant (Claude Code): Navy") && !next.contains("Teal"), "{next}");
        let stored = format!("islecode.agents.turns.{}", session.key);
        assert!(wb.workspace_storage.lock().unwrap().get(&stored).is_some_and(|text| text.contains("Navy")));
    });
    assert_eq!(states(&wb, cx), [works(), failed("")], "the other one still answers");
}

#[gpui::test]
fn a_shared_chat_hears_of_the_answer_as_of_a_guest_s(cx: &mut TestAppContext) {
    let folder = Folder::new("agent-several-shared");
    let (wb, cx) = chat(&folder, Provider::Codex, vec![done("Name a color", "Teal", None)], cx);
    ask(&wb, "Now a darker one", cx);
    answered(&wb, 0, "Petrol", cx);
    wb.update_in(cx, |wb, window, cx| {
        let session = wb.agent_chat.active_mut();
        session.share(folder.0.join("OzmaBot"));
        session.remote = Some("12345678-1234-1234-1234-123456789abc".into());
        let id = wb.agent_chat.several[0].id;
        wb.continue_agent_answer(id, 0, window, cx);
        let session = wb.agent_chat.active();
        assert!(session.remote.is_some() && session.turns.last().unwrap().guest.is_some_and(|guest| guest.provider == Provider::Codex));
        assert!(session.prompt("Lighter", false).contains("Petrol"));
    });
}

#[gpui::test]
fn a_local_chat_asks_nobody_else(cx: &mut TestAppContext) {
    let folder = Folder::new("agent-several-local");
    let (wb, cx) = chat(&folder, Provider::Local, vec![done("Private", "Answer", None)], cx);
    draft(&wb, "Private too", cx);
    run(&wb, SEVERAL, cx);
    assert!(rows(&wb, cx).is_empty() && notice(&wb, cx).contains("never goes on to another provider"));
    run(&wb, "islecode.agents.manage", cx);
    assert!(!rows(&wb, cx).iter().any(|row| row == "Ask Several Agents..."));
    cx.simulate_keystrokes("escape");
    // A press that comes too late starts nothing either.
    wb.update_in(cx, |wb, window, cx| {
        let choices = [Provider::Codex, Provider::Claude].map(|provider| Choice { provider, model: Model::Chat });
        wb.confirm_several_agents(choices.into(), true, window, cx);
    });
    cx.run_until_parked();
    assert!(dialog(&wb, cx).is_none() && asked(&wb, cx) == 0);
    wb.update(cx, |wb, _| *wb.agent_chat.active_mut() = Session::new(Provider::Codex));
    run(&wb, "islecode.agents.manage", cx);
    assert!(rows(&wb, cx).iter().any(|row| row == "Ask Several Agents..."));
}

#[gpui::test]
fn lost_trust_a_closed_chat_and_a_closed_tab_end_the_requests(cx: &mut TestAppContext) {
    let folder = Folder::new("agent-several-ends");
    let (wb, cx) = chat(&folder, Provider::Codex, vec![done("Name a color", "Teal", None)], cx);
    let workers = |cx: &mut VisualTestContext| newest(&wb, cx, |comparison| comparison.answers.iter().map(|answer| answer.job.as_ref().unwrap().cancel.clone()).collect::<Vec<_>>());
    let ended = |workers: &[Arc<AtomicBool>]| workers.iter().all(|worker| worker.load(Ordering::Acquire));

    // As the trust service does when the user takes the trust back, and as a switch of the project does.
    ask(&wb, "First", cx);
    let first = workers(cx);
    wb.update(cx, |wb, _| wb.cancel_agent_jobs());
    assert!(ended(&first));
    send(&wb, 0, says("Too late"), cx);
    for at in [0, 1] {
        end(&wb, at, Ok(()), cx);
    }
    assert_eq!(states(&wb, cx), [failed("Stopped"), failed("Stopped")]);

    // Without a word from the service the next event tells, here for a folder the message has text of.
    wb.update(cx, |wb, _| {
        let roots = wb.workspace_folders();
        wb.agent_chat.active_mut().attach("Output".into(), "one error".into(), roots);
    });
    ask(&wb, "Second", cx);
    let second = workers(cx);
    let trust = |enabled: bool, cx: &mut VisualTestContext| wb.update(cx, |wb, _| wb.workspace_trust.enabled = enabled);
    trust(true, cx);
    send(&wb, 2, says("Not any more"), cx);
    assert!(second[0].load(Ordering::Acquire) && newest(&wb, cx, |comparison| comparison.answers[0].turn.text().is_empty()));
    // The other one is silent: the clock under it tells.
    cx.executor().advance_clock(std::time::Duration::from_secs(2));
    cx.run_until_parked();
    assert!(second[1].load(Ordering::Acquire));
    trust(false, cx);
    for at in [2, 3] {
        end(&wb, at, Ok(()), cx);
    }

    ask(&wb, "Third", cx);
    answered(&wb, 4, "Petrol", cx);
    let last = newest(&wb, cx, |comparison| comparison.answers[1].job.as_ref().unwrap().cancel.clone());
    run(&wb, "islecode.agents.manage", cx);
    cx.simulate_input("Clear Chat");
    cx.simulate_keystrokes("enter");
    cx.run_until_parked();
    choose(&wb, "Clear Chat", cx);
    assert!(last.load(Ordering::Acquire), "its chat is another one now");
    end(&wb, 5, Ok(()), cx);
    wb.update_in(cx, |wb, window, cx| {
        let id = wb.agent_chat.several.last().unwrap().id;
        wb.continue_agent_answer(id, 0, window, cx);
        assert!(wb.agent_chat.active().turns.is_empty());
    });
    newest(&wb, cx, |comparison| assert!(comparison.notice.as_deref() == Some(CLOSED) && comparison.answers[0].turn.text() == "Petrol"));

    ask(&wb, "Fourth", cx);
    let fourth = workers(cx);
    let count = wb.read_with(cx, |wb, _| wb.agent_chat.several.len());
    run(&wb, "workbench.action.closeActiveEditor", cx);
    assert!(ended(&fourth));
    wb.read_with(cx, |wb, _| assert_eq!(wb.agent_chat.several.len(), count - 1));
    end(&wb, 6, Ok(()), cx);
}

#[gpui::test]
fn the_answers_stand_side_by_side_where_there_is_room(cx: &mut TestAppContext) {
    let folder = Folder::new("agent-several-layout");
    let (wb, cx) = chat(&folder, Provider::Codex, Vec::new(), cx);
    ask(&wb, "Name a color", cx);
    answered(&wb, 0, "Petrol", cx);
    let layout = |width: f32, cx: &mut VisualTestContext| {
        cx.simulate_resize(size(px(width), px(900.)));
        cx.run_until_parked();
        let columns: Vec<_> = (0..2).map(|at| shown(cx, &format!("agents-several-column-{at}"))).collect();
        (columns, shown(cx, "agents-answers-tab-0").is_some())
    };
    let (wide, tabs) = layout(2400., cx);
    let [Some(left), Some(right)] = wide[..] else { panic!("two columns") };
    assert!(!tabs && left.right() <= right.left() && (left.size.width - right.size.width).abs() <= px(1.) && left.size.width >= px(320.));
    let (narrow, tabs) = layout(1000., cx);
    assert!(tabs && narrow[0].is_some() && narrow[1].is_none(), "{narrow:?}");
    click("agents-answers-tab-1", cx);
    assert!(shown(cx, "agents-several-column-1").is_some() && shown(cx, "agents-several-column-0").is_none());
    cx.simulate_keystrokes("left");
    cx.run_until_parked();
    assert!(shown(cx, "agents-answer-continue-0").is_some());
    // A question shows whatever answer is on top.
    if cfg!(unix) {
        let (event, _answer) = asks_to_read("a.rs");
        send(&wb, 1, vec![event], cx);
        assert!(shown(cx, "agents-several-permission").is_some());
    }
}

#[gpui::test]
fn an_event_draws_its_answer_and_only_what_is_in_sight(cx: &mut TestAppContext) {
    let folder = Folder::new("agent-several-drawn");
    let (wb, cx) = chat(&folder, Provider::Codex, Vec::new(), cx);
    ask(&wb, "Name many colors", cx);
    let long: String = (0..400).map(|at| format!("Color {at}\n\n")).collect();
    send(&wb, 0, says(&long), cx);
    let renders = |cx: &mut VisualTestContext| {
        let panel = wb.read_with(cx, |wb, _| wb.part_view_entity(CachedPart::Grid(wb.agent_part())).unwrap().clone());
        panel.read_with(cx, |panel, _| panel.renders)
    };
    let before = renders(cx);
    wb.read_with(cx, |wb, _| wb.agent_chat.drawn.set(0));
    send(&wb, 0, says("One more"), cx);
    let drawn = wb.read_with(cx, |wb, _| wb.agent_chat.drawn.get());
    assert!(drawn > 0 && drawn < 100, "{drawn} rows of more than 400");
    assert_eq!(renders(cx), before, "the chat keeps its frame");
    end(&wb, 0, Ok(()), cx);
    newest(&wb, cx, |comparison| assert_eq!(comparison.answers[0].list.item_count(), 401 + 2));

    // The start of a longer answer stays as it is, and the rest shows on a press.
    send(&wb, 1, says(&"word ".repeat(MAX_INLINE / 4)), cx);
    let rows = |cx: &mut VisualTestContext| newest(&wb, cx, |comparison| comparison.answers[1].list.item_count());
    let first = rows(cx);
    send(&wb, 1, says(&format!("\n\n{long}")), cx);
    assert_eq!(rows(cx), first);
    end(&wb, 1, Ok(()), cx);
    wb.update(cx, |wb, cx| {
        let trail = wb.agent_chat.several[0].answers[1].turn.trail.id;
        wb.show_whole_answer(trail, cx);
        wb.agent_chat.several[0].shown = 1;
    });
    cx.run_until_parked();
    assert_eq!(rows(cx), 401 + 2);
}

#[gpui::test]
fn two_answers_open_as_a_diff(cx: &mut TestAppContext) {
    let folder = Folder::new("agent-several-diff");
    let (wb, cx) = chat(&folder, Provider::Codex, Vec::new(), cx);
    ask(&wb, "Name a color", cx);
    answered(&wb, 0, "Petrol", cx);
    assert!(shown(cx, "agents-answers-diff").is_none(), "one answer has nothing to compare with");
    answered(&wb, 1, "Navy", cx);
    click("agents-answers-diff", cx);
    wb.read_with(cx, |wb, _| {
        let diff = wb.editors.active_diff().expect("a diff");
        assert_eq!(diff.label.as_deref(), Some("Codex ↔ Claude Code"));
        for (side, text) in [(&diff.original, "Petrol"), (&diff.modified, "Navy")] {
            assert_eq!(wb.editors.model(&side.scheme, &side.path).unwrap().document().lines.join("\n"), text);
            assert!(wb.readonly(&side.scheme, &side.path).is_some());
        }
    });
}
