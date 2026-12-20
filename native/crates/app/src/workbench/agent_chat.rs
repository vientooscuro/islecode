//! IsleCode's native conversations are window-local. Extension threads stay with their owners.
use super::{
    Workbench,
    agent_runtime::{self, Provider},
    input_box_view::{InputId, InputLook, InputView},
    panel::PanelView,
};
use crate::input_box::InputBox;
use futures::{StreamExt, channel::mpsc};
use gpui::{Context, FocusHandle, MouseButton, SharedString, Window, div, prelude::*, px};
use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
};

pub(super) const PANEL: &str = "islecode.panel.agents";
const LOG: &str = "islecode-agent-log";
const LIMIT: usize = 64 * 1024;

#[derive(Default)]
struct Turn {
    question: SharedString,
    answer: String,
    finished: Option<SharedString>,
    complete: bool,
    replacement: Option<std::ops::Range<usize>>,
}

#[derive(Default)]
struct Conversation {
    turns: Vec<Turn>,
    cancel: Option<Arc<AtomicBool>>,
    notice: Option<String>,
}

// Only one unambiguous fenced block can be offered as a selection replacement.
fn replacement_range(answer: &str) -> Option<std::ops::Range<usize>> {
    let mut markers = answer.match_indices("```");
    let (open, _) = markers.next()?;
    let (close, _) = markers.next()?;
    if markers.next().is_some() || !answer[..open].rsplit('\n').next()?.trim().is_empty() || !answer[close + 3..].split('\n').next()?.trim().is_empty() {
        return None;
    }
    let start = open + answer[open..close].find('\n')? + 1;
    let code = answer[start..close].strip_suffix('\n')?;
    let code = code.strip_suffix('\r').unwrap_or(code);
    (!code.trim().is_empty()).then_some(start..start + code.len())
}

impl Drop for Conversation {
    fn drop(&mut self) {
        if let Some(cancel) = &self.cancel {
            cancel.store(true, Ordering::Relaxed);
        }
    }
}

impl Conversation {
    fn prompt(&self, question: &str) -> String {
        // Replay only whole, successful turns. Never include a partial response after Stop.
        let mut history = Vec::new();
        let mut remaining = LIMIT.saturating_sub(question.len());
        for turn in self.turns.iter().rev().filter(|t| t.complete) {
            let size = turn.question.len() + turn.finished.as_ref().unwrap().len() + 24;
            if size > remaining {
                break;
            }
            history.push(turn);
            remaining -= size;
        }
        if history.is_empty() {
            return question.to_owned();
        }
        let mut prompt = String::from("Continue this conversation. Respond to the final user message.\n");
        for turn in history.into_iter().rev() {
            prompt.push_str(&format!("\nUser: {}\nAssistant: {}\n", turn.question, turn.finished.as_ref().unwrap()));
        }
        prompt.push_str("\nUser: ");
        prompt.push_str(question);
        prompt
    }

    fn finish(&mut self, result: Result<(), String>) {
        let stopped = self.cancel.take().is_some_and(|flag| flag.load(Ordering::Relaxed));
        self.notice = if stopped { Some("Stopped".into()) } else { result.err() };
        if let Some(turn) = self.turns.last_mut() {
            turn.complete = self.notice.is_none();
            if turn.complete {
                turn.replacement = replacement_range(&turn.answer);
            }
            turn.finished = Some(std::mem::take(&mut turn.answer).into());
        }
    }
}

pub(super) struct AgentChat {
    pub(super) input: InputBox,
    pub(super) input_view: InputView,
    pub(super) input_focus: FocusHandle,
    other_input: InputBox,
    provider: Provider,
    chats: [Conversation; 2],
}

impl AgentChat {
    pub(super) fn new(cx: &mut gpui::App) -> Self {
        Self {
            input: InputBox::default(),
            input_view: InputView::default(),
            input_focus: cx.focus_handle(),
            other_input: InputBox::default(),
            provider: Provider::Codex,
            chats: Default::default(),
        }
    }
    fn select(&mut self, provider: Provider) {
        if self.provider != provider && self.input_view.marked.is_none() {
            self.provider = provider;
            std::mem::swap(&mut self.input, &mut self.other_input);
            self.input_view = InputView::default();
        }
    }
}

impl Workbench {
    pub(super) fn register_agent_chat(&mut self) {
        self.register_panel_view(PanelView {
            id: PANEL,
            view_id: "islecode.agents",
            title: "Agents",
            open: |wb, window, cx| {
                wb.show_view_container(PANEL, cx);
                wb.focus_agent_chat(window, cx);
            },
            render: |wb, window, cx| wb.agent_panel(window, cx).into_any_element(),
            actions: |_, _, _| div().into_any_element(),
            visible: |_| true,
            badge: |_| None,
        });
    }

    fn focus_agent_chat(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        window.focus(&self.agent_chat.input_focus, cx);
        self.blink_caret(InputId::AgentChat, window, cx);
    }

    fn attach_agent_selection(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(editor) = self.editors.active() else { return };
        let selection = editor.selection();
        let (start, end) = (selection.start(), selection.end());
        let document = editor.document();
        let lines = &document.lines;
        let chat = &mut self.agent_chat;
        let session = &mut chat.chats[chat.provider as usize];
        if start == end {
            session.notice = Some("Select text in the editor first.".into());
            return;
        }
        let inner = lines.get(start.line + 1..end.line).unwrap_or_default();
        if end.line - start.line > LIMIT
            || inner.iter().try_fold(LIMIT, |n, line| n.checked_sub(line.len() + 1)).is_none()
            || (if start.line == end.line { end.column - start.column } else { end.column }) > LIMIT
            || lines[start.line]
                .chars()
                .skip(start.column)
                .take(if start.line == end.line { end.column - start.column } else { LIMIT + 1 })
                .count()
                > LIMIT
        {
            session.notice = Some("Select fewer lines (64 KiB limit).".into());
            return;
        }
        let file = document.path.file_name().unwrap_or_default().to_string_lossy();
        let text = crate::editor::text_between(lines, start, end);
        let addition = format!("\n{file}:{}-{}\n```\n{text}\n```\n", start.line + 1, end.line + 1);
        if addition.len() + chat.input.value.len() > LIMIT {
            session.notice = Some("Message and selection exceed 64 KiB.".into());
            return;
        }
        chat.input.insert_separate(None, &addition);
        drop(document);
        session.notice = None;
        self.focus_agent_chat(window, cx);
    }

    pub(super) fn send_agent_message(&mut self, cx: &mut Context<Self>) {
        let chat = &mut self.agent_chat;
        let provider = chat.provider;
        let session = &mut chat.chats[provider as usize];
        if session.cancel.is_some() || chat.input_view.marked.is_some() || chat.input.value.trim().is_empty() {
            return;
        }
        if chat.input.value.len() > LIMIT {
            session.notice = Some("Shorten your message to 64 KiB.".into());
            cx.notify();
            return;
        }
        let prompt = session.prompt(&chat.input.value);
        let cancel = Arc::new(AtomicBool::new(false));
        let worker_cancel = cancel.clone();
        let (tx, mut rx) = mpsc::unbounded();
        let started = std::thread::Builder::new().name("agent-chat".into()).spawn(move || {
            let result = agent_runtime::run(provider, prompt, worker_cancel, |delta| {
                let _ = tx.unbounded_send(Ok(delta));
            });
            let _ = tx.unbounded_send(Err(result));
        });
        if let Err(error) = started {
            session.notice = Some(error.to_string());
            cx.notify();
            return;
        }
        session.cancel = Some(cancel);
        session.notice = None;
        if session.turns.len() >= 16 {
            session.turns.remove(0);
        }
        session.turns.push(Turn {
            question: std::mem::take(&mut chat.input).value.into(),
            ..Default::default()
        });
        self.scrollable_handle(LOG).scroll_to_bottom();
        cx.notify();
        cx.spawn(async move |wb, cx| {
            loop {
                let event = rx.next().await.unwrap_or_else(|| Err(Err("Agent worker stopped.".into())));
                let done = event.is_err();
                if wb
                    .update(cx, |wb, cx| {
                        let session = &mut wb.agent_chat.chats[provider as usize];
                        match event {
                            Ok(text) => session.turns.last_mut().unwrap().answer.push_str(&text),
                            Err(result) => session.finish(result),
                        }
                        if wb.agent_chat.provider == provider {
                            let handle = wb.scrollable_handle(LOG);
                            if handle.max_offset().y + handle.offset().y <= px(1.) {
                                handle.scroll_to_bottom();
                            }
                            cx.notify();
                        } else if done {
                            cx.notify();
                        }
                    })
                    .is_err()
                    || done
                {
                    break;
                }
            }
        })
        .detach();
    }

    fn preview_agent_replacement(&mut self, index: usize, window: &mut Window, cx: &mut Context<Self>) {
        let provider = self.agent_chat.provider;
        let Some(editor) = self.editors.active().filter(|e| {
            e.document().scheme == "file" && e.selections.len() == 1 && e.selection().start() != e.selection().end() && self.active_editor_readonly().is_none()
        }) else {
            self.agent_chat.chats[provider as usize].notice = Some("Select a range in an editable file first.".into());
            cx.notify();
            return;
        };
        let turn = &self.agent_chat.chats[provider as usize].turns[index];
        let Some(code) = turn.finished.as_ref().and_then(|text| text.get(turn.replacement.clone()?)) else {
            return;
        };
        let model = editor.text_model();
        let path = model.document.path.clone();
        let id = editor.model_id;
        let selection = editor.selection();
        let range = super::rename::range_value(&model.document.lines, selection.start(), selection.end());
        let dto = serde_json::json!({"edits":[{"resource":model.document.uri(),"versionId":model.version_id,"textEdit":{"range":range,"text":code}}]});
        drop(model);
        // A skipped dialog must never turn Preview into an immediate edit.
        let crate::commands::Outcome::Pending(reply) = self.preview_workspace_edit(&dto, window, cx) else {
            return;
        };
        cx.spawn(async move |wb, cx| {
            let Ok(Ok(checked)) = reply.await else { return };
            if checked["edits"].as_array().is_none_or(Vec::is_empty) {
                return;
            }
            let _ = wb.update(cx, |wb, cx| {
                let valid = wb.editors.model("file", &path).is_some_and(|e| e.model_id == id && !wb.document_readonly(e));
                if !valid
                    || wb
                        .apply_workspace_text_edits(
                            &checked["edits"],
                            &serde_json::Value::Null,
                            files::operations::new_undo_group(),
                            Some("Agent Suggestion"),
                            cx,
                        )
                        .is_err()
                {
                    wb.agent_chat.chats[provider as usize].notice = Some("The file changed or became read-only. Preview the selection again.".into());
                    cx.notify();
                }
            });
        })
        .detach();
    }

    fn agent_panel(&self, window: &Window, cx: &mut Context<Self>) -> gpui::Div {
        let chat = &self.agent_chat;
        let provider = chat.provider;
        let session = &chat.chats[provider as usize];
        let busy = session.cancel.is_some();
        let (name, extension) = match provider {
            Provider::Codex => ("Codex", "chatgpt.openSidebar"),
            Provider::Claude => ("Claude Code", "claude-vscode.sidebar.open"),
        };
        let muted = self.foreground_or("descriptionForeground");
        let accent = self.foreground_or("textLink.foreground");
        let mut bar = div().flex().flex_wrap().items_center().gap_1().p_1();
        for (id, label, p) in [("agents-codex", "Codex", Provider::Codex), ("agents-claude", "Claude Code", Provider::Claude)] {
            bar = bar.child(self.debug_chip(id, label, p == provider, cx, move |wb, window, cx| {
                wb.agent_chat.select(p);
                wb.scrollable_handle(LOG).scroll_to_bottom();
                wb.focus_agent_chat(window, cx);
            }));
            if chat.chats[p as usize].cancel.is_some() {
                bar = bar.child(div().text_color(accent).child("…"));
            }
        }
        if self.commands.get(extension).is_some() || self.host.activation_events.contains(&format!("onCommand:{extension}")) {
            bar = bar.child(self.debug_chip("agents-extension", "Open Extension", false, cx, move |wb, window, cx| {
                wb.execute_command(extension, vec![], window, cx);
            }));
        }
        if !busy && !session.turns.is_empty() {
            bar = bar.child(self.debug_chip("agents-clear", "Clear Chat", false, cx, move |wb, _, _| {
                let session = &mut wb.agent_chat.chats[provider as usize];
                if session.cancel.is_none() {
                    *session = Conversation::default();
                }
            }));
        }
        let mut rows = div().id("agent-turns").px_3().py_1();
        if session.turns.is_empty() {
            rows = rows.child(div().text_color(muted).child(format!(
                "Ask {name} via CLI. Add a selection to include code. Recent messages stay in this window and are sent with follow-ups."
            )));
        }
        for (i, turn) in session.turns.iter().enumerate() {
            rows = rows
                .child(div().text_color(muted).child("You"))
                .child(div().mb_2().child(turn.question.clone()))
                .child(
                    div()
                        .flex()
                        .items_center()
                        .gap_2()
                        .text_color(accent)
                        .child(name)
                        .when(turn.replacement.is_some(), |row| {
                            row.child(
                                div()
                                    .id(("preview-agent", i))
                                    .cursor_pointer()
                                    .child("Preview in Selection")
                                    .on_click(cx.listener(move |wb, _, window, cx| wb.preview_agent_replacement(i, window, cx))),
                            )
                        })
                        .when(turn.finished.as_ref().is_some_and(|s| !s.is_empty()) || !turn.answer.is_empty(), |row| {
                            row.child(
                                div()
                                    .id(("copy-answer", i))
                                    .cursor_pointer()
                                    .text_color(muted)
                                    .child("Copy")
                                    .on_click(cx.listener(move |wb, _, _, cx| {
                                        if let Some(turn) = wb.agent_chat.chats[provider as usize].turns.get(i) {
                                            cx.write_to_clipboard(gpui::ClipboardItem::new_string(
                                                turn.finished.as_ref().map_or_else(|| turn.answer.clone(), |s| s.to_string()),
                                            ));
                                        }
                                    })),
                            )
                        }),
                )
                .child(div().mb_3().child(turn.finished.clone().unwrap_or_else(|| turn.answer.clone().into())));
        }
        if busy {
            rows = rows.child(div().text_color(muted).child("Working…"));
        }
        if let Some(notice) = &session.notice {
            rows = rows.child(div().text_color(self.foreground_or("errorForeground")).child(notice.clone()));
        }
        let focused = chat.input_focus.is_focused(window);
        let input = div()
            .flex()
            .flex_1()
            .min_w_0()
            .h(px(54.))
            .bg(self.color("input.background"))
            .rounded_md()
            .p_1()
            .on_mouse_down(MouseButton::Left, cx.listener(|wb, _, window, cx| wb.focus_agent_chat(window, cx)))
            .child(self.input_text(
                InputId::AgentChat,
                InputLook {
                    password: false,
                    focused,
                    placeholder: Some("Ask a question · Shift+Enter for a new line".into()),
                },
                cx,
            ));
        let actions = div()
            .flex()
            .flex_col()
            .items_center()
            .child(self.debug_chip("agents-selection", "Add Selection", false, cx, |wb, window, cx| {
                wb.attach_agent_selection(window, cx)
            }))
            .child(
                self.debug_chip("agents-submit", if busy { "Stop" } else { "Send" }, true, cx, move |wb, window, cx| {
                    if let Some(cancel) = &wb.agent_chat.chats[provider as usize].cancel {
                        cancel.store(true, Ordering::Relaxed);
                    } else if !busy {
                        wb.send_agent_message(cx);
                        wb.focus_agent_chat(window, cx);
                    }
                }),
            );
        div()
            .size_full()
            .flex()
            .flex_col()
            .text_size(px(13.))
            .line_height(px(19.))
            .child(bar)
            .child(self.scrollable(LOG, None, rows, cx).flex_1())
            .child(div().flex().flex_none().items_center().gap_1().p_2().child(input).child(actions))
    }
}

#[cfg(test)]
mod tests {
    use super::super::islands::tests::{Folder, run, window};
    use super::*;

    #[gpui::test]
    fn agent_replacement_requires_confirmation_and_rejects_stale_edits(cx: &mut gpui::TestAppContext) {
        let folder = Folder::new("agent-preview");
        let (wb, cx) = window(&folder, "islands", cx);
        let path = folder.0.join("OzmaBot/api/auth.py");
        wb.update_in(cx, |wb, window, cx| wb.open_file_in_active_group("file", path, false, window, cx));
        cx.run_until_parked();
        run(&wb, "islecode.toolWindow.agents", cx);
        wb.update_in(cx, |wb, window, cx| {
            let editor = wb.editors.active_mut().unwrap();
            editor.move_to(crate::editor::Position::new(0, 0), false);
            editor.move_to(crate::editor::Position::new(0, 6), true);
            wb.attach_agent_selection(window, cx);
            assert!(wb.agent_chat.input.value.contains("auth.py:1-1\n```\nimport\n```"));
            let chat = &mut wb.agent_chat.chats[0];
            chat.turns.push(Turn {
                answer: "Try this:\n```python\nfrom\n```".into(),
                ..Default::default()
            });
            chat.finish(Ok(()));
            wb.preview_agent_replacement(0, window, cx);
        });
        cx.run_until_parked();
        let line = |cx: &mut gpui::VisualTestContext| wb.read_with(cx, |wb, _| wb.editors.active().unwrap().document().lines[0].clone());
        assert_eq!(line(cx), "import os");
        run(&wb, "refactorPreview.discard", cx);
        assert_eq!(line(cx), "import os");
        wb.update_in(cx, |wb, window, cx| wb.preview_agent_replacement(0, window, cx));
        run(&wb, "refactorPreview.apply", cx);
        assert_eq!(line(cx), "from os");
        wb.update_in(cx, |wb, window, cx| {
            let editor = wb.editors.active_mut().unwrap();
            editor.move_to(crate::editor::Position::new(0, 0), false);
            editor.move_to(crate::editor::Position::new(0, 4), true);
            wb.preview_agent_replacement(0, window, cx);
            wb.run_on_active_editor(|editor| editor.type_text("later"), cx);
        });
        run(&wb, "refactorPreview.apply", cx);
        assert_eq!(line(cx), "later os");
    }

    #[test]
    fn stopped_turn_is_not_replayed() {
        let mut session = Conversation::default();
        session.turns.push(Turn {
            question: "first".into(),
            finished: Some("answer".into()),
            complete: true,
            ..Default::default()
        });
        session.turns.push(Turn {
            question: "private".into(),
            answer: "partial".into(),
            ..Default::default()
        });
        session.cancel = Some(Arc::new(AtomicBool::new(true)));
        session.finish(Ok(()));
        let prompt = session.prompt("next");
        assert!(prompt.contains("answer") && prompt.ends_with("next"));
        assert!(!prompt.contains("private") && !prompt.contains("partial"));
    }

    #[gpui::test]
    fn agent_panel_preserves_drafts(cx: &mut gpui::TestAppContext) {
        let folder = Folder::new("agent-drafts");
        let (wb, cx) = window(&folder, "islands", cx);
        run(&wb, "islecode.toolWindow.agents", cx);
        cx.simulate_input("first");
        cx.simulate_keystrokes("shift-enter");
        cx.simulate_input("second");
        wb.update(cx, |wb, _| {
            assert!(wb.panel_view_visible(PANEL));
            assert_eq!(wb.agent_chat.input.value, "first\nsecond");
            wb.agent_chat.select(Provider::Claude);
            assert!(wb.agent_chat.input.value.is_empty());
            wb.agent_chat.input.insert(None, "separate");
            wb.agent_chat.select(Provider::Codex);
            assert_eq!(wb.agent_chat.input.value, "first\nsecond");
        });
    }
}
