//! The colored ranges of a document per line, moved by its edits until the next analysis.

use std::ops::Range;

use crate::editor::{ContentChange, push_drawn_char};

/// UTF-16 columns of a line and an index into the spectrum.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct RainbowRange {
    pub start: u32,
    pub end: u32,
    pub color: u8,
}

/// The ranges of each line, sorted: an edit costs the lines it replaces, as in the document's own lines, where one
/// list for the document would cost every range after the edit.
#[derive(Debug, Default, PartialEq)]
pub struct RainbowLines(Vec<Box<[RainbowRange]>>);

impl RainbowLines {
    pub fn new(lines: Vec<Box<[RainbowRange]>>) -> Self {
        RainbowLines(lines)
    }

    pub fn line(&self, index: usize) -> &[RainbowRange] {
        self.0.get(index).map_or(&[], |ranges| ranges)
    }

    pub fn iter(&self) -> impl Iterator<Item = &[RainbowRange]> {
        self.0.iter().map(|ranges| &**ranges)
    }

    /// Takes the lines `rows` of `other`, the same document's.
    pub fn swap(&mut self, other: &mut RainbowLines, rows: Range<usize>) {
        if let (Some(lines), Some(others)) = (self.0.get_mut(rows.clone()), other.0.get_mut(rows)) {
            lines.swap_with_slice(others);
        }
    }

    /// `ModelSemanticTokens::accept_edit` of one change; a name grows by the word characters typed at its edges.
    pub fn accept_edit(&mut self, change: &ContentChange) {
        let (first, last) = (change.start_line - 1, change.end_line - 1);
        if last >= self.0.len() {
            return;
        }
        let (start, end) = (change.start_column as u32 - 1, change.end_column as u32 - 1);
        let length = |text: &str| text.encode_utf16().count() as u32;
        let breaks = change.text.matches('\n').count();
        let word = !change.text.is_empty() && change.text.chars().all(|c| c.is_alphanumeric() || c == '_');
        let inserted_end = match change.text.rsplit_once('\n') {
            Some((_, last_line)) => length(last_line),
            None => start + length(&change.text),
        };
        let one_line = first == last && breaks == 0;
        if one_line && self.0[first].last().is_none_or(|range| range.end < start) {
            return;
        }
        let mut head: Vec<RainbowRange> = Vec::with_capacity(self.0[first].len());
        for range in self.0[first].iter().take_while(|range| range.start < start) {
            let end = match range.end {
                range_end if range_end < start => range_end,
                range_end if one_line && range_end > end => range_end - end + inserted_end,
                range_end if range_end == start && word => inserted_end,
                _ => start,
            };
            head.push(RainbowRange { end, ..*range });
        }
        let mut tail: Vec<RainbowRange> = Vec::new();
        for range in self.0[last].iter().filter(|range| range.end > end && !(first == last && range.start < start)) {
            let moved = range.start.max(end) - end + inserted_end;
            let grown = word && range.start == end && head.last().is_none_or(|before| before.end <= start);
            tail.push(RainbowRange { start: if grown { start } else { moved }, end: range.end - end + inserted_end, ..*range });
        }
        if breaks == 0 {
            head.append(&mut tail);
            if first == last {
                self.0[first] = head.into();
            } else {
                self.0.splice(first..=last, [head.into()]);
            }
        } else {
            let between = (1..breaks).map(|_| Box::default());
            let lines: Vec<Box<[RainbowRange]>> = std::iter::once(head.into()).chain(between).chain([tail.into()]).collect();
            self.0.splice(first..=last, lines);
        }
    }

    /// The colors of line `index` as byte ranges of `text` as it is drawn (`expand_tabs`).
    pub fn drawn(&self, index: usize, text: &str, tab_size: usize) -> Vec<(Range<usize>, u8)> {
        let ranges = self.line(index);
        let Some(last) = ranges.last() else { return Vec::new() };
        let plain = text.as_bytes().get(..last.end as usize).is_some_and(|bytes| bytes.iter().all(|byte| matches!(byte, b' '..=b'~')));
        if plain {
            return ranges.iter().map(|range| (range.start as usize..range.end as usize, range.color)).collect();
        }
        let mut chars = text.chars();
        let (mut drawn, mut visible, mut units) = (String::new(), 0, 0);
        let mut offset_of = |column: u32| {
            while units < column
                && let Some(c) = chars.next()
            {
                visible += push_drawn_char(&mut drawn, c, visible, tab_size);
                units += c.len_utf16() as u32;
            }
            drawn.len()
        };
        ranges.iter().map(|range| (offset_of(range.start)..offset_of(range.end), range.color)).filter(|(range, _)| !range.is_empty()).collect()
    }
}
