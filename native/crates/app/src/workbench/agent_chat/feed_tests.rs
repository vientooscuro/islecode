use super::super::islands::tests::{Folder, click, run, shown, window};
use super::agent_runtime::{Finished, Generation, Model, Step, StepKind, StepOutcome, Usage};
use super::feed::Fold;
use super::*;
use gpui::{Entity, TestAppContext, VisualTestContext};

type Worker = (String, Arc<AtomicBool>);

fn working(wb: &Entity<Workbench>, cx: &mut VisualTestContext) -> Worker {
    let worker = wb.update(cx, |wb, _| {
        let session = wb.agent_chat.active_mut();
        session.turns.push(Turn {
            question: "Fix it\n\nEditor · a.rs\nsecret".into(),
            sending: message::Sending { own: Some("Fix it".into()), ..Default::default() },
            ..Default::default()
        });
        let job = Job::new(session.provider, "Running");
        let worker = job.cancel.clone();
        session.job = Some(job);
        let key = session.key.clone();
        wb.agent_chat.reset_view();
        (key, worker)
    });
    cx.run_until_parked();
    worker
}

fn send(wb: &Entity<Workbench>, worker: &Worker, event: Event, cx: &mut VisualTestContext) {
    wb.update(cx, |wb, cx| wb.agent_message(&worker.0, &worker.1, Message::Event(event), cx));
    cx.run_until_parked();
}

fn thinking(text: &str, tokens: u64) -> Event {
    Event::Thinking { text: text.into(), tokens }
}

#[gpui::test]
fn a_turn_shows_its_work_while_it_goes_on_and_folds_it_at_the_end(cx: &mut TestAppContext) {
    let folder = Folder::new("agent-feed");
    let (wb, cx) = window(&folder, "islands", cx);
    run(&wb, "islecode.agents.focus", cx);
    run(&wb, "workbench.action.positionPanelRight", cx);
    let worker = working(&wb, cx);
    send(&wb, &worker, Event::Round, cx);
    send(&wb, &worker, thinking("", 50), cx);
    assert!(shown(cx, "agents-status").is_some());
    assert!(shown(cx, "agents-thinking").is_none() && shown(cx, "agents-group-0-0").is_none(), "the status line says that it thinks");
    send(&wb, &worker, thinking("**Looking** at it", 50), cx);
    assert!(shown(cx, "agents-thinking").is_some());
    send(&wb, &worker, Event::Step(Step::new(StepKind::Shell, "cargo test").detail("cargo test")), cx);
    assert!(shown(cx, "agents-thinking").is_none(), "a thought that ended folds");
    assert!(shown(cx, "agents-group-0-0").is_some() && shown(cx, "agents-group-0-1").is_some());
    let end = Finished {
        outcome: StepOutcome::Failed,
        note: "Exit 1".into(),
        output: "boom".into(),
    };
    send(&wb, &worker, Event::StepDone(end), cx);
    // Markdown shows before the answer is whole, also where a block is still open.
    for part in ["## Done\n\n| a | b |\n|--|--|\n| 1 | 2 |\n\n```rust\nfn main", "() {}\n```"] {
        send(&wb, &worker, Event::Text(part.into()), cx);
    }
    let usage = Usage {
        input: 10,
        output: 20,
        thinking: 5,
    };
    send(&wb, &worker, Event::Usage(usage), cx);
    wb.update(cx, |wb, cx| wb.agent_message(&worker.0, &worker.1, Message::Done(Ok(None)), cx));
    cx.run_until_parked();
    assert!(shown(cx, "agents-status").is_none());
    assert!(shown(cx, "agents-trail-0").is_some() && shown(cx, "agents-group-0-1").is_none(), "the work is one line");
    click("agents-trail-0", cx);
    click("agents-group-0-1", cx);
    wb.read_with(cx, |wb, _| {
        let turn = &wb.agent_chat.active().turns[0];
        assert_eq!((turn.usage, turn.thinking), (Some((10, 20)), 5));
        assert_eq!(wb.agent_chat.folds.get(&(turn.trail.id, Fold::Trail)), Some(&true));
        assert_eq!(wb.agent_chat.folds.get(&(turn.trail.id, Fold::Group(1))), Some(&true));
        assert!(turn.trail.text().contains("Exit 1 · Failed\ncargo test\nboom"));
    });
    click("agents-answer-0", cx);
    wb.read_with(cx, |wb, _| assert!(wb.agent_chat.active().detail.as_ref().is_some_and(|detail| detail.blocks.is_some())));
}

#[gpui::test]
fn only_the_words_of_a_message_show_and_all_of_it_goes_into_the_history(cx: &mut TestAppContext) {
    let folder = Folder::new("agent-typed");
    let (wb, cx) = window(&folder, "islands", cx);
    wb.update(cx, |wb, _| {
        let session = wb.agent_chat.active_mut();
        session.input.set_value("Explain".into());
        session.attach("Problems".into(), "one error".into(), Vec::new());
        assert_eq!(session.question().unwrap(), "Explain\n\nProblems\none error");
    });
    let worker = working(&wb, cx);
    wb.update(cx, |wb, cx| {
        wb.agent_message(&worker.0, &worker.1, Message::Event(Event::Text("ok".into())), cx);
        wb.agent_message(&worker.0, &worker.1, Message::Done(Ok(None)), cx);
        assert!(wb.agent_chat.active().replay("next", Provider::Codex, false).contains("secret"));
    });
}

#[gpui::test]
fn the_model_menu_hangs_from_its_button_and_sets_the_effort(cx: &mut TestAppContext) {
    let folder = Folder::new("agent-models");
    let (wb, cx) = window(&folder, "islands", cx);
    run(&wb, "islecode.agents.focus", cx);
    let model = |id: &str, efforts: &[&str]| Model {
        id: id.into(),
        name: id.to_uppercase(),
        description: "What it is for".into(),
        generation: Generation::Latest,
        efforts: efforts.iter().map(|effort| (*effort).to_owned()).collect(),
        variants: Vec::new(),
    };
    wb.update(cx, |wb, cx| {
        let models = vec![model("wide", &["low", "high", "max"]), model("narrow", &["low"])];
        wb.agent_chat.models[Provider::Codex as usize] = Some((wb.agent_cli(cx), models));
        assert_eq!(wb.agent_efforts(), ["low"], "the CLI's own choice can be either");
        wb.change_agent_model(Some("wide".into()));
        cx.notify();
    });
    cx.run_until_parked();
    let button = shown(cx, "agents-model").unwrap();
    click("agents-model", cx);
    let menu = shown(cx, "popover").unwrap();
    let gap = if menu.top() >= button.bottom() { menu.top() - button.bottom() } else { button.top() - menu.bottom() };
    assert!(gap >= px(0.) && gap <= px(12.), "{gap:?} between the button and its menu");
    assert!(menu.left() <= button.left() && menu.right() >= button.left(), "it hangs from the button");
    click("agents-effort-3", cx);
    wb.read_with(cx, |wb, _| {
        assert_eq!(wb.agent_chat.active().effort.as_deref(), Some("max"));
        assert!(wb.quick_inputs.current().is_some(), "a model can still follow");
    });
    click("popover-row-2", cx);
    wb.read_with(cx, |wb, _| {
        let session = wb.agent_chat.active();
        assert_eq!((session.model.as_deref(), session.effort.as_deref()), (Some("narrow"), None), "a level the model does not take is dropped");
        assert!(wb.quick_inputs.current().is_none());
    });
}

#[gpui::test]
fn a_cursor_model_and_its_effort_choose_an_id_of_the_list(cx: &mut TestAppContext) {
    let folder = Folder::new("agent-cursor-models");
    let (wb, cx) = window(&folder, "islands", cx);
    run(&wb, "islecode.agents.focus", cx);
    wb.update(cx, |wb, cx| {
        wb.agent_chat.found = Some(agent_runtime::Found { installed: vec![Provider::Cursor], servers: Vec::new() });
        wb.select_agent_provider(Provider::Cursor);
        cx.notify();
    });
    cx.run_until_parked();
    let model = |id: &str, name: &str, levels: &[(&str, &str)]| Model {
        id: id.into(),
        name: name.into(),
        description: String::new(),
        generation: Generation::Latest,
        efforts: levels.iter().map(|(level, _)| (*level).to_owned()).collect(),
        variants: levels.iter().map(|(_, id)| (*id).to_owned()).collect(),
    };
    wb.update(cx, |wb, cx| {
        let models = vec![
            model("auto", "Auto", &[]),
            model("codex", "Codex 5.3", &[("", "codex"), ("low", "codex-low"), ("xhigh", "codex-xhigh")]),
            model("opus-high-thinking", "Opus Thinking", &[("low", "opus-low-thinking"), ("high", "opus-high-thinking"), ("xhigh", "opus-extra-high-thinking"), ("max", "opus-max-thinking")]),
            model("grok-medium", "Grok", &[("low", "grok-low"), ("medium", "grok-medium")]),
        ];
        wb.agent_chat.models[Provider::Cursor as usize] = Some((wb.agent_cli(cx), models));
        cx.notify();
    });
    cx.run_until_parked();
    let state = |cx: &mut VisualTestContext| {
        wb.read_with(cx, |wb, _| {
            let session = wb.agent_chat.active();
            assert_eq!(session.effort, None, "the ID says it");
            (session.model.clone().unwrap_or_default(), wb.agent_model_label(session), wb.agent_effort_label(session).unwrap_or_default())
        })
    };
    let is = |id: &str, name: &str, level: &str| (id.to_owned(), name.to_owned(), level.to_owned());
    click("agents-model", cx);
    assert!(shown(cx, "agents-effort-0").is_some() && shown(cx, "agents-effort-1").is_none(), "the CLI's own choice has no levels");
    click("agents-effort-0", cx);
    click("popover-row-2", cx);
    assert_eq!(state(cx), is("codex", "Codex 5.3", ""));
    click("agents-model", cx);
    assert!(shown(cx, "agents-effort-2").is_some() && shown(cx, "agents-effort-3").is_none(), "the levels of the list and no Auto");
    click("agents-effort-2", cx);
    assert_eq!(state(cx), is("codex-xhigh", "Codex 5.3", "X-High"));
    click("popover-row-3", cx);
    assert_eq!(state(cx), is("opus-extra-high-thinking", "Opus Thinking", "X-High"), "the level stays");
    click("agents-model", cx);
    click("agents-effort-3", cx);
    assert_eq!(state(cx), is("opus-max-thinking", "Opus Thinking", "Max"));
    click("popover-row-4", cx);
    assert_eq!(state(cx), is("grok-medium", "Grok", "Medium"), "a level the model does not have");
    click("agents-model", cx);
    cx.simulate_input("opus");
    cx.simulate_keystrokes("enter");
    cx.run_until_parked();
    assert_eq!(state(cx), is("opus-high-thinking", "Opus Thinking", "High"));
    run(&wb, "islecode.agents.effort", cx);
    wb.read_with(cx, |wb, _| {
        let rows: Vec<_> = wb.quick_inputs.current().unwrap().rows.iter().map(|row| row.item.label.clone()).collect();
        assert_eq!(rows, ["Low", "High", "X-High", "Max"]);
    });
    click("popover-row-0", cx);
    assert_eq!(state(cx), is("opus-low-thinking", "Opus Thinking", "Low"));
    for (id, name) in [("auto", "Auto"), ("own-high", "own-high")] {
        wb.update(cx, |wb, _| wb.change_agent_model(Some(id.into())));
        assert_eq!(state(cx), is(id, name, ""));
        assert!(wb.read_with(cx, |wb, _| wb.agent_efforts().is_empty()));
    }
}

#[gpui::test]
fn a_growing_code_block_colors_like_a_whole_one(cx: &mut TestAppContext) {
    let folder = Folder::new("agent-code");
    let (wb, cx) = window(&folder, "islands", cx);
    wb.update(cx, |wb, _| {
        let extensions = exthost::scan::scan_builtin_extensions(&Path::new(env!("VSCODE_SRC")).join("extensions")).unwrap();
        wb.languages = crate::languages::Languages::new(&extensions);
        let source = "/* a\nb */ fn main() {\r\n\tlet x = \"я\";\n}\n// end";
        let language = wb.agent_language("rs", None);
        for end in (1..=source.len()).filter(|end| source.is_char_boundary(*end)) {
            wb.agent_colors(&language, &source[..end]);
        }
        let grown = wb.agent_colors(&language, source);
        wb.agent_chat.codes.clear();
        let whole = wb.agent_colors(&language, source);
        assert_eq!(grown.0, whole.0);
        assert_eq!(grown.1, whole.1);
        for (name, id) in [("js", "javascript"), ("shell", "shellscript"), ("py", "python"), ("C++", "cpp"), ("nonsense", "plaintext")] {
            assert_eq!(wb.agent_language(name, None), id);
        }
        assert_eq!(wb.agent_language("", Some("src/a.swift")), "swift");
    });
}

#[gpui::test]
fn an_approval_stands_under_the_conversation_with_its_whole_text(cx: &mut TestAppContext) {
    let folder = Folder::new("agent-request");
    let (wb, cx) = window(&folder, "islands", cx);
    wb.update(cx, |wb, _| wb.workspace_trust.enabled = false);
    run(&wb, "islecode.agents.focus", cx);
    run(&wb, "workbench.action.positionPanelRight", cx);
    let worker = working(&wb, cx);
    wb.update(cx, |wb, _| wb.agent_chat.active_mut().root = Some(folder.0.join("OzmaBot")));
    let (reply, answer) = std::sync::mpsc::channel();
    let lines: String = (0..500).map(|line| format!("\n+ line {line}")).collect();
    let event = Event::Approval {
        step: Step::new(StepKind::Create, "a.rs"),
        read_only: false,
        title: "Create \"a.rs\"".into(),
        detail: format!("Path: \"a.rs\"\nCreate File{lines}"),
        reply,
    };
    send(&wb, &worker, event, cx);
    assert!(shown(cx, "agents-request").is_some() && shown(cx, "agents-question-0").is_some());
    assert!(shown(cx, "agents-allow-reads").is_none());
    click("agents-deny", cx);
    assert!(!answer.try_recv().unwrap());
    wb.read_with(cx, |wb, _| {
        let entries = &wb.agent_chat.active().turns[0].trail.entries;
        assert_eq!(entries.last().unwrap().step.outcome, StepOutcome::Denied);
    });
}

#[gpui::test]
fn a_local_chat_keeps_the_resolved_model(cx: &mut TestAppContext) {
    let folder = Folder::new("local-model");
    let (wb, cx) = window(&folder, "islands", cx);
    wb.update(cx, |wb, _| wb.select_agent_provider(Provider::Local));
    let worker = working(&wb, cx);
    send(&wb, &worker, Event::Model("server/org/model:7b".into()), cx);
    wb.read_with(cx, |wb, _| {
        let session = wb.agent_chat.active();
        assert_eq!(session.model.as_deref(), Some("server/org/model:7b"));
        assert_eq!(session.turns.last().unwrap().model.as_deref(), Some("org/model:7b"));
    });
}
