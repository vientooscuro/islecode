//! The keybinding resolver targets the focused Debug Console even if its session has just ended.
//! Source editor commands would otherwise move or edit the active document behind the panel.

use gpui::{Context, Window};
use super::{InputId, Workbench};
use crate::input_box::Motion;

impl Workbench {
    pub(in crate::workbench) fn repl_edit_key(&mut self, command: &str, window: &mut Window, cx: &mut Context<Self>) -> bool {
        let id = InputId::DebugConsole;
        let action = command.strip_suffix("Select").unwrap_or(command);
        let extend = action != command;
        let motion = match action {
            "cursorUp" | "cursorDown" => {
                if let Some((target, _)) = self.input_vertical_target(id, action == "cursorDown") {
                    self.edit_input_box(id, window, cx, |input| {
                        input.select(if extend { input.selection.0 } else { target }, target);
                    });
                }
                return true;
            }
            "cursorLeft" | "deleteLeft" => Motion::Left,
            "cursorRight" | "deleteRight" => Motion::Right,
            "cursorWordLeft" | "cursorWordPartLeft" | "cursorWordAccessibilityLeft" | "deleteWordLeft" | "deleteWordPartLeft" => Motion::WordLeft,
            "cursorWordEndRight" | "cursorWordRight" | "cursorWordPartRight" | "cursorWordAccessibilityRight" | "deleteWordRight" | "deleteWordPartRight" => Motion::WordRight,
            "cursorHome" | "cursorLineStart" | "deleteAllLeft" => Motion::Home,
            "cursorEnd" | "cursorLineEnd" | "deleteAllRight" => Motion::End,
            "cursorPageUp" | "cursorTop" => Motion::ValueStart,
            "cursorPageDown" | "cursorBottom" => Motion::ValueEnd,
            "cancelSelection" => {
                self.edit_input_box(id, window, cx, |input| input.select(input.selection.1, input.selection.1));
                return true;
            }
            "cursorUndo" | "cursorRedo" | "removeSecondaryCursors" | "scrollLineDown" | "scrollLineUp" | "scrollPageDown" | "scrollPageUp" => return true,
            _ if action.starts_with("cursorColumnSelect") => return true,
            "editor.action.transposeLetters" => {
                self.edit_input_box(id, window, cx, |input| {
                    let (anchor, caret) = input.selection;
                    if anchor != caret || caret == 0 {
                        return;
                    }
                    let mut chars = input.value.chars().skip(caret.saturating_sub(2));
                    let previous = (caret >= 2).then(|| chars.next()).flatten();
                    let left = chars.next();
                    let pair = match (left, chars.next()) {
                        (Some(left), Some(right)) if right != '\n' => Some((caret + 1, left, right)),
                        (Some(right), _) => previous.map(|left| (caret, left, right)),
                        _ => None,
                    };
                    if let Some((end, left, right)) = pair {
                        input.insert_separate(Some(end - 2..end), &format!("{right}{left}"));
                    }
                });
                return true;
            }
            "lineBreakInsert" if self.lldb_input_active() => {
                self.edit_input_box(id, window, cx, |input| input.insert_separate(None, "\n"));
                return true;
            }
            "expandLineSelection" | "editor.action.deleteLines" => {
                self.edit_input_box(id, window, cx, |input| {
                    let selected = input.selected_range();
                    let delete = action == "editor.action.deleteLines";
                    let mut start = 0;
                    let mut end = 0;
                    let mut newline = false;
                    // linesOperations.ts _getLinesToRemove excludes the line at a selection ending in column one.
                    let last = if delete && !selected.is_empty() { selected.end - 1 } else { selected.end };
                    for (offset, ch) in input.value.chars().enumerate() {
                        end = offset + 1;
                        if ch == '\n' {
                            if offset < selected.start {
                                start = end;
                            }
                            if offset >= last {
                                newline = true;
                                break;
                            }
                        }
                    }
                    if delete {
                        if !newline {
                            start = start.saturating_sub(1);
                        }
                        input.insert_separate(Some(start..end), "");
                    } else {
                        input.select(start, end);
                    }
                });
                return true;
            }
            _ => return false,
        };
        self.edit_input_box(id, window, cx, |input| {
            if action.starts_with("delete") {
                input.delete(motion);
            } else {
                input.move_caret(motion, extend);
            }
        });
        true
    }
}
