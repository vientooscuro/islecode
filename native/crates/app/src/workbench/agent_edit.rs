//! Edit with Agent: the user says in a field above the selected lines what to do with them, an agent answers once
//! (agent_chat/quick.rs), and its lines show in place as a change. Only Accept puts them in the document, as one undo
//! step. Not a port of upstream's inline chat, which is removed (port/notes.md, "Edit with Agent").

use std::collections::HashMap;
use std::ops::Range;
use std::rc::Rc;
use std::sync::Arc;

use futures::StreamExt;
use futures::stream::LocalBoxStream;
use gpui::{App, AppContext, Context, FocusHandle, Keystroke, SharedString, Task, Window};
use serde_json::{Value, json};

use super::Workbench;
use super::agent_chat::QuickEvent;
use super::editor_message::MessagePart;
use super::input_box_view::InputView;
use super::model_events::Cursor;
use crate::commands::Outcome;
use crate::contextkey::KeyContext;
use crate::editor::folding::set_collapse_state_levels_down;
use crate::editor::{OpenEditor, Position, Reveal, Selection};
use crate::input_box::InputBox;

mod prompt;
mod proposal;
#[cfg(test)]
pub(super) mod tests;

use prompt::{Question, Try};
pub(in crate::workbench) use proposal::Proposal;
use proposal::{Layout, Refusal};

pub(super) const EDIT: &str = "islecode.agents.edit";
pub(super) const ACCEPT: &str = "islecode.agents.edit.accept";
pub(super) const REJECT: &str = "islecode.agents.edit.reject";
/// The undo step, and the name of the field.
pub(super) const LABEL: &str = "Edit with Agent";
/// The buttons of the field.
pub(super) const BAR: &str = "agent-edit";

/// The height of the field's zone, and what a remark adds to it.
const FIELD_HEIGHT: f32 = 40.;
pub(super) const REMARK_LINE: f32 = 18.;
const REMARK_LINES: usize = 6;
const REMARK_PADDING: f32 = 8.;
/// The width that a character of a remark takes, for the lines it needs.
const REMARK_CHAR: f32 = 6.5;

/// Sends a prompt. Dropping the stream stops the request.
type Ask = Rc<dyn Fn(&Workbench, &str, &App) -> Result<LocalBoxStream<'static, QuickEvent>, String>>;

pub(super) struct AgentEdits {
    pub(super) edit: Option<AgentEdit>,
    pub(super) view: InputView,
    pub(super) focus: FocusHandle,
    /// By editor, for the next time there.
    kept: HashMap<u32, Kept>,
    ask: Ask,
}

/// What an edit that ended without Accept leaves behind.
struct Kept {
    instruction: String,
    /// The answer that was not taken, with the lines it was for.
    tried: Option<(Arc<Vec<String>>, Try)>,
}

pub(super) struct AgentEdit {
    /// `OpenEditor::model_id`, and the version of the text the edit is for.
    pub(super) editor: u32,
    version: u32,
    /// The whole lines to replace, and their text.
    lines: Range<usize>,
    old: Arc<Vec<String>>,
    /// The user's selection, which an answer takes away and Reject gives back.
    selection: Selection,
    pub(super) zone: u32,
    pub(super) input: InputBox,
    /// The instruction of the last request.
    sent: String,
    tried: Option<Try>,
    pub(super) phase: Phase,
}

pub(super) enum Phase {
    /// Nothing is sent.
    Asking,
    /// Dropping the task stops the request.
    Running { _request: Task<()> },
    /// The agent's words in place of code, or why there is no answer.
    Remark(SharedString),
    Ready(Proposal),
}

/// The lines an edit would replace.
struct Target {
    editor: u32,
    version: u32,
    lines: Range<usize>,
    old: Vec<String>,
    selection: Selection,
}

impl AgentEdits {
    pub(super) fn new(cx: &mut Context<Workbench>) -> AgentEdits {
        let ask: Ask = Rc::new(|workbench, prompt, cx| {
            let run = workbench.ask_quick(prompt, Vec::new(), cx)?;
            // The stream owns the run, whose drop stops the agent.
            Ok(futures::stream::unfold(run, |mut run| async move { run.events.next().await.map(|event| (event, run)) }).boxed_local())
        });
        AgentEdits { edit: None, view: InputView::default(), focus: cx.focus_handle().tab_stop(true), kept: HashMap::new(), ask }
    }
}

impl AgentEdit {
    pub(super) fn proposal(&self) -> Option<&Proposal> {
        match &self.phase {
            Phase::Ready(proposal) => Some(proposal),
            _ => None,
        }
    }

    /// The answer on the screen, which the user is about to turn down.
    fn answered(&self) -> Option<Try> {
        let answer = match &self.phase {
            Phase::Ready(proposal) => proposal.lines.join("\n"),
            _ => return self.tried.clone(),
        };
        Some(Try { instruction: self.sent.clone(), answer })
    }

    fn zones(&self) -> impl Iterator<Item = u32> {
        std::iter::once(self.zone).chain(self.blocks())
    }

    fn blocks(&self) -> impl Iterator<Item = u32> {
        self.proposal().into_iter().flat_map(|proposal| proposal.blocks.iter().map(|block| block.zone))
    }
}

/// The whole lines of the selection. One that ends at the start of a line leaves that line out.
fn whole_lines(selection: Selection) -> Range<usize> {
    let (start, end) = (selection.start(), selection.end());
    let last = if end.line > start.line && end.column == 0 { end.line - 1 } else { end.line };
    start.line..last + 1
}

/// What replaces `lines` of the document: `None` takes the lines out with one of their line breaks.
fn replacement(document: &[String], lines: &Range<usize>, text: Option<String>) -> (Position, Position, String) {
    let end_of = |line: usize| Position::new(line, document[line].chars().count());
    match text {
        Some(text) => (Position::new(lines.start, 0), end_of(lines.end - 1), text),
        None if lines.end < document.len() => (Position::new(lines.start, 0), Position::new(lines.end, 0), String::new()),
        None if lines.start > 0 => (end_of(lines.start - 1), end_of(lines.end - 1), String::new()),
        None => (Position::new(0, 0), end_of(lines.end - 1), String::new()),
    }
}

impl Workbench {
    pub(super) fn register_agent_edit(&mut self) {
        self.commands.register(ACCEPT, |workbench, _, window, cx| {
            workbench.accept_agent_edit(window, cx);
            Outcome::done()
        });
        self.commands.register(REJECT, |workbench, _, window, cx| {
            workbench.reject_agent_edit(window, cx);
            Outcome::done()
        });
    }

    /// The keys of Accept and Reject. An editor without an edit has none of them, which reads as false.
    pub(super) fn agent_edit_context(&self, window: &Window, context: &mut KeyContext) {
        let Some(edit) = &self.agent_edits.edit else { return };
        if self.editors.active().is_none_or(|editor| editor.model_id != edit.editor) {
            return;
        }
        context.insert("agentEditVisible".into(), json!(true));
        context.insert("agentEditReady".into(), json!(edit.proposal().is_some()));
        context.insert("agentEditFocus".into(), json!(self.agent_edit_focused(window)));
        if self.agent_edits.focus.is_focused(window) {
            context.insert("inputFocus".into(), json!(true));
        }
    }

    /// The field or one of its buttons has the focus.
    pub(super) fn agent_edit_focused(&self, window: &Window) -> bool {
        self.agent_edits.edit.is_some() && (self.agent_edits.focus.is_focused(window) || self.focused_action_bar(window) == Some(BAR))
    }

    /// Only the part with the editors draws the edit.
    fn redraw_agent_edit(&self, cx: &mut Context<Self>) {
        if self.auxiliary_windows.part_ids().next().is_some() { cx.notify() } else { self.notify_editor_view(cx) }
    }

    fn agent_edit_target(&self) -> Result<Target, &'static str> {
        const NO_FILE: &str = "Open a file in an editor of its own to edit it with an agent.";
        let editor = self.editors.active().filter(|editor| editor.document().scheme == "file").ok_or(NO_FILE)?;
        // The sides of a diff and the editors in a peek view have zones of their own.
        if self.editors.active_tab().is_none_or(|tab| tab.model_id != editor.model_id) {
            return Err(NO_FILE);
        }
        if !self.workspace_trust.is_trusted() {
            return Err("Trust the workspace to use an agent here.");
        }
        if self.active_editor_readonly().is_some() {
            return Err("The file is read-only.");
        }
        let [selection] = editor.selections[..] else { return Err("Select one range. An agent edits one place at a time.") };
        let document = editor.document();
        if self.agent_file_root(&document.path).is_none() {
            return Err("The file is private or outside of the open folders, so it does not go to an agent.");
        }
        let lines = whole_lines(selection);
        if let Some(reason) = prompt::refuse(&document.lines[lines.clone()]) {
            return Err(reason);
        }
        Ok(Target { editor: editor.model_id, version: editor.text_model().version_id, old: document.lines[lines.clone()].to_vec(), lines, selection })
    }

    /// Shows the field above the selected lines, or above the caret's line. One edit at a time: another one ends the
    /// first and stops its request.
    pub(super) fn start_agent_edit(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let target = match self.agent_edit_target() {
            Ok(target) => target,
            Err(reason) => {
                match self.editors.active().is_some_and(|editor| editor.document().scheme == "file") {
                    true => self.show_editor_message(vec![MessagePart::text(reason)], cx),
                    false => self.notify_warning(reason),
                }
                return cx.notify();
            }
        };
        let shown = self.agent_edits.edit.as_ref().is_some_and(|edit| {
            let inside = target.selection.is_empty() && edit.lines.contains(&target.lines.start);
            (edit.editor, edit.version) == (target.editor, target.version) && (edit.lines == target.lines || inside)
        });
        if shown {
            return window.focus(&self.agent_edits.focus, cx);
        }
        self.end_agent_edit(cx);
        let kept = self.agent_edits.kept.get(&target.editor);
        let mut input = InputBox::new(kept.map(|kept| kept.instruction.clone()).unwrap_or_default());
        input.select_all();
        let tried = kept.and_then(|kept| kept.tried.as_ref()).filter(|(old, _)| **old == target.old).map(|(_, tried)| tried.clone());
        let viewport = self.editors.viewport;
        let editor = self.editors.active_mut().expect("the target is the active editor");
        let zone = editor.add_view_zone_before(target.lines.start, FIELD_HEIGHT);
        let mut scrolled = false;
        if let Some(top) = editor.view_zone_top(zone, viewport).filter(|_| viewport.height > 0.) {
            let highest = top - viewport.sticky_scroll_lines as f32 * viewport.line_height;
            let lowest = top + FIELD_HEIGHT + viewport.line_height - viewport.height;
            if editor.scroll.top > highest || editor.scroll.top < lowest {
                scrolled = editor.set_scroll(highest, editor.scroll.left, viewport);
            }
        }
        let Target { editor, version, lines, old, selection } = target;
        self.agent_edits.edit = Some(AgentEdit { editor, version, lines, old: Arc::new(old), selection, zone, input, sent: String::new(), tried, phase: Phase::Asking });
        self.agent_edits.view.reset();
        window.focus(&self.agent_edits.focus, cx);
        if scrolled {
            self.editor_scrolled(cx);
        }
        cx.notify();
    }

    /// The edit's editor, while it shows the text the edit is for.
    fn agent_edit_editor(&self) -> Option<&OpenEditor> {
        let edit = self.agent_edits.edit.as_ref().filter(|_| self.workspace_trust.is_trusted())?;
        self.editors.all_tabs().find(|editor| editor.model_id == edit.editor).filter(|editor| editor.text_model().version_id == edit.version)
    }

    /// Takes the edit and its zones away and stops its request. The instruction stays for the next time.
    fn end_agent_edit(&mut self, cx: &mut Context<Self>) -> Option<AgentEdit> {
        let edit = self.agent_edits.edit.take()?;
        // A closed file can stay open without a tab, with its zones.
        if let Some(editor) = self.editors.any_code_editor_mut(edit.editor) {
            edit.zones().for_each(|zone| editor.remove_view_zone(zone));
        }
        let AgentEdits { kept, view, .. } = &mut self.agent_edits;
        view.reset();
        let editors = &self.editors;
        kept.retain(|id, _| *id != edit.editor && editors.all_tabs().any(|editor| editor.model_id == *id));
        kept.insert(edit.editor, Kept { instruction: edit.input.value.clone(), tried: edit.answered().map(|tried| (edit.old.clone(), tried)) });
        self.redraw_agent_edit(cx);
        Some(edit)
    }

    /// Escape and the Reject button. The user's selection comes back.
    pub(super) fn reject_agent_edit(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let current = self.agent_edit_editor().is_some();
        let Some(edit) = self.end_agent_edit(cx) else { return };
        window.focus(&self.editor_focus, cx);
        let caret = Selection::caret(Position::new(edit.lines.start, 0));
        if current && edit.proposal().is_some() && edit.selection != caret {
            self.move_agent_edit_cursor(edit.editor, caret, edit.selection, cx);
        }
    }

    /// Selects `to` in the editor unless the user moved the cursor away from `from`.
    fn move_agent_edit_cursor(&mut self, editor: u32, from: Selection, to: Selection, cx: &mut Context<Self>) {
        let Some(open) = self.editors.any_code_editor_mut(editor).filter(|open| open.selections == [from]) else { return };
        open.set_selections(vec![to]);
        if self.editors.active().is_some_and(|active| active.model_id == editor) {
            self.cursor_position_changed(Cursor { moved: true, source: "api", reveal: Reveal::Nothing }, cx);
        }
    }

    /// Stops the request and keeps the field.
    pub(super) fn stop_agent_edit(&mut self, cx: &mut Context<Self>) {
        if let Some(edit) = self.agent_edits.edit.as_mut().filter(|edit| matches!(edit.phase, Phase::Running { .. })) {
            edit.phase = Phase::Asking;
            self.redraw_agent_edit(cx);
        }
    }

    /// On each render: a changed text, a closed editor or a folder without trust ends the edit.
    pub(super) fn follow_agent_edit(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.agent_edits.edit.is_none() {
            return;
        }
        let Some(id) = self.agent_edit_editor().map(|editor| editor.model_id) else {
            let focused = self.agent_edit_focused(window);
            self.end_agent_edit(cx);
            if focused {
                window.focus(&self.editor_focus, cx);
            }
            return;
        };
        let line_height = self.editors.viewport.line_height;
        let Some(proposal) = self.agent_edits.edit.as_mut().and_then(|edit| match &mut edit.phase {
            Phase::Ready(proposal) => Some(proposal),
            _ => None,
        }) else { return };
        let Some(editor) = self.editors.any_code_editor_mut(id) else { return };
        // The rows wrap at the width the editor has now.
        if !proposal.layout.is_of(editor) {
            proposal.layout = Layout::of(editor);
            proposal.lay_out();
        }
        for block in &proposal.blocks {
            if let Some(zone) = editor.view_zones.iter_mut().find(|zone| zone.id == block.zone) {
                zone.height = block.rows.len() as f32 * line_height;
            }
        }
    }

    /// A key of the field that no keybinding took. True keeps it from the editor around the field.
    pub(super) fn agent_edit_key(&mut self, keystroke: &Keystroke, window: &mut Window, cx: &mut Context<Self>) -> bool {
        match keystroke.key.as_str() {
            "enter" if keystroke.modifiers.secondary(cx) && self.agent_edits.edit.as_ref().is_some_and(|edit| edit.proposal().is_some()) => self.accept_agent_edit(window, cx),
            "enter" => self.send_agent_edit(cx),
            "escape" => self.reject_agent_edit(window, cx),
            "tab" => _ = self.move_tab_focus(keystroke.modifiers.shift, window, cx),
            _ => return false,
        }
        true
    }

    pub(super) fn edit_agent_edit_input(&mut self, change: impl FnOnce(&mut InputBox), cx: &mut Context<Self>) {
        if let Some(edit) = self.agent_edits.edit.as_mut() {
            change(&mut edit.input);
            self.redraw_agent_edit(cx);
        }
    }

    /// Sends the instruction, with the answer the user did not take when there is one. A running request stays the only one.
    pub(super) fn send_agent_edit(&mut self, cx: &mut Context<Self>) {
        let Some(edit) = self.agent_edits.edit.as_ref().filter(|edit| !matches!(edit.phase, Phase::Running { .. }) && !edit.input.value.trim().is_empty()) else { return };
        let Some(editor) = self.agent_edit_editor() else {
            self.end_agent_edit(cx);
            return;
        };
        let instruction = edit.input.value.trim().to_owned();
        let tried = edit.answered();
        let (id, first, old) = (edit.editor, edit.lines.start, edit.old.clone());
        let document = editor.document();
        let path = document.path.clone();
        let asked = self.agent_file_root(&path).ok_or_else(|| "The file does not go to an agent any more.".to_owned()).and_then(|root| {
            let relative = path.strip_prefix(&root).unwrap_or(&path).to_string_lossy().replace('\\', "/");
            let question = Question { instruction: &instruction, path: &relative, language: &document.language_id, indentation: document.indentation, lines: &document.lines, selected: edit.lines.clone(), tried: tried.as_ref() };
            Ok((prompt::prompt(&question)?, root))
        });
        drop(document);
        self.remove_agent_edit_blocks(id);
        let edit = self.agent_edits.edit.as_mut().expect("checked above");
        (edit.sent, edit.tried) = (instruction, tried);
        let (prompt, root) = match asked {
            Ok(asked) => asked,
            Err(reason) => return self.show_agent_edit_answer(Err(reason.into()), cx),
        };
        let task = cx.spawn(async move |workbench, cx| {
            // A link can lead out of the folder.
            let allowed = cx.background_spawn(async move { super::agent_tree::attachment_path_allowed(&root, &path) }).await;
            let asked = workbench.update(cx, |workbench, cx| match allowed {
                true => (workbench.agent_edits.ask.clone())(workbench, &prompt, cx),
                false => Err("Save the file in an open folder first. An agent gets only files of the project.".into()),
            });
            let answer = match asked {
                Ok(Ok(events)) => whole_answer(events).await,
                Ok(Err(reason)) => Err(reason),
                Err(_) => return,
            };
            let layout = workbench.read_with(cx, |workbench, _| workbench.agent_edit_editor().map(Layout::of));
            let Ok(layout) = layout else { return };
            let result = match (answer, layout) {
                (Ok(answer), Some(layout)) => cx.background_spawn(async move { Proposal::read(&answer, &old, first, layout) }).await,
                // The text changed or the editor closed: the answer has no place any more.
                (Ok(_), None) => return,
                (Err(reason), _) => Err(reason.into()),
            };
            let _ = workbench.update(cx, |workbench, cx| workbench.show_agent_edit_answer(result, cx));
        });
        // Dropping the task drops the request with it, so no late answer comes back.
        self.agent_edits.edit.as_mut().expect("checked above").phase = Phase::Running { _request: task };
        self.set_agent_edit_height(cx);
    }

    fn remove_agent_edit_blocks(&mut self, editor: u32) {
        let blocks: Vec<u32> = self.agent_edits.edit.iter().flat_map(AgentEdit::blocks).collect();
        if let Some(editor) = self.editors.any_code_editor_mut(editor) {
            blocks.into_iter().for_each(|zone| editor.remove_view_zone(zone));
        }
    }

    fn show_agent_edit_answer(&mut self, result: Result<Proposal, Refusal>, cx: &mut Context<Self>) {
        if self.agent_edit_editor().is_none() {
            self.end_agent_edit(cx);
            return;
        }
        let line_height = self.editors.viewport.line_height;
        let Some(edit) = self.agent_edits.edit.as_mut() else { return };
        // The next words replace the ones that were sent, unless the user typed on.
        if edit.input.value.trim() == edit.sent {
            edit.input.select_all();
        }
        match result {
            Err(Refusal { remark, answer }) => {
                // The user can answer the agent's words, so they go along the next time.
                if let Some(answer) = answer {
                    edit.tried = Some(Try { instruction: edit.sent.clone(), answer });
                }
                edit.phase = Phase::Remark(remark.clone().into());
                self.announce_agent_edit(&remark, cx);
            }
            Ok(mut proposal) => {
                let (id, lines, selection) = (edit.editor, edit.lines.clone(), edit.selection);
                let editor = self.editors.any_code_editor_mut(id).expect("checked above");
                if editor.folding.has_hidden() {
                    let shown: Vec<usize> = (lines.start + 1..=lines.end).collect();
                    set_collapse_state_levels_down(&mut editor.folding, false, usize::MAX, Some(&shown));
                }
                for block in &mut proposal.blocks {
                    let anchor = block.after.checked_sub(1).map(|line| Position::new(line, editor.document().lines[line].chars().count()));
                    block.zone = editor.add_view_zone(anchor, block.rows.len() as f32 * line_height);
                }
                edit.phase = Phase::Ready(proposal);
                // The selection's color would cover the change's.
                self.move_agent_edit_cursor(id, selection, Selection::caret(Position::new(lines.start, 0)), cx);
                self.announce_agent_edit("Change ready", cx);
            }
        }
        self.set_agent_edit_height(cx);
    }

    fn announce_agent_edit(&mut self, message: &str, cx: &mut Context<Self>) {
        self.aria_status(message);
        // The live region is in the root, which a part's redraw leaves alone.
        self.redraw_root(cx);
    }

    /// The field's zone is as high as what it shows.
    fn set_agent_edit_height(&mut self, cx: &mut Context<Self>) {
        let width = self.editors.viewport.width;
        let Some(edit) = &self.agent_edits.edit else { return };
        let height = match &edit.phase {
            Phase::Remark(remark) => FIELD_HEIGHT + REMARK_PADDING + remark_lines(remark, width) as f32 * REMARK_LINE,
            _ => FIELD_HEIGHT,
        };
        let (id, zone) = (edit.editor, edit.zone);
        if let Some(zone) = self.editors.any_code_editor_mut(id).and_then(|editor| editor.view_zones.iter_mut().find(|open| open.id == zone)) {
            zone.height = height;
        }
        self.redraw_agent_edit(cx);
    }

    /// Puts the agent's lines in the document as one undo step.
    pub(super) fn accept_agent_edit(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(edit) = self.agent_edits.edit.as_ref() else { return };
        let Some(proposal) = edit.proposal() else { return };
        let Some(editor) = self.agent_edit_editor() else {
            self.end_agent_edit(cx);
            return;
        };
        if self.document_readonly(editor) {
            self.notify_warning("The file is read-only now, so the change stays out of it.");
            return cx.notify();
        }
        let document = editor.document();
        let text = (!proposal.lines.is_empty()).then(|| proposal.lines.join("\n"));
        let (start, end, text) = replacement(&document.lines, &edit.lines, text);
        let range = super::rename::range_value(&document.lines, start, end);
        let change = json!([{ "resource": document.uri(), "versionId": edit.version, "textEdit": { "range": range, "text": text } }]);
        drop(document);
        let id = edit.editor;
        if let Err(error) = self.apply_workspace_text_edits(&change, &Value::Null, files::operations::new_undo_group(), Some(LABEL), cx) {
            self.notify_warning(error["message"].as_str().unwrap_or("The change could not be applied."));
            return cx.notify();
        }
        self.end_agent_edit(cx);
        self.agent_edits.kept.remove(&id);
        window.focus(&self.editor_focus, cx);
    }

    /// The change that `editor` shows over its lines.
    pub(super) fn agent_edit_diff(&self, editor: &OpenEditor) -> Option<&diff::LinesDiff> {
        let edit = self.agent_edits.edit.as_ref().filter(|edit| edit.editor == editor.model_id)?;
        Some(&edit.proposal()?.diff)
    }
}

async fn whole_answer(mut events: LocalBoxStream<'static, QuickEvent>) -> Result<String, String> {
    while let Some(event) = events.next().await {
        // The change needs the whole answer: half of it would show lines as removed that only did not come yet.
        if let QuickEvent::Done(result) = event {
            return result;
        }
    }
    Err("The agent stopped.".into())
}

/// The lines a remark takes in an editor of `width`. A longer one scrolls.
fn remark_lines(remark: &str, width: f32) -> usize {
    let columns = ((width - 40.) / REMARK_CHAR).max(20.) as usize;
    remark.lines().map(|line| line.chars().count().div_ceil(columns).max(1)).sum::<usize>().clamp(1, REMARK_LINES)
}
