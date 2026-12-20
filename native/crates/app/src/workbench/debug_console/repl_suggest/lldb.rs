//! LLDB completes the current command word and often omits its replacement range. Its
//! "label -- help" is for display only. Member completion follows DAP handles separately.

use std::ops::Range;

use super::{ReplItem, is_word_char};
use super::super::lldb::INSERTIONS;
use crate::input_box::InputBox;
use crate::suggest::memory::kind_from_string;

pub(super) struct Query {
    pub word: Range<usize>,
    pub prefix: String,
    /// Command words before this word, e.g. "frame " for "frame v".
    command: Option<String>,
    bindings: Vec<String>,
    /// None for commands, empty for frame locals, otherwise the receiver's path from the frame.
    pub receiver: Option<Vec<String>>,
    pub space_after: bool,
    /// Plain Enter submits a block or a complete print command. Tab and arrow picks still insert.
    pub accept_on_enter: bool,
}

impl Query {
    pub fn new(input: &InputBox, escape: &str) -> Self {
        let cursor = input.selected_range().start;
        let at = input.value.char_indices().nth(cursor).map_or(input.value.len(), |(at, _)| at);
        let (previous, line) = input.value[..at].rsplit_once('\n').map_or((None, &input.value[..at]), |(head, line)| (Some(head), line));
        let line = line.trim_start();
        let line = line.strip_prefix(escape).unwrap_or(line).trim_start();
        let mut before = line.trim_end_matches(is_word_char);
        let mut words = before.split_whitespace();
        let first = words.next();
        let frame_variables = matches!(first, Some("frame" | "fr" | "f")) && matches!(words.next(), Some("var" | "variable"));
        let expression = previous.is_some() || frame_variables || matches!(first, Some(
            "p" | "po" | "e" | "expr" | "expression" | "v" | "print" | "parray" | "poarray" | "dwim-print"
        ));
        if (!expression || frame_variables) && before.ends_with('-') {
            before = line.trim_end_matches(|ch| is_word_char(ch) || ch == '-');
        }
        let prefix = &line[before.len()..];
        let head = before.trim_end();
        let options = previous.is_none() && frame_variables && before.ends_with(char::is_whitespace)
            && head.split_whitespace().count() == 2 && (prefix.is_empty() || prefix.starts_with('-'));
        let command = if options {
            Some("frame variable ".into())
        } else if !expression && (before.is_empty() || before.ends_with(char::is_whitespace)) {
            let head = head.strip_prefix("help ").unwrap_or(head);
            match head {
                "" | "help" => Some(String::new()),
                "fr" | "f" => Some("frame ".into()),
                "reg" => Some("register ".into()),
                "br" => Some("breakpoint ".into()),
                "t" => Some("thread ".into()),
                _ => Some(format!("{head} ")),
            }
        } else {
            None
        };
        let bindings: Vec<_> = previous.into_iter().flat_map(super::super::lldb::block_names).map(str::to_owned).collect();
        let receiver = if options && prefix.starts_with('-') {
            None
        } else if before.ends_with('.') || before.ends_with("->") {
            // A variable in this draft can shadow an object in the paused frame.
            receiver_path(before).filter(|path| path.first().is_none_or(|name| !bindings.contains(name)))
        } else if expression || before.is_empty() || command.is_none() {
            Some(Vec::new())
        } else {
            None
        };
        let draft = input.value.trim_start();
        let draft = draft.strip_prefix(escape).unwrap_or(draft).trim_start();
        Self {
            word: cursor - prefix.chars().count()..cursor,
            prefix: prefix.into(),
            command,
            bindings,
            receiver,
            space_after: input.value[at..].starts_with(char::is_whitespace),
            accept_on_enter: !input.value.contains('\n') && !matches!(draft.trim_end(), "p" | "po" | "expr" | "expression"),
        }
    }

    pub fn local_items(&self) -> Vec<ReplItem> {
        let Some(head) = &self.command else {
            if self.receiver.as_ref().is_none_or(|path| !path.is_empty()) {
                return Vec::new();
            }
            return self.bindings.iter().rev().map(|name| ReplItem::new(name, "variable", self.word.clone(), Some("Local to Block"))).collect();
        };
        INSERTIONS.iter().enumerate().filter_map(|(order, (command, description))| {
            let text = command.strip_prefix(head)?;
            let label = text.trim_end();
            if label.is_empty() {
                return None;
            }
            let mut item = ReplItem::new(label, "keyword", self.word.clone(), Some(description));
            if !self.space_after {
                item.insert_text = text.to_string();
            }
            item.sort_text = Some(format!("0-{order:02}"));
            Some(item)
        }).collect()
    }

    /// lldb-dap returns "variable -- Show variables ..." with text "variable" and no
    /// start/length for "frame v". An explicit edit or a true suffix stays the adapter's.
    pub fn adapt(&self, item: &mut ReplItem, has_range: bool, has_text: bool, has_kind: bool) {
        if let Some((word, help)) = item.label.split_once(" -- ") {
            if !has_text {
                item.insert_text = word.to_owned();
            }
            item.description.get_or_insert_with(|| help.to_owned());
            item.label.truncate(word.len());
        }
        if !has_range && (item.insert_text == item.label || item.insert_text.starts_with(&self.prefix)
            || item.insert_text.to_lowercase().starts_with(&self.prefix.to_lowercase()))
        {
            item.range = self.word.clone();
        }
        if !has_kind {
            let command = self.command.as_deref().is_some_and(|head| head != "frame variable " || item.label.starts_with('-'));
            item.kind = kind_from_string(if command { "keyword" } else if self.is_member() { "field" } else { "variable" });
        }
        if self.space_after && item.insert_text.ends_with(' ') {
            item.insert_text.truncate(item.insert_text.trim_end().len());
        }
    }

    fn is_member(&self) -> bool {
        self.receiver.as_ref().is_some_and(|path| !path.is_empty())
    }
}

/// Only identifiers and decimal subscripts can be matched to named children. Never follow a
/// call, an arbitrary index expression or a malformed chain as if it were a frame variable.
fn receiver_path(mut text: &str) -> Option<Vec<String>> {
    let mut path = Vec::new();
    while let Some(owner) = text.strip_suffix('.').or_else(|| text.strip_suffix("->")) {
        text = owner.strip_suffix(['?', '!']).unwrap_or(owner);
        while let Some(bracket) = text.strip_suffix(']') {
            let (owner, index) = bracket.rsplit_once('[')?;
            if path.len() >= 6 || index.is_empty() || !index.bytes().all(|byte| byte.is_ascii_digit()) {
                return None;
            }
            path.push(format!("[{index}]"));
            text = owner.strip_suffix(['?', '!']).unwrap_or(owner);
        }
        let before = text.trim_end_matches(is_word_char);
        let name = &text[before.len()..];
        if path.len() >= 6 || name.is_empty() || name.starts_with(|ch: char| ch.is_ascii_digit()) {
            return None;
        }
        path.push(name.into());
        text = before;
    }
    path.reverse();
    Some(path)
}
