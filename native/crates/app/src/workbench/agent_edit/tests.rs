//! The whole way of an edit with an agent that the test plays: no CLI runs.

use std::cell::RefCell;

use futures::channel::mpsc::{UnboundedSender, unbounded};
use gpui::{Entity, TestAppContext, VisualTestContext};

use super::*;
use crate::workbench::islands::tests::{Folder, click, run, set, shown, window};

/// The requests a window made, each with the sender of its events.
#[derive(Clone, Default)]
struct Agent {
    prompts: Rc<RefCell<Vec<String>>>,
    requests: Rc<RefCell<Vec<UnboundedSender<QuickEvent>>>>,
}

impl Agent {
    fn asked(&self) -> usize {
        self.requests.borrow().len()
    }

    fn prompt(&self) -> String {
        self.prompts.borrow().last().cloned().unwrap()
    }

    fn say(&self, event: QuickEvent, cx: &mut VisualTestContext) {
        self.requests.borrow().last().unwrap().unbounded_send(event).unwrap();
        cx.run_until_parked();
    }

    fn answer(&self, text: &str, cx: &mut VisualTestContext) {
        self.say(QuickEvent::Done(Ok(text.into())), cx);
    }

    fn stopped(&self, request: usize) -> bool {
        self.requests.borrow()[request].is_closed()
    }
}

struct Test<'a> {
    // Its folder goes with it.
    folder: Folder,
    wb: Entity<Workbench>,
    cx: &'a mut VisualTestContext,
    agent: Agent,
}

fn open<'a>(name: &str, text: &str, cx: &'a mut TestAppContext) -> Test<'a> {
    let folder = Folder::new(&format!("agent-edit-{name}"));
    std::fs::write(folder.0.join("OzmaBot/a.rs"), text).unwrap();
    let (wb, cx) = window(&folder, "islands", cx);
    let agent = Agent::default();
    let fake = agent.clone();
    wb.update(cx, |wb, _| {
        wb.workspace_trust.enabled = false;
        wb.agent_edits.ask = Rc::new(move |_, prompt, _| {
            let (sender, events) = unbounded();
            fake.prompts.borrow_mut().push(prompt.to_owned());
            fake.requests.borrow_mut().push(sender);
            Ok(events.boxed_local())
        });
    });
    let mut test = Test { folder, wb, cx, agent };
    test.show("a.rs");
    test
}

impl Test<'_> {
    fn show(&mut self, file: &str) {
        let path = self.folder.0.join("OzmaBot").join(file);
        self.wb.update_in(self.cx, |wb, window, cx| {
            wb.open_file(path, true, window, cx);
            window.focus(&wb.editor_focus, cx);
        });
        self.cx.run_until_parked();
    }

    fn select(&mut self, start: (usize, usize), end: (usize, usize)) {
        self.wb.update(self.cx, |wb, cx| {
            wb.editors.active_mut().unwrap().set_selections(vec![Selection { anchor: Position::new(start.0, start.1), head: Position::new(end.0, end.1) }]);
            cx.notify();
        });
        self.cx.run_until_parked();
    }

    fn start(&mut self) {
        run(&self.wb, EDIT, self.cx);
    }

    /// Types the instruction in the field and sends it.
    fn ask(&mut self, instruction: &str) {
        self.cx.simulate_input(instruction);
        self.cx.simulate_keystrokes("enter");
        self.cx.run_until_parked();
    }

    fn text(&mut self) -> String {
        self.wb.read_with(self.cx, |wb, _| wb.editors.active().unwrap().document().lines.join("\n"))
    }

    fn zones(&mut self) -> usize {
        self.wb.read_with(self.cx, |wb, _| wb.editors.all_editors().map(|editor| editor.view_zones.len()).sum())
    }

    fn phase(&mut self) -> &'static str {
        self.wb.read_with(self.cx, |wb, _| match wb.agent_edits.edit.as_ref().map(|edit| &edit.phase) {
            None => "none",
            Some(Phase::Asking) => "asking",
            Some(Phase::Running { .. }) => "running",
            Some(Phase::Remark(_)) => "remark",
            Some(Phase::Ready(_)) => "ready",
        })
    }

    fn remark(&mut self) -> String {
        self.wb.read_with(self.cx, |wb, _| match &wb.agent_edits.edit.as_ref().unwrap().phase {
            Phase::Remark(remark) => remark.to_string(),
            _ => panic!("no remark"),
        })
    }

    fn status(&mut self) -> Option<String> {
        self.wb.read_with(self.cx, |wb, _| wb.accessibility.status.as_ref().map(|status| status.0.clone()))
    }

    fn focused(&mut self) -> &'static str {
        self.wb.update_in(self.cx, |wb, window, _| match () {
            _ if wb.agent_edits.focus.is_focused(window) => "field",
            _ if wb.agent_edit_focused(window) => "button",
            _ if wb.editor_focus.is_focused(window) => "editor",
            _ => "elsewhere",
        })
    }
}

/// Asks for the caret's line and shows `answer` as the change, for the scroll gate.
pub(in crate::workbench) fn propose(wb: &mut Workbench, answer: String, window: &mut Window, cx: &mut Context<Workbench>) {
    wb.workspace_trust.enabled = false;
    wb.agent_edits.ask = Rc::new(move |_, _, _| Ok(futures::stream::iter([QuickEvent::Done(Ok(answer.clone()))]).boxed_local()));
    wb.start_agent_edit(window, cx);
    wb.edit_agent_edit_input(|input| input.set_value("Repeat it".into()), cx);
    wb.send_agent_edit(cx);
}

pub(in crate::workbench) fn proposed(wb: &Workbench) -> bool {
    wb.agent_edits.edit.as_ref().is_some_and(|edit| edit.proposal().is_some())
}

const CODE: &str = "fn a() {\n    one();\n    two();\n}\n";

#[gpui::test]
fn accept_puts_the_lines_in_and_one_undo_takes_them_back(cx: &mut TestAppContext) {
    let mut test = open("accept", CODE, cx);
    // From the middle of one line to the middle of the next: whole lines.
    test.select((1, 6), (2, 6));
    test.start();
    assert_eq!((test.phase(), test.focused(), test.zones()), ("asking", "field", 1));
    test.ask("Merge them");
    let prompt = test.agent.prompt();
    assert!(prompt.contains("File: \"a.rs\"") && prompt.contains("Selected lines: 2 to 3") && prompt.contains("```\n    one();\n    two();\n```") && prompt.ends_with("Merge them\n"), "{prompt}");
    assert_eq!((test.phase(), test.text().as_str()), ("running", CODE), "Enter is not typed in the document");
    test.agent.say(QuickEvent::Text("```\n    both".into()), test.cx);
    assert_eq!((test.phase(), test.zones()), ("running", 1), "half of an answer shows nothing");
    test.agent.answer("```rust\n    both();\n    two();\n```", test.cx);
    assert_eq!((test.phase(), test.text().as_str(), test.zones()), ("ready", CODE, 2), "nothing changes before Accept");
    assert_eq!(test.status().as_deref(), Some("Change ready"));
    assert!(shown(test.cx, "agent-edit-lines").is_some());

    click("agent-edit-accept", test.cx);
    assert_eq!(test.text(), "fn a() {\n    both();\n    two();\n}\n");
    assert_eq!((test.phase(), test.focused(), test.zones()), ("none", "editor", 0));
    let label = test.wb.read_with(test.cx, |wb, _| {
        let undo = wb.editors.undo_redo.borrow();
        undo.last_element_and_label(&wb.editors.active().unwrap().undo_key()).map(|(_, label)| label.to_owned())
    });
    assert_eq!(label.as_deref(), Some(LABEL));
    run(&test.wb, "undo", test.cx);
    assert_eq!(test.text(), CODE);
}

#[gpui::test]
fn the_old_lines_are_marked_and_the_new_ones_stand_below_them(cx: &mut TestAppContext) {
    let mut test = open("marks", CODE, cx);
    test.select((1, 0), (2, 5));
    test.start();
    test.ask("Change two");
    test.agent.answer("```\n    one();\n    three();\n    four();\n```", test.cx);
    test.wb.read_with(test.cx, |wb, _| {
        let editor = wb.editors.active().unwrap();
        let diff = wb.agent_edit_diff(editor).unwrap();
        assert_eq!(diff.changes.iter().map(|change| (change.original.start, change.original.end)).collect::<Vec<_>>(), [(3, 4)], "line 3 of the document");
        let block = &wb.agent_edits.edit.as_ref().unwrap().proposal().unwrap().blocks[0];
        let zone = editor.view_zone(block.zone).unwrap();
        assert_eq!((zone.anchor.unwrap().line, zone.height), (2, 2. * wb.editors.viewport.line_height));
        // The selection would cover the marks.
        assert_eq!(editor.selections, [Selection::caret(Position::new(1, 0))]);
    });
    test.cx.simulate_keystrokes("escape");
    test.cx.run_until_parked();
    let selection = test.wb.read_with(test.cx, |wb, _| wb.editors.active().unwrap().selection());
    assert_eq!((selection.anchor, selection.head), (Position::new(1, 0), Position::new(2, 5)), "Reject gives the selection back");
}

#[gpui::test]
fn the_field_and_the_new_lines_cover_no_line_of_the_text(cx: &mut TestAppContext) {
    let mut test = open("places", CODE, cx);
    test.select((1, 0), (1, 5));
    test.start();
    // The window's y where a line of the document starts.
    let line_top = |test: &mut Test, line: usize| {
        test.wb.read_with(test.cx, |wb, _| wb.text_area_bounds.get().origin.y + wb.editors.active().unwrap().line_top(line, wb.editors.viewport) - wb.editors.active().unwrap().scroll.top)
    };
    let line_height = test.wb.read_with(test.cx, |wb, _| wb.editors.viewport.line_height);
    let sides = |test: &mut Test, part: &str| {
        let bounds = shown(test.cx, part).unwrap_or_else(|| panic!("{part} shows"));
        [bounds.left(), bounds.top(), bounds.right(), bounds.bottom()].map(f32::from)
    };
    let field_fits = |test: &mut Test, buttons: &[&str]| {
        let field = sides(test, "agent-edit");
        assert!(field[1] >= line_top(test, 0) + line_height && field[3] <= line_top(test, 1), "{field:?}");
        let mut left = sides(test, "agent-edit-input")[2];
        for button in buttons {
            let button = sides(test, button);
            assert!(button[0] >= left && button[2] <= field[2] && button[1] >= field[1] && button[3] <= field[3], "{button:?} in {field:?}");
            left = button[2];
        }
    };
    field_fits(&mut test, &["agent-edit-send", "agent-edit-close"]);
    test.ask("Rename it");
    field_fits(&mut test, &["agent-edit-stop", "agent-edit-close"]);
    test.agent.answer(&"Which name? ".repeat(60), test.cx);
    field_fits(&mut test, &["agent-edit-send", "agent-edit-close"]);
    let (field, remark) = (sides(&mut test, "agent-edit"), sides(&mut test, "agent-edit-remark"));
    assert!(remark[1] >= field[1] + 30. && remark[3] <= field[3] && remark[3] - remark[1] >= REMARK_LINE, "{remark:?} in {field:?}");
    click("agent-edit-send", test.cx);
    test.agent.answer("```\n    first();\n    second();\n```", test.cx);
    field_fits(&mut test, &["agent-edit-accept", "agent-edit-reject"]);
    let lines = sides(&mut test, "agent-edit-lines");
    assert_eq!((lines[1], lines[3]), (line_top(&mut test, 1) + line_height, line_top(&mut test, 2)), "between the old line and the next one");
}

#[gpui::test]
fn reject_keeps_the_text_and_the_next_try_names_the_last_one(cx: &mut TestAppContext) {
    let mut test = open("reject", CODE, cx);
    test.select((1, 0), (1, 5));
    test.start();
    test.ask("Rename it");
    assert!(!test.agent.prompt().contains("asked before"));
    test.agent.answer("```\n    first();\n```", test.cx);
    // A follow-up in the field turns the shown answer down.
    test.ask("Shorter");
    assert_eq!((test.phase(), test.zones(), test.agent.asked()), ("running", 1, 2));
    let prompt = test.agent.prompt();
    assert!(prompt.contains("You were asked before:\nRename it\nThe user did not take this answer:\n```\n    first();\n```") && prompt.ends_with("wants:\nShorter\n"), "{prompt}");
    test.agent.answer("```\n    f();\n```", test.cx);
    test.cx.simulate_keystrokes("escape");
    test.cx.run_until_parked();
    assert_eq!((test.phase(), test.zones(), test.focused(), test.text().as_str()), ("none", 0, "editor", CODE));

    // The instruction waits in the editor, selected for the next one.
    test.start();
    let input = test.wb.read_with(test.cx, |wb, _| wb.agent_edits.edit.as_ref().unwrap().input.clone());
    assert_eq!((input.value.as_str(), input.selected_text().as_str()), ("Shorter", "Shorter"));
    test.ask("Longer");
    assert!(test.agent.prompt().contains("You were asked before:\nShorter\n"));
    test.cx.simulate_keystrokes("escape");
    test.cx.run_until_parked();
    assert!(test.agent.stopped(2), "Escape stops the request");
    // Other lines have no earlier answer.
    test.select((2, 0), (2, 5));
    test.start();
    test.ask("Longer");
    assert!(!test.agent.prompt().contains("asked before"));
}

#[gpui::test]
fn a_changed_text_or_a_closed_editor_ends_the_request(cx: &mut TestAppContext) {
    let mut test = open("stale", CODE, cx);
    let type_text = |test: &mut Test, text: &'static str| {
        test.wb.update(test.cx, |wb, cx| wb.run_on_active_editor(move |editor| editor.type_text(text), cx));
        test.cx.run_until_parked();
    };
    test.select((1, 0), (1, 5));
    test.start();
    test.ask("Rename it");
    type_text(&mut test, "x");
    assert_eq!((test.phase(), test.zones(), test.agent.stopped(0)), ("none", 0, true));

    test.start();
    test.ask("Rename it");
    test.agent.answer("```\n    first();\n```", test.cx);
    assert_eq!(test.phase(), "ready");
    type_text(&mut test, "y");
    let text = test.text();
    run(&test.wb, ACCEPT, test.cx);
    assert_eq!((test.phase(), test.zones(), test.text() == text), ("none", 0, true), "Accept does not touch another text");

    test.start();
    test.ask("Rename it");
    test.wb.update_in(test.cx, |wb, window, cx| {
        wb.skip_dialogs = true;
        drop(wb.execute_command("workbench.action.files.save", Vec::new(), window, cx));
    });
    test.cx.run_until_parked();
    run(&test.wb, "workbench.action.closeActiveEditor", test.cx);
    assert_eq!((test.phase(), test.zones(), test.agent.stopped(2)), ("none", 0, true));
}

#[gpui::test]
fn the_line_endings_of_the_document_stay(cx: &mut TestAppContext) {
    let mut test = open("crlf", "one\r\ntwo\r\nthree\r\n", cx);
    test.select((1, 0), (1, 3));
    test.start();
    test.ask("Split it");
    assert!(!test.agent.prompt().contains('\r'));
    test.agent.answer("```\r\nt\r\nwo\r\n```\r\n", test.cx);
    run(&test.wb, ACCEPT, test.cx);
    assert_eq!(test.text(), "one\nt\nwo\nthree\n");
    test.wb.read_with(test.cx, |wb, _| {
        let editor = wb.editors.active().unwrap();
        assert!(editor.document().eol == "\r\n" && editor.document().lines.iter().all(|line| !line.contains('\r')));
    });
}

#[gpui::test]
fn words_instead_of_code_are_a_remark_with_retry(cx: &mut TestAppContext) {
    let mut test = open("remark", CODE, cx);
    test.select((1, 0), (1, 5));
    test.start();
    let height = |test: &mut Test| test.wb.read_with(test.cx, |wb, _| wb.editors.active().unwrap().view_zones[0].height);
    let field = height(&mut test);
    test.ask("Rename it");
    test.agent.answer("Which name do you want?", test.cx);
    assert_eq!((test.phase(), test.remark().as_str(), test.status().as_deref()), ("remark", "Which name do you want?", Some("Which name do you want?")));
    assert!(height(&mut test) > field && shown(test.cx, "agent-edit-remark").is_some());
    click("agent-edit-send", test.cx);
    assert_eq!((test.phase(), test.agent.asked(), height(&mut test) == field), ("running", 2, true));
    assert!(test.agent.prompt().contains("The user did not take this answer:\n```\nWhich name do you want?\n```"));
    test.agent.say(QuickEvent::Done(Err("Sign in to Codex.".into())), test.cx);
    assert_eq!(test.remark(), "Sign in to Codex.", "the reason shows where the user asked");
    assert_eq!(test.text(), CODE);
}

#[gpui::test]
fn the_agent_that_cannot_run_says_so_in_the_field(cx: &mut TestAppContext) {
    let mut test = open("refused", CODE, cx);
    test.wb.update(test.cx, |wb, _| wb.agent_edits.ask = Rc::new(|_, _, _| Err("Codex is turned off in Settings under Agents.".into())));
    test.start();
    test.ask("Rename it");
    assert_eq!(test.remark(), "Codex is turned off in Settings under Agents.");
}

#[gpui::test]
fn a_second_start_ends_the_first(cx: &mut TestAppContext) {
    let mut test = open("second", CODE, cx);
    test.select((1, 0), (1, 5));
    test.start();
    test.ask("Rename it");
    // Enter again sends nothing while the request runs.
    test.cx.simulate_keystrokes("enter");
    test.cx.run_until_parked();
    assert_eq!((test.agent.asked(), test.agent.stopped(0), test.text().as_str()), (1, false, CODE));
    // The same lines: the field that is there.
    test.start();
    assert_eq!((test.phase(), test.agent.stopped(0), test.zones()), ("running", false, 1));
    test.select((2, 0), (2, 5));
    test.start();
    assert_eq!((test.phase(), test.agent.stopped(0), test.zones()), ("asking", true, 1));
    // Another file, where the field is empty.
    test.ask("Rename that");
    test.show("api/auth.py");
    assert_eq!((test.phase(), test.agent.stopped(1)), ("running", false), "a look at another file stops nothing");
    test.start();
    assert_eq!((test.phase(), test.agent.stopped(1), test.zones()), ("asking", true, 1));
    let value = test.wb.read_with(test.cx, |wb, _| wb.agent_edits.edit.as_ref().unwrap().input.value.clone());
    assert_eq!(value, "");
}

#[gpui::test]
fn stop_keeps_the_field(cx: &mut TestAppContext) {
    let mut test = open("stop", CODE, cx);
    test.start();
    test.ask("Rename it");
    click("agent-edit-stop", test.cx);
    assert_eq!((test.phase(), test.agent.stopped(0), test.zones()), ("asking", true, 1));
}

#[gpui::test]
fn a_long_change_draws_the_rows_in_view(cx: &mut TestAppContext) {
    let text: String = (0..200).map(|line| format!("line {line}\n")).collect();
    let mut test = open("scroll", &text, cx);
    test.select((100, 0), (100, 4));
    test.start();
    test.ask("Repeat it");
    let answer: String = (0..500).map(|line| format!("new {line}\n")).collect();
    test.agent.answer(&format!("```\n{answer}```"), test.cx);
    let height = f32::from(shown(test.cx, "agent-edit-lines").unwrap().size.height);
    let (view, line) = test.wb.read_with(test.cx, |wb, _| (wb.editors.viewport.height, wb.editors.viewport.line_height));
    assert!(height <= view + line, "{height} of 500 rows in a view of {view}");
    // The zone's top is far above the view, where its own body is not drawn.
    test.wb.update(test.cx, |wb, cx| {
        let viewport = wb.editors.viewport;
        let editor = wb.editors.active_mut().unwrap();
        let top = editor.scroll.top + 250. * viewport.line_height;
        editor.set_scroll(top, 0., viewport);
        wb.editor_scrolled(cx);
    });
    test.cx.run_until_parked();
    let bounds = shown(test.cx, "agent-edit-lines").expect("the lines show while a part of them is in view");
    assert!(f32::from(bounds.size.height) >= view, "{bounds:?} fills {view}");
    run(&test.wb, ACCEPT, test.cx);
    assert_eq!(test.text().lines().filter(|line| line.starts_with("new ")).count(), 500);
}

#[gpui::test]
fn the_new_rows_follow_word_wrap(cx: &mut TestAppContext) {
    let mut test = open("wrap", "short\nlast", cx);
    test.select((1, 0), (1, 4));
    test.start();
    test.ask("Write more");
    test.agent.answer(&format!("```\n{}\n```", "word ".repeat(200)), test.cx);
    let rows = |test: &mut Test| {
        test.wb.read_with(test.cx, |wb, _| {
            let block = &wb.agent_edits.edit.as_ref().unwrap().proposal().unwrap().blocks[0];
            (block.rows.len(), wb.editors.active().unwrap().view_zone(block.zone).unwrap().height / wb.editors.viewport.line_height)
        })
    };
    assert_eq!(rows(&mut test), (1, 1.));
    set(&test.wb, "editor.wordWrap", serde_json::json!("on"), test.cx);
    test.wb.update(test.cx, |_, cx| cx.notify());
    test.cx.run_until_parked();
    let (count, height) = rows(&mut test);
    assert!(count > 1 && height == count as f32, "{count} rows, {height} lines high");
}

#[gpui::test]
fn deleted_lines_go_with_their_line_break(cx: &mut TestAppContext) {
    let mut test = open("delete", "one\ntwo\nthree", cx);
    for (line, left) in [(1, "one\nthree"), (1, "one"), (0, "")] {
        test.select((line, 0), (line, 1));
        test.start();
        test.ask("Delete it");
        test.agent.answer("```\n```", test.cx);
        assert_eq!((test.phase(), test.zones()), ("ready", 1), "only old lines show");
        run(&test.wb, ACCEPT, test.cx);
        assert_eq!(test.text(), left);
    }
}

#[gpui::test]
fn the_buttons_take_the_focus_and_enter_presses_them(cx: &mut TestAppContext) {
    let mut test = open("focus", CODE, cx);
    test.select((1, 0), (1, 5));
    test.start();
    test.ask("Rename it");
    test.agent.answer("```\n    first();\n```", test.cx);
    test.wb.update_in(test.cx, |wb, window, _| {
        let context = wb.key_context(window);
        for (key, value) in [("agentEditVisible", true), ("agentEditReady", true), ("agentEditFocus", true), ("editorFocus", true), ("editorTextFocus", false), ("inputFocus", true)] {
            assert_eq!(context[key], json!(value), "{key}");
        }
    });
    test.cx.simulate_keystrokes("tab");
    assert_eq!(test.focused(), "button");
    test.cx.simulate_keystrokes("right enter");
    // A press is the key going down and up.
    test.cx.simulate_event(gpui::KeyUpEvent { keystroke: gpui::Keystroke::parse("enter").unwrap() });
    test.cx.run_until_parked();
    assert_eq!((test.phase(), test.text().as_str()), ("none", CODE), "Reject, and no line break in the document");
    test.wb.update_in(test.cx, |wb, window, _| assert!(wb.key_context(window).get("agentEditVisible").is_none()));
    // Cmd or Ctrl with Enter accepts from the field.
    test.start();
    test.ask("Rename it");
    test.agent.answer("```\n    first();\n```", test.cx);
    test.cx.simulate_keystrokes("secondary-enter");
    test.cx.run_until_parked();
    assert_eq!(test.text(), "fn a() {\n    first();\n    two();\n}\n");
}

#[gpui::test]
fn what_an_agent_must_not_get_is_refused_at_once(cx: &mut TestAppContext) {
    let mut test = open("refuse", "let password = \"0123456789\";\nlet a = 1;\n", cx);
    std::fs::write(test.folder.0.join("OzmaBot/.env"), "A=1\n").unwrap();
    let refused = |test: &mut Test| {
        test.start();
        assert_eq!((test.phase(), test.zones(), test.agent.asked()), ("none", 0, 0));
        assert!(test.wb.read_with(test.cx, |wb, _| wb.editor_message_visible()));
    };
    refused(&mut test);
    test.wb.update(test.cx, |wb, _| {
        let carets = [Position::new(0, 0), Position::new(1, 0)].map(Selection::caret);
        wb.editors.active_mut().unwrap().set_selections(carets.to_vec());
    });
    refused(&mut test);
    test.select((1, 0), (1, 3));
    test.wb.update(test.cx, |wb, _| wb.workspace_trust.enabled = true);
    refused(&mut test);
    test.wb.update(test.cx, |wb, _| wb.workspace_trust.enabled = false);
    run(&test.wb, "workbench.action.files.setActiveEditorReadonlyInSession", test.cx);
    refused(&mut test);
    run(&test.wb, "workbench.action.files.setActiveEditorWriteableInSession", test.cx);
    test.show(".env");
    refused(&mut test);
    test.show("a.rs");
    test.select((1, 0), (1, 3));
    test.start();
    assert_eq!(test.phase(), "asking");
    // Trust can go while the field is open.
    test.wb.update(test.cx, |wb, cx| {
        wb.workspace_trust.enabled = true;
        for trusted in [true, false] {
            wb.workspace_trust.set_workspace_trust(trusted, &mut storage::Storage::in_memory(), false).unwrap();
        }
        assert!(!wb.workspace_trust.is_trusted());
        cx.notify();
    });
    test.cx.run_until_parked();
    assert_eq!((test.phase(), test.zones()), ("none", 0));
}

#[gpui::test]
fn the_edit_draws_in_every_design_and_theme(cx: &mut TestAppContext) {
    let mut test = open("themes", CODE, cx);
    let extension = exthost::scan::scan_extension(&std::path::Path::new(env!("VSCODE_SRC")).join("extensions/theme-defaults"), true).unwrap();
    test.select((1, 0), (1, 5));
    test.start();
    test.ask("Rename it");
    test.agent.answer("```\n    first();\n```", test.cx);
    for theme in ["Dark Modern", "Light Modern", "Default High Contrast", "Default High Contrast Light"] {
        for design in ["islands", "classic"] {
            set(&test.wb, "rscode.design", json!(design), test.cx);
            let theme = crate::theme::load_theme(std::slice::from_ref(&extension), theme).unwrap();
            test.wb.update(test.cx, |wb, cx| {
                wb.theme = theme;
                cx.notify();
            });
            test.cx.run_until_parked();
            for part in ["agent-edit", "agent-edit-accept", "agent-edit-reject", "agent-edit-lines"] {
                assert!(shown(test.cx, part).is_some(), "{part} in {design}");
            }
        }
    }
}
