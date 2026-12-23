use super::super::tests::{answer, asked, chat, choose, dialog, done, last, notice, press, rows, says, source};
use crate::workbench::agent_runtime::Source;
use super::*;
use crate::workbench::islands::tests::{Folder, click, run, shown};
use gpui::{Entity, TestAppContext, VisualTestContext};

const APPROVED: &str = "Fine.\nVerdict: approved";
const CHANGES: &str = "One bug.\nVerdict: changes needed";

/// Starts up to `limit` rounds with Claude Code.
fn start(wb: &Entity<Workbench>, limit: u8, cx: &mut VisualTestContext) {
    run(wb, "islecode.agents.untilApproved", cx);
    choose(wb, "Claude Code", cx);
    // The last reviewer has its model already.
    if rows(wb, cx)[0] == "CLI Default" {
        choose(wb, "CLI Default", cx);
    }
    choose(wb, &format!("Up to {limit} Rounds"), cx);
}

fn runs(wb: &Entity<Workbench>, cx: &mut VisualTestContext) -> bool {
    wb.read_with(cx, |wb, _| wb.agent_chat.active().rounds.is_some())
}

/// Who works now, and whether it reviews.
fn works(wb: &Entity<Workbench>, cx: &mut VisualTestContext) -> (Provider, bool) {
    let provider = last(wb, cx, |request| request.provider);
    (provider, wb.read_with(cx, |wb, _| wb.agent_chat.active().turns.last().unwrap().reviews()))
}

const REVIEWS: (Provider, bool) = (Provider::Claude, true);
const WRITES: (Provider, bool) = (Provider::Codex, false);

#[gpui::test]
fn the_rounds_go_on_until_the_reviewer_approves(cx: &mut TestAppContext) {
    let folder = Folder::new("agent-rounds");
    let (wb, cx) = chat(&folder, Provider::Codex, Vec::new(), cx);
    run(&wb, "islecode.agents.untilApproved", cx);
    assert!(rows(&wb, cx).is_empty() && notice(&wb, cx).starts_with("Write a request first"));
    wb.update(cx, |wb, _| wb.agent_chat.active_mut().input.set_value("Write a parser".into()));
    start(&wb, 3, cx);
    let text = dialog(&wb, cx).expect("a confirmation");
    assert!(text.contains("Start Up to 3 Rounds of Review?") && text.contains("At most 6 requests"), "{text}");
    press(&wb, 1, cx);
    assert!(asked(&wb, cx) == 0 && !runs(&wb, cx), "nothing without the confirmation");
    start(&wb, 3, cx);
    press(&wb, 0, cx);
    assert_eq!((asked(&wb, cx), works(&wb, cx)), (1, WRITES));
    answer(&wb, says("First version"), Ok(()), cx);
    assert_eq!((asked(&wb, cx), works(&wb, cx)), (2, REVIEWS));
    assert!(shown(cx, "agents-rounds").is_some());
    wb.update(cx, |wb, _| wb.agent_chat.active_mut().input.set_value("Typed meanwhile".into()));
    answer(&wb, says(CHANGES), Ok(()), cx);
    assert_eq!((asked(&wb, cx), works(&wb, cx)), (3, WRITES));
    assert!(last(&wb, cx, |request| request.prompt.contains("One bug.") && !request.autonomous));
    answer(&wb, says("Second version"), Ok(()), cx);
    last(&wb, cx, |request| {
        for part in ["User's Request\nWrite a parser", "Message This Answer Is To\nFix what the review", "One bug.", "Answer From Codex\nSecond version"] {
            assert!(request.prompt.contains(part), "{part}: {}", request.prompt);
        }
    });
    answer(&wb, says(APPROVED), Ok(()), cx);
    assert_eq!(asked(&wb, cx), 4);
    assert_eq!(notice(&wb, cx), "Claude Code approved after 2 reviews.");
    assert!(!runs(&wb, cx) && shown(cx, "agents-rounds").is_none());
    wb.read_with(cx, |wb, _| {
        let session = wb.agent_chat.active();
        assert_eq!((session.turns.len(), session.input.value.as_str()), (4, "Typed meanwhile"));
        assert_eq!(session.turns[3].own().as_ref(), "Review this answer · 2 of 3");
    });
}

#[gpui::test]
fn the_limit_an_error_and_a_stop_end_the_rounds(cx: &mut TestAppContext) {
    let folder = Folder::new("agent-rounds-end");
    let (wb, cx) = chat(&folder, Provider::Codex, Vec::new(), cx);
    let begin = |cx: &mut VisualTestContext| {
        wb.update(cx, |wb, _| {
            let session = wb.agent_chat.active_mut();
            session.turns = vec![done("Write it", "First version", None)];
            session.notice = None;
        });
        start(&wb, 2, cx);
        assert!(dialog(&wb, cx).unwrap().contains("At most 3 requests"));
        press(&wb, 0, cx);
        assert_eq!(works(&wb, cx), REVIEWS, "the last answer is reviewed at once");
        asked(&wb, cx)
    };
    let first = begin(cx);
    answer(&wb, says(CHANGES), Ok(()), cx);
    answer(&wb, says("Second version"), Ok(()), cx);
    answer(&wb, says(CHANGES), Ok(()), cx);
    assert!(asked(&wb, cx) == first + 2 && !runs(&wb, cx));
    assert!(notice(&wb, cx).contains("ended after 2 reviews without an approval"));

    let first = begin(cx);
    answer(&wb, says("Half"), Err("The limit of this account is reached."), cx);
    assert!(asked(&wb, cx) == first && !runs(&wb, cx));
    assert_eq!(notice(&wb, cx), "Review Until Approved ended: The limit of this account is reached.");

    let first = begin(cx);
    click("agents-rounds-stop", cx);
    answer(&wb, says(CHANGES), Ok(()), cx);
    assert!(asked(&wb, cx) == first && !runs(&wb, cx), "a late answer starts nothing");

    // Stop while the next message is made, when no request runs.
    let first = begin(cx);
    wb.update(cx, |wb, cx| {
        let session = wb.agent_chat.active();
        let (key, worker) = (session.key.clone(), session.job.as_ref().unwrap().cancel.clone());
        wb.agent_message(&key, &worker, Message::Event(Event::Text(CHANGES.into())), cx);
        wb.agent_message(&key, &worker, Message::Done(Ok(None)), cx);
        assert!(wb.agent_chat.active().loading && wb.agent_chat.active().rounds.is_some());
        wb.stop_agent_rounds(cx);
    });
    cx.run_until_parked();
    assert!(asked(&wb, cx) == first && !runs(&wb, cx));
    assert!(wb.read_with(cx, |wb, _| wb.agent_chat.active().available()));

    // Untrusted or switched, the project ends them too.
    let first = begin(cx);
    wb.update(cx, |wb, _| wb.cancel_agent_jobs());
    answer(&wb, says(CHANGES), Ok(()), cx);
    assert!(asked(&wb, cx) == first && !runs(&wb, cx));
}

#[gpui::test]
fn a_missing_verdict_counts_once_and_a_fix_without_a_change_ends_it(cx: &mut TestAppContext) {
    let folder = Folder::new("agent-rounds-verdict");
    let (wb, cx) = chat(&folder, Provider::Codex, vec![done("Write it", "First version", None)], cx);
    start(&wb, 5, cx);
    press(&wb, 0, cx);
    answer(&wb, says("I like most of it."), Ok(()), cx);
    assert_eq!(works(&wb, cx), WRITES, "once it means changes");
    answer(&wb, says("Second version"), Ok(()), cx);
    answer(&wb, says("Still most of it."), Ok(()), cx);
    assert!(!runs(&wb, cx) && notice(&wb, cx).contains("no verdict twice"));
    for same in ["Second version", "The review is wrong, because the test has it.\nFix: nothing changed"] {
        wb.update(cx, |wb, _| wb.agent_chat.active_mut().turns = vec![done("Write it", "Second version", None)]);
        start(&wb, 5, cx);
        press(&wb, 0, cx);
        answer(&wb, says(CHANGES), Ok(()), cx);
        let count = asked(&wb, cx);
        answer(&wb, says(same), Ok(()), cx);
        assert!(asked(&wb, cx) == count && notice(&wb, cx).contains("changed nothing"), "{same}");
    }
}

#[gpui::test]
fn the_rounds_stay_with_their_chat_and_with_what_was_agreed(cx: &mut TestAppContext) {
    let folder = Folder::new("agent-rounds-chat");
    let (wb, cx) = chat(&folder, Provider::Codex, vec![done("Write it", "First version", None)], cx);
    // The draft changed between the question and the answer to it.
    start(&wb, 2, cx);
    wb.update(cx, |wb, _| wb.agent_chat.active_mut().input.set_value("Something else".into()));
    press(&wb, 0, cx);
    assert!(asked(&wb, cx) == 0 && notice(&wb, cx).contains("changed"));
    wb.update(cx, |wb, _| wb.agent_chat.active_mut().input.set_value(String::new()));
    start(&wb, 2, cx);
    press(&wb, 0, cx);
    let key = wb.update(cx, |wb, _| {
        let key = wb.agent_chat.active().key.clone();
        wb.agent_chat.add(Provider::Codex);
        key
    });
    answer(&wb, says(CHANGES), Ok(()), cx);
    wb.read_with(cx, |wb, _| {
        assert!(wb.agent_chat.active().turns.is_empty());
        assert_eq!(wb.agent_chat.find(&key).unwrap().turns.len(), 3, "it goes on out of sight");
    });
}

#[gpui::test]
fn the_consent_holds_for_the_databases_it_named(cx: &mut TestAppContext) {
    let folder = Folder::new("agent-rounds-consent");
    let (wb, cx) = chat(&folder, Provider::Codex, Vec::new(), cx);
    // Another database of the same name is another one.
    let twin = Source { id: "another".into(), ..source("Shop") };
    for (agreed, later) in [(None, source("Shop")), (Some(source("Shop")), twin)] {
        wb.update(cx, |wb, _| {
            let session = wb.agent_chat.active_mut();
            (session.turns, session.held) = (vec![done("Write it", "First version", None)], Vec::new());
            session.sources = agreed.clone().into_iter().collect();
        });
        start(&wb, 5, cx);
        assert_eq!(dialog(&wb, cx).unwrap().contains("rows and names from Shop"), agreed.is_some());
        press(&wb, 0, cx);
        answer(&wb, says(CHANGES), Ok(()), cx);
        assert_eq!(works(&wb, cx), WRITES);
        // Past every check of the panel, as a slip elsewhere would.
        wb.update(cx, |wb, _| wb.agent_chat.active_mut().sources = vec![later]);
        let count = asked(&wb, cx);
        answer(&wb, says("Second version"), Ok(()), cx);
        assert!(asked(&wb, cx) == count && !runs(&wb, cx));
        assert!(notice(&wb, cx).contains("rows from Shop now, which you did not agree to share"), "{}", notice(&wb, cx));
    }
    // What the user did agree to goes on.
    wb.update(cx, |wb, _| {
        let session = wb.agent_chat.active_mut();
        (session.turns, session.held, session.sources) = (vec![done("Write it", "First version", None)], Vec::new(), vec![source("Shop")]);
    });
    start(&wb, 2, cx);
    press(&wb, 0, cx);
    answer(&wb, says(CHANGES), Ok(()), cx);
    answer(&wb, says("Second version"), Ok(()), cx);
    assert_eq!(works(&wb, cx), REVIEWS);
    answer(&wb, says(APPROVED), Ok(()), cx);
    assert!(notice(&wb, cx).contains("approved"));
}

#[gpui::test]
fn sources_stay_as_they_are_while_rounds_run_or_the_chat_loads(cx: &mut TestAppContext) {
    let folder = Folder::new("agent-rounds-sources");
    let (wb, cx) = chat(&folder, Provider::Codex, vec![done("Write it", "First version", None)], cx);
    wb.update(cx, |wb, _| wb.agent_chat.active_mut().sources = vec![source("Shop")]);
    start(&wb, 2, cx);
    press(&wb, 0, cx);
    let refused = |reason: &str, wb: &mut Workbench| {
        let twin = Source { id: "another".into(), ..source("Shop") };
        let changes: [&dyn Fn(&mut Workbench); 3] = [&|wb| wb.attach_agent_source(source("Stock")), &|wb| wb.attach_agent_source(twin.clone()), &|wb| wb.remove_agent_source("id-Shop")];
        for change in changes {
            wb.agent_chat.active_mut().notice = None;
            change(wb);
            let session = wb.agent_chat.active();
            assert!(session.notice.as_deref().is_some_and(|notice| notice.starts_with(reason)), "{:?}", session.notice);
            assert_eq!(session.sources.iter().map(|source| source.id.as_str()).collect::<Vec<_>>(), ["id-Shop"]);
        }
    };
    wb.update(cx, |wb, _| refused("Stop Review Until Approved", wb));
    // Between two requests no job runs, and the next message is being made.
    wb.update(cx, |wb, cx| {
        let session = wb.agent_chat.active();
        let (key, worker) = (session.key.clone(), session.job.as_ref().unwrap().cancel.clone());
        wb.agent_message(&key, &worker, Message::Event(Event::Text(CHANGES.into())), cx);
        wb.agent_message(&key, &worker, Message::Done(Ok(None)), cx);
        assert!(wb.agent_chat.active().job.is_none() && wb.agent_chat.active().loading);
        refused("Stop Review Until Approved", wb);
        wb.stop_agent_rounds(cx);
        assert!(wb.agent_chat.active().loading, "the message is still on its way");
        refused("Wait until this chat is ready", wb);
    });
    cx.run_until_parked();
    wb.update(cx, |wb, _| {
        wb.attach_agent_source(source("Stock"));
        assert_eq!(wb.agent_chat.active().sources.len(), 2, "free again");
    });
}

#[cfg(unix)]
#[gpui::test]
fn a_task_runs_autonomously_only_after_its_own_question(cx: &mut TestAppContext) {
    use crate::workbench::agent_runtime::Step as Work;
    let folder = Folder::new("agent-rounds-task");
    let (wb, cx) = chat(&folder, Provider::Codex, vec![done("Write it", "First version", None)], cx);
    wb.update(cx, |wb, _| wb.agent_chat.active_mut().root = Some(folder.0.join("OzmaBot")));
    for autonomous in [false, true] {
        start(&wb, 2, cx);
        press(&wb, usize::from(autonomous), cx);
        if autonomous {
            assert!(dialog(&wb, cx).unwrap().contains("without further approval") && works(&wb, cx) == WRITES);
            press(&wb, 0, cx);
        }
        assert_eq!(works(&wb, cx), REVIEWS);
        assert!(!last(&wb, cx, |request| request.autonomous), "a reviewer never is");
        answer(&wb, says(CHANGES), Ok(()), cx);
        assert_eq!((works(&wb, cx), last(&wb, cx, |request| request.autonomous)), (WRITES, autonomous));
        let edit = vec![Event::Step(Work::new(StepKind::Edit, "a.rs")), Event::Text("Fixed".into())];
        answer(&wb, edit, Ok(()), cx);
        assert_eq!(works(&wb, cx), REVIEWS, "files changed");
        answer(&wb, says(CHANGES), Ok(()), cx);
        // The last fix leaves the files alone.
        assert!(!runs(&wb, cx));
        start(&wb, 5, cx);
        press(&wb, 0, cx);
        answer(&wb, says(CHANGES), Ok(()), cx);
        answer(&wb, says("The review is wrong"), Ok(()), cx);
        assert!(!runs(&wb, cx) && notice(&wb, cx).contains("changed nothing"));
    }
}
