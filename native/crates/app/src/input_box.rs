//! The text of an input element (base/browser/ui/inputbox/inputBox.ts; the find widget's textareas hold lines): the value, its selection
//! as the browser keeps it, and the element's own undo. The quick input and the Explorer's inline editor
//! each own one; workbench/input_box_view.rs draws it and maps keys to these edits.

use std::fmt;

use zeroize::Zeroize;

/// Caret moves of a text input (macOS: Option+arrow by word, Cmd+Left and Right to the line's ends, Cmd+Up and
/// Down to the value's).
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Motion {
    Left,
    Right,
    WordLeft,
    WordRight,
    Home,
    End,
    ValueStart,
    ValueEnd,
}

/// The replacement emitted by a single native text command for an editor that owns its
/// history. Offsets are Unicode scalars, as in InputBox::selection.
#[derive(Clone, Debug)]
pub(crate) enum InputChange {
    Replace {
        removed: std::ops::Range<usize>,
        inserted: usize,
        coalesced: bool,
    },
    Undo {
        redo: bool,
    },
}

#[derive(Clone, Debug)]
enum History {
    Local {
        undo: Vec<(String, (usize, usize))>,
        redo: Vec<(String, (usize, usize))>,
    },
    External(Option<InputChange>),
}

impl Default for History {
    fn default() -> Self {
        Self::Local { undo: vec![], redo: vec![] }
    }
}

#[derive(Clone, Default)]
pub struct InputBox {
    pub value: String,
    /// Anchor and caret, char offsets into `value`.
    pub selection: (usize, usize),
    /// Values and selections before each edit, a run of typing as one step.
    history: History,
    typing: bool,
    secret: bool,
}

/// A secret shows that it is one, not its value.
impl fmt::Debug for InputBox {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        if self.secret {
            return f.write_str("InputBox(secret)");
        }
        f.debug_struct("InputBox").field("value", &self.value).field("selection", &self.selection).field("history", &self.history).field("typing", &self.typing).finish()
    }
}

impl InputBox {
    pub fn new(value: String) -> InputBox {
        InputBox { value, ..InputBox::default() }
    }

    /// The input of a password: no undo, and each value is wiped when an edit replaces it. Its owner calls
    /// [`Self::take`] or [`Self::wipe`] when it is done.
    #[cfg_attr(not(target_os = "macos"), allow(dead_code, reason = "only the Apple Accounts page has a password of its own"))]
    pub fn secret() -> InputBox {
        InputBox { secret: true, ..InputBox::default() }
    }

    pub fn is_secret(&self) -> bool {
        self.secret
    }

    /// The value itself, not a copy. The input is empty after it.
    #[cfg_attr(not(target_os = "macos"), allow(dead_code, reason = "only the Apple Accounts page has a password of its own"))]
    pub fn take(&mut self) -> String {
        self.selection = (0, 0);
        std::mem::take(&mut self.value)
    }

    #[cfg_attr(not(target_os = "macos"), allow(dead_code, reason = "only the Apple Accounts page has a password of its own"))]
    pub fn wipe(&mut self) {
        self.take().zeroize();
    }

    /// `insert` in one buffer of the final size: a growing one leaves copies behind.
    fn insert_secret(&mut self, range: std::ops::Range<usize>, text: &str) {
        let (end, end_byte) = self.char_offset_to_byte(range.end);
        let (start, start_byte) = self.char_offset_to_byte(range.start.min(end));
        let mut value = String::with_capacity(self.value.len() + text.len());
        [&self.value[..start_byte], text, &self.value[end_byte..]].into_iter().for_each(|part| value.push_str(part));
        std::mem::replace(&mut self.value, value).zeroize();
        let caret = start + text.chars().count();
        self.selection = (caret, caret);
    }

    /// Use the same selection, IME and keyboard machinery for a projection of a richer
    /// document. Its owner records a single undo step including any formatting changes.
    pub(crate) fn edit_external(&mut self, edit: impl FnOnce(&mut Self)) -> Option<InputChange> {
        let selection = self.selection;
        let local = std::mem::replace(&mut self.history, History::External(None));
        edit(self);
        let History::External(change) = std::mem::replace(&mut self.history, local) else {
            return None;
        };
        if change.is_none() && self.selection != selection {
            self.typing = false;
        }
        change
    }

    pub(crate) fn finish_typing(&mut self) {
        self.typing = false;
    }

    /// Assigning the element's value: the caret goes to its end.
    pub fn set_value(&mut self, value: String) {
        if let History::External(change) = &mut self.history {
            *change = Some(InputChange::Replace {
                removed: 0..self.value.chars().count(),
                inserted: value.chars().count(),
                coalesced: false,
            });
            self.typing = false;
        }
        if self.secret {
            self.value.zeroize();
        }
        self.value = value;
        let end = self.len();
        self.selection = (end, end);
    }

    pub fn len(&self) -> usize {
        self.value.chars().count()
    }

    /// `setSelectionRange`, clamped to the value.
    pub fn select(&mut self, start: usize, end: usize) {
        let len = self.len();
        self.selection = (start.min(len), end.min(len));
    }

    pub fn selected_range(&self) -> std::ops::Range<usize> {
        self.selection.0.min(self.selection.1)..self.selection.0.max(self.selection.1)
    }

    /// Typing or pasting: the text replaces the selection (or `range`, char offsets) and the caret goes after it.
    pub fn insert(&mut self, range: Option<std::ops::Range<usize>>, text: &str) {
        let range = range.unwrap_or_else(|| self.selected_range());
        if self.secret {
            return self.insert_secret(range, text);
        }
        let typing = range.is_empty() && !text.is_empty();
        let chars: Vec<char> = self.value.chars().collect();
        let end = range.end.min(chars.len());
        let start = range.start.min(end);
        let inserted = text.chars().count();
        let coalesced = typing && self.typing;
        match &mut self.history {
            History::Local { undo, redo } => {
                if !coalesced {
                    undo.push((self.value.clone(), self.selection));
                }
                redo.clear();
            }
            History::External(change) => {
                *change = Some(InputChange::Replace {
                    removed: start..end,
                    inserted,
                    coalesced,
                })
            }
        }
        self.typing = typing;
        self.value = chars[..start].iter().copied().chain(text.chars()).chain(chars[end..].iter().copied()).collect();
        let caret = start + inserted;
        self.selection = (caret, caret);
    }

    /// Keep pasted text and explicit line breaks separate from typing on either side.
    pub fn insert_separate(&mut self, range: Option<std::ops::Range<usize>>, text: &str) {
        self.typing = false;
        self.insert(range, text);
        self.typing = false;
    }

    /// Another replace of the edit just made, as at a second cursor: one undo takes back both, and the selection stays on
    /// its text.
    pub fn replace_too(&mut self, range: std::ops::Range<usize>, text: &str) {
        let chars: Vec<char> = self.value.chars().collect();
        self.value = chars[..range.start].iter().copied().chain(text.chars()).chain(chars[range.end..].iter().copied()).collect();
        let length = text.chars().count();
        let moved = |at: usize| if at >= range.end { at - range.len() + length } else { at.min(range.start + length) };
        self.selection = (moved(self.selection.0), moved(self.selection.1));
    }

    /// `pushStackElement`: the next edit is an undo step of its own.
    pub fn push_undo_stop(&mut self) {
        self.typing = false;
    }

    /// Moves the caret, or with `extend` the selection's moving end.
    pub fn move_caret(&mut self, motion: Motion, extend: bool) {
        let range = self.selected_range();
        let target = match motion {
            // Without shift an arrow collapses a selection to the side it points to.
            Motion::Left if !extend && !range.is_empty() => range.start,
            Motion::Right if !extend && !range.is_empty() => range.end,
            _ => self.motion_target(motion),
        };
        self.selection = if extend { (self.selection.0, target) } else { (target, target) };
        self.typing = false;
    }

    /// How many undo steps there are: the chat draft associates workspace context with them, a snippet session its edits.
    pub(crate) fn undo_depth(&self) -> usize {
        match &self.history {
            History::Local { undo, .. } => undo.len(),
            History::External(_) => 0,
        }
    }

    pub(crate) fn redo_value(&self) -> Option<&str> {
        match &self.history {
            History::Local { redo, .. } => redo.last().map(|(value, _)| value.as_str()),
            History::External(_) => None,
        }
    }

    /// Cmd+Z and Shift+Cmd+Z in the input element.
    pub fn undo(&mut self, redo: bool) {
        let (from, to) = match &mut self.history {
            History::External(change) => {
                *change = Some(InputChange::Undo { redo });
                self.typing = false;
                return;
            }
            History::Local { undo, redo: next } => {
                if redo {
                    (next, undo)
                } else {
                    (undo, next)
                }
            }
        };
        let Some((value, selection)) = from.pop() else { return };
        to.push((std::mem::replace(&mut self.value, value), self.selection));
        self.typing = false;
        self.selection = selection;
    }

    pub fn caret_at_end(&self) -> bool {
        let end = self.len();
        self.selection == (end, end)
    }

    /// Backspace and Delete with their word and line variants: the selection, else up to the motion's target.
    pub fn delete(&mut self, motion: Motion) {
        let range = self.selected_range();
        if range.is_empty() {
            let target = match motion {
                Motion::Left => {
                    let chars: Vec<char> = self.value.chars().collect();
                    crate::editor::graphemes::left_delete_offset(range.start.min(chars.len()), &chars)
                }
                _ => self.motion_target(motion),
            };
            self.insert(Some(target.min(range.start)..target.max(range.start)), "");
        } else {
            self.insert(Some(range), "");
        }
    }

    pub fn select_all(&mut self) {
        self.selection = (0, self.len());
    }

    /// A double click: the word at `index`.
    pub fn select_word_at(&mut self, index: usize) {
        self.selection = (index, index);
        self.move_caret(Motion::WordLeft, false);
        self.move_caret(Motion::WordRight, true);
    }

    pub fn selected_text(&self) -> String {
        let range = self.selected_range();
        self.value.chars().skip(range.start).take(range.len()).collect()
    }

    /// Returns `(clamped_char_index, byte_offset)` for `char_index` without allocating.
    fn char_offset_to_byte(&self, char_index: usize) -> (usize, usize) {
        let mut count = 0;
        for (byte, _) in self.value.char_indices() {
            if count == char_index {
                return (count, byte);
            }
            count += 1;
        }
        (count, self.value.len())
    }

    fn motion_target(&self, motion: Motion) -> usize {
        match motion {
            Motion::ValueStart => return 0,
            Motion::ValueEnd => return self.len(),
            _ => {}
        }
        let (caret, caret_byte) = self.char_offset_to_byte(self.selection.1);
        // Where its words end would tell about a secret.
        let motion = match motion {
            Motion::WordLeft if self.secret => return 0,
            Motion::WordRight if self.secret => return self.len(),
            motion => motion,
        };
        let is_word = |c: char| c.is_alphanumeric() || c == '_';
        match motion {
            Motion::Left => {
                let mut chars = self.value[..caret_byte].chars().rev();
                let Some(mut right) = chars.next() else { return caret };
                let mut at = caret - 1;
                for left in chars {
                    if crate::editor::graphemes::prev_char_length(&[left, right], 2) == 1 {
                        break;
                    }
                    right = left;
                    at -= 1;
                }
                at
            }
            Motion::Right => {
                let mut chars = self.value[caret_byte..].chars();
                let Some(mut left) = chars.next() else { return caret };
                let mut at = caret + 1;
                for right in chars {
                    if crate::editor::graphemes::next_char_length(&[left, right], 0) == 1 {
                        break;
                    }
                    left = right;
                    at += 1;
                }
                at
            }
            Motion::Home => self.value[..caret_byte].rfind('\n').map_or(0, |nl_byte| caret - self.value[nl_byte + 1..caret_byte].chars().count()),
            Motion::End => match self.value[caret_byte..].find('\n') {
                Some(rel_nl_byte) => caret + self.value[caret_byte..caret_byte + rel_nl_byte].chars().count(),
                None => caret + self.value[caret_byte..].chars().count(),
            },
            Motion::WordLeft => {
                let mut at = caret;
                let mut iter = self.value[..caret_byte].chars().rev().peekable();
                while iter.peek().is_some_and(|&c| !is_word(c)) {
                    iter.next();
                    at -= 1;
                }
                while iter.peek().is_some_and(|&c| is_word(c)) {
                    iter.next();
                    at -= 1;
                }
                at
            }
            Motion::WordRight => {
                let mut at = caret;
                let mut iter = self.value[caret_byte..].chars().peekable();
                while iter.peek().is_some_and(|&c| !is_word(c)) {
                    iter.next();
                    at += 1;
                }
                while iter.peek().is_some_and(|&c| is_word(c)) {
                    iter.next();
                    at += 1;
                }
                at
            }
            Motion::ValueStart | Motion::ValueEnd => unreachable!(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{InputBox, Motion};

    #[test]
    fn a_secret_has_no_undo_no_words_and_no_debug() {
        let mut input = InputBox::secret();
        for text in ["corr", "é", "ct horse"] {
            input.insert(None, text);
        }
        input.insert(Some(4..5), "e");
        assert_eq!((input.value.as_str(), input.selection), ("correct horse", (5, 5)));
        assert_eq!(format!("{input:?}"), "InputBox(secret)");
        input.undo(false);
        assert_eq!((input.value.as_str(), input.undo_depth(), input.redo_value()), ("correct horse", 0, None));
        input.select_word_at(2);
        assert_eq!(input.selected_range(), 0..13, "a double click shows no word");
        input.select(13, 13);
        input.delete(Motion::WordLeft);
        assert_eq!(input.value, "");
        input.insert(None, "taken");
        assert_eq!((input.take().as_str(), input.value.as_str(), input.selection), ("taken", "", (0, 0)));
        assert!(format!("{:?}", InputBox::new("shown".into())).contains("shown"));
    }

    fn reference_motion_target(value: &str, caret: usize, motion: Motion) -> usize {
        let chars: Vec<char> = value.chars().collect();
        let caret = caret.min(chars.len());
        let is_word = |c: char| c.is_alphanumeric() || c == '_';
        match motion {
            Motion::Left if caret == 0 => 0,
            Motion::Left => caret - crate::editor::graphemes::prev_char_length(&chars, caret),
            Motion::Right if caret >= chars.len() => chars.len(),
            Motion::Right => caret + crate::editor::graphemes::next_char_length(&chars, caret),
            Motion::Home => chars[..caret].iter().rposition(|&c| c == '\n').map_or(0, |newline| newline + 1),
            Motion::End => chars[caret..].iter().position(|&c| c == '\n').map_or(chars.len(), |newline| caret + newline),
            Motion::ValueStart => 0,
            Motion::ValueEnd => chars.len(),
            Motion::WordLeft => {
                let mut at = caret;
                while at > 0 && !is_word(chars[at - 1]) {
                    at -= 1;
                }
                while at > 0 && is_word(chars[at - 1]) {
                    at -= 1;
                }
                at
            }
            Motion::WordRight => {
                let mut at = caret;
                while at < chars.len() && !is_word(chars[at]) {
                    at += 1;
                }
                while at < chars.len() && is_word(chars[at]) {
                    at += 1;
                }
                at
            }
        }
    }

    #[test]
    fn motion_target_matches_char_slice_reference_on_multiline_utf8() {
        let sample = "zażółć gęślą_jaźń!\n\n日本語 foo_bar 🚀✨ -- baz\nlast line";
        let len = sample.chars().count();
        let motions = [
            Motion::Left,
            Motion::Right,
            Motion::WordLeft,
            Motion::WordRight,
            Motion::Home,
            Motion::End,
            Motion::ValueStart,
            Motion::ValueEnd,
        ];
        // Include out-of-bounds caret positions to verify clamping matches too.
        for caret in 0..=len + 2 {
            let mut input = InputBox::new(sample.to_string());
            input.selection = (caret, caret);
            for motion in motions {
                assert_eq!(
                    input.motion_target(motion),
                    reference_motion_target(sample, caret, motion),
                    "mismatch for motion {motion:?} at caret {caret}"
                );
            }
        }
    }

    #[test]
    fn move_caret_and_selection_on_multiline_utf8() {
        let mut input = InputBox::new("a😀b\nc🚀_d e".to_string());
        input.selection = (0, 0);

        input.move_caret(Motion::Right, false);
        assert_eq!(input.selection, (1, 1));
        input.move_caret(Motion::End, false);
        assert_eq!(input.selection, (3, 3));
        input.move_caret(Motion::Right, false);
        assert_eq!(input.selection, (4, 4));
        input.move_caret(Motion::WordRight, true);
        assert_eq!(input.selection, (4, 5)); // "c"
        input.move_caret(Motion::WordRight, true);
        assert_eq!(input.selection, (4, 8)); // "c🚀_d"
        assert_eq!(input.selected_text(), "c🚀_d");
        // Collapsing selection with Left goes to selection start.
        input.move_caret(Motion::Left, false);
        assert_eq!(input.selection, (4, 4));
        input.move_caret(Motion::ValueEnd, false);
        assert_eq!(input.selection, (10, 10));
        input.move_caret(Motion::Home, false);
        assert_eq!(input.selection, (4, 4));
        input.move_caret(Motion::ValueStart, false);
        assert_eq!(input.selection, (0, 0));
    }

    #[test]
    fn caret_motion_steps_by_thai_grapheme_clusters() {
        let mut input = InputBox::default();
        input.set_value("ที่นี่".into());
        input.selection = (0, 0);

        input.move_caret(Motion::Right, false);
        assert_eq!(input.selection.1, 3);
        input.move_caret(Motion::Right, false);
        assert_eq!(input.selection.1, 6);

        input.move_caret(Motion::Left, false);
        assert_eq!(input.selection.1, 3);
        input.move_caret(Motion::Left, false);
        assert_eq!(input.selection.1, 0);

        // Backspace removes one combining codepoint, while forward Delete deletes the whole cluster.
        input.selection = (3, 3);
        input.delete(Motion::Left);
        assert_eq!(input.value, "ทีนี่");

        input.selection = (0, 0);
        input.delete(Motion::Right);
        assert_eq!(input.value, "นี่");
    }
}
