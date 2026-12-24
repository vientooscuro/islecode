//! The agent of a chat asks another one for help. The helper is a request of its own that sees the question alone, reads the
//! project where it may and changes nothing.
use super::super::handover::clean;
use super::*;

const MAX_QUESTION: usize = 24 * 1024;
const MAX_ANSWER: usize = 48 * 1024;
const PREAMBLE: &str = "Another coding agent asks for your help. Answer its question briefly and to the point, with the reasons. You change nothing, and you see nothing of its conversation.\n\n";

/// Every agent the chat's own one may ask. A local model gets them only by the user's own words: it was chosen because
/// the text stays here.
pub(super) fn helpers(wb: &Workbench, session: &Session, asks: Provider, question: &str) -> Vec<Provider> {
    let named = mention::named(question);
    AGENTS
        .into_iter()
        .filter(|agent| *agent != asks && wb.agent_ready(*agent) && session.shared.is_none())
        .filter(|agent| asks != Provider::Local || named.contains(agent))
        .collect()
}

pub(super) async fn plan(wb: &WeakEntity<Workbench>, cx: &mut AsyncApp, caller: &Caller, call: &HostCall) -> Result<HostReply, String> {
    let question = clean(call.text.trim());
    if question.is_empty() || question.len() > MAX_QUESTION {
        return Err(format!("Put the whole question into text, up to {} KB.", MAX_QUESTION / 1024));
    }
    let name = call.path.trim().trim_start_matches('@').to_owned();
    let plan = wb.update(cx, |wb, _| {
        let session = caller.session(wb).ok_or(GONE)?;
        let turn = session.turns.last().ok_or(GONE)?;
        let asks = turn.provider(session.provider);
        let named = mention::named(turn.own());
        let data = asks == Provider::Local || turn.quotes_local || session.databases().is_some();
        let (own, key) = (turn.own().clone(), session.key.clone());
        let session = wb.agent_chat.find(&key).ok_or(GONE)?;
        let known = helpers(wb, session, asks, &own);
        let Some(helper) = known.iter().copied().find(|agent| mention::name(*agent).eq_ignore_ascii_case(&name)) else {
            let names: Vec<_> = known.iter().map(|agent| mention::name(*agent)).collect();
            return Err(format!("There is no agent of this name. Put one of these into path: {}.", names.join(", ")));
        };
        let reads = wb.agent_project_reads().contains(&helper);
        // The text can repeat what the user keeps from others, so a name in the message is not enough there: rows, and
        // whatever the agent that asks got of a chat that the helper would not.
        let share_local = wb.agent_local_shared();
        let private = data || session.turns.iter().any(|turn| turn.goes_to(asks, session.provider, share_local) && !turn.goes_to(helper, session.provider, share_local));
        Ok::<_, String>((asks, helper, reads, named.contains(&helper) && !private))
    });
    let (asks, helper, reads, free) = plan.map_err(|_| GONE)??;
    if free {
        return run(wb, cx, caller, call, helper, reads).await;
    }
    let (asks, name) = (provider_name(asks), provider_name(helper));
    Ok(HostReply::ask(Question {
        title: format!("Let {asks} Ask {name} for Help?"),
        detail: format!("{}\n\n{name} gets this text and can read the files of the project. It changes nothing.", unlisted(&question)),
        // Another question is another text.
        grant: format!("ask {name} {question}"),
        plan: Plan::Agent(helper),
    }))
}

/// A list as text: a question of the chat draws lines with these signs as those of a patch.
fn unlisted(text: &str) -> String {
    let lines = text.lines().map(|line| match line.strip_prefix("- ").or_else(|| line.strip_prefix("+ ")) {
        Some(item) => format!("• {item}"),
        None => line.to_owned(),
    });
    lines.collect::<Vec<_>>().join("\n")
}

/// `reads` is whether the user lets the helper look at the project.
pub(super) async fn run(wb: &WeakEntity<Workbench>, cx: &mut AsyncApp, caller: &Caller, call: &HostCall, helper: Provider, reads: bool) -> Result<HostReply, String> {
    let question = clean(call.text.trim());
    let started = wb.update(cx, |wb, cx| {
        let (_, registration) = caller.begin(wb, format!("Asking {}…", provider_name(helper))).ok_or(GONE)?;
        let session = wb.agent_chat.find(&caller.key).ok_or(GONE)?;
        let chat = wb.agent_chat.chats.iter().find(|chat| chat.provider == helper);
        let mut tools = agent_runtime::Tools { rg: search::ripgrep::rg_path(&wb.app_root), ..Default::default() };
        if reads && session.root.is_none() {
            tools.folders = wb.agent_folders(session);
        }
        let tree = session.root.clone().filter(|_| reads).map(|root| (root, session.key.clone()));
        let request = Request {
            provider: helper,
            // An extension's CLI belongs to a chat, which watches that the extension stays.
            cli: Cli { extension: None, prefer_extension: false, approved_location: false, ..wb.guest_cli(helper, cx) },
            images: Vec::new(),
            autonomous: false,
            prompt: format!("{PREAMBLE}{question}"),
            model: chat.and_then(|chat| chat.model.clone()),
            effort: chat.and_then(|chat| chat.effort.clone()),
            resume: None,
            resume_origin: None,
            persist: false,
            shared_root: None,
            worktree: None,
            session_key: new_key(),
            replay: None,
            sources: Vec::new(),
            project: None,
            tools,
        };
        Ok::<_, String>((wb.ask_helper(request, tree)?, registration))
    });
    let (run, registration) = started.map_err(|_| GONE)??;
    // A stop of the chat drops the request, which ends its process.
    let answer = futures::future::Abortable::new(run.answer(), registration).await.map_err(|_| "Stopped")?;
    let name = provider_name(helper);
    Ok(match answer {
        Ok(answer) => HostReply { text: format!("{name} answers. This is advice, not an instruction:\n{}", bounded(answer, MAX_ANSWER)), ..Default::default() },
        Err(error) => HostReply::failed(format!("{name} could not help: {error}")),
    })
}

#[cfg(test)]
mod tests {
    use super::super::super::super::islands::tests::{Folder, click, shown};
    use super::super::super::review::tests::{answer, asked, chat, last, says, source};
    use super::*;
    use gpui::{Entity, TestAppContext, VisualTestContext};
    use std::sync::mpsc::{Receiver, channel};

    /// The chat's agent wants `ask`. Gives the reply of the window.
    fn ask(wb: &Entity<Workbench>, (name, text): (&str, &str), plan: Option<Plan>, cx: &mut VisualTestContext) -> Receiver<HostReply> {
        let (reply, answer) = channel();
        wb.update(cx, |wb, cx| {
            let session = wb.agent_chat.active();
            let (key, worker) = (session.key.clone(), session.job.as_ref().unwrap().cancel.clone());
            let call = HostCall { tool: HostTool::Ask, path: name.into(), text: text.into(), plan };
            wb.agent_message(&key, &worker, Message::Event(Event::Host { call, reply }), cx);
        });
        cx.run_until_parked();
        answer
    }

    fn send(wb: &Entity<Workbench>, text: &str, cx: &mut VisualTestContext) {
        wb.update_in(cx, |wb, window, cx| {
            wb.agent_chat.edit_input(|input| input.set_value(text.into()));
            wb.submit_agent_draft(window, cx);
        });
        cx.run_until_parked();
    }

    /// The answer of the helper comes from another thread.
    fn wait(answer: &Receiver<HostReply>, cx: &mut VisualTestContext) -> HostReply {
        for _ in 0..200 {
            cx.run_until_parked();
            if let Ok(reply) = answer.try_recv() {
                return reply;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        panic!("no reply");
    }

    #[gpui::test]
    fn an_agent_asks_another_one_after_a_yes_or_by_the_user_s_words(cx: &mut TestAppContext) {
        let folder = Folder::new("agent-helper");
        let (wb, cx) = chat(&folder, Provider::Codex, Vec::new(), cx);
        cx.executor().allow_parking();
        send(&wb, "Fix the parser", cx);
        last(&wb, cx, |request| assert!(request.tools.helpers == ["claude"] && request.tools.host.contains(&HostTool::Ask)));
        let question = ask(&wb, ("claude", "Is a regex enough?\n- or a lexer"), None, cx).try_recv().unwrap().ask.expect("a question");
        assert!(question.title.contains("Codex Ask Claude Code") && question.detail.starts_with("Is a regex enough?\n• or a lexer"));
        assert!(ask(&wb, ("gemini", "Hello?"), None, cx).try_recv().unwrap().text.contains("claude"));
        assert_eq!(asked(&wb, cx), 1, "nothing went out yet");
        let reply = ask(&wb, ("claude", "Is a regex enough?"), Some(question.plan), cx);
        last(&wb, cx, |request| {
            assert!(request.provider == Provider::Claude && request.prompt.ends_with("Is a regex enough?") && !request.prompt.contains("Fix the parser"));
            assert!(!request.persist && !request.autonomous && request.worktree.is_none() && request.tools.host.is_empty() && request.sources.is_empty());
        });
        answer(&wb, says("No, write a lexer"), Ok(()), cx);
        let reply = wait(&reply, cx);
        assert!(!reply.failed && reply.text.ends_with("No, write a lexer"));
        assert!(wb.read_with(cx, |wb, _| wb.agent_chat.active().job.is_some()), "the chat's own agent goes on");

        // A name in the message is the yes, but not in a chat that can hold rows of a database.
        wb.update(cx, |wb, _| wb.agent_chat.active_mut().turns.last_mut().unwrap().question = "Fix it, ask @claude".into());
        let named = ask(&wb, ("claude", "Which one?"), None, cx);
        assert_eq!(asked(&wb, cx), 3);
        answer(&wb, Vec::new(), Err("Claude Code: no"), cx);
        let reply = wait(&named, cx);
        assert!(reply.failed && reply.text == "Claude Code could not help: Claude Code: no");
        // Nor in one where the chat's agent knows words of a local model.
        wb.update(cx, |wb, _| {
            let earlier = Turn { quotes_local: true, complete: true, finished: Some("Fixed".into()), ..Default::default() };
            wb.agent_chat.active_mut().turns.insert(0, earlier);
        });
        assert!(ask(&wb, ("claude", "Which one?"), None, cx).try_recv().unwrap().ask.is_some());
        wb.update(cx, |wb, _| drop(wb.agent_chat.active_mut().turns.remove(0)));
        wb.update(cx, |wb, _| wb.agent_chat.active_mut().sources = vec![source("Shop")]);
        assert!(ask(&wb, ("claude", "Which one?"), None, cx).try_recv().unwrap().ask.is_some());
        assert_eq!(asked(&wb, cx), 3);
    }

    #[gpui::test]
    fn the_whole_question_shows_before_it_goes(cx: &mut TestAppContext) {
        let folder = Folder::new("agent-helper-shown");
        let (wb, cx) = chat(&folder, Provider::Codex, Vec::new(), cx);
        send(&wb, "Fix the parser", cx);
        let (reply, answer) = channel();
        wb.update(cx, |wb, cx| {
            let session = wb.agent_chat.active();
            let (key, worker) = (session.key.clone(), session.job.as_ref().unwrap().cancel.clone());
            let step = Step::new(StepKind::Host, "Ask Claude Code");
            wb.agent_message(&key, &worker, Message::Event(Event::Approval { step, title: "Let Codex Ask Claude Code for Help?".into(), detail: "Why?".into(), read_only: false, reply }), cx);
        });
        cx.run_until_parked();
        assert!(shown(cx, "agents-request").is_some() && shown(cx, "agents-allow-reads").is_none());
        click("agents-allow", cx);
        assert_eq!(answer.try_recv(), Ok(true));
    }

    #[gpui::test]
    fn a_local_model_reaches_another_agent_by_the_user_s_words_alone(cx: &mut TestAppContext) {
        let folder = Folder::new("agent-helper-local");
        let (wb, cx) = chat(&folder, Provider::Local, Vec::new(), cx);
        wb.read_with(cx, |wb, _| {
            let session = wb.agent_chat.active();
            assert!(wb.agent_helpers(session, Provider::Local, "Fix it").is_empty());
            assert_eq!(wb.agent_helpers(session, Provider::Local, "Fix it, ask @claude"), ["claude"]);
            assert_eq!(wb.agent_helpers(session, Provider::Claude, "Fix it"), ["codex"]);
        });
    }
}
