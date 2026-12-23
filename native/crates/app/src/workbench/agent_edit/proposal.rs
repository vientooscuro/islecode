//! An agent's answer as a change of the document: what it replaces, and the rows that show the new lines.

use diff::{DiffOptions, LineRange, LineRangeMapping, LinesDiff, Range, compute_diff};
use gpui::SharedString;

use crate::diff_editor::ZoneSide;
use crate::editor::{OpenEditor, expand_tabs, full_width_columns, set_full_width_columns};
use crate::editor::injected_text::LineLayout;
use crate::editor::word_wrap::{BREAK_AFTER, BREAK_BEFORE, Classifier, WrapOptions, line_breaks_shaped};
use crate::workbench::Workbench;
use crate::workbench::editor_view::diff_editor_view::char_ranges;

const MAX_ANSWER: usize = 128 * 1024;
/// Each block is a view zone, which every line in view asks for. A change in more places shows as one block.
const MAX_BLOCKS: usize = 40;

/// How the editor lays its lines out, for work off the main thread.
pub(super) struct Layout {
    pub tab_size: usize,
    pub wrap: Option<WrapOptions>,
    /// `crate::editor::full_width_columns` of the main thread.
    pub full_width: f32,
}

impl Layout {
    pub(super) fn of(editor: &OpenEditor) -> Layout {
        Layout { tab_size: editor.document().indentation.tab_size, wrap: editor.word_wrap.options().cloned(), full_width: full_width_columns() }
    }

    /// Whether `of` gives the same, which each render asks.
    pub(super) fn is_of(&self, editor: &OpenEditor) -> bool {
        self.tab_size == editor.document().indentation.tab_size && self.wrap.as_ref() == editor.word_wrap.options() && self.full_width == full_width_columns()
    }
}

pub(in crate::workbench) struct Proposal {
    /// The lines that take the place of the old ones. None delete them.
    pub lines: Vec<String>,
    /// The original side in lines of the document.
    pub diff: LinesDiff,
    pub blocks: Vec<Block>,
    pub(super) layout: Layout,
}

/// Why an answer is no change.
#[derive(Debug)]
pub(super) struct Refusal {
    /// What the user reads in its place.
    pub remark: String,
    /// The agent's answer, when there was one.
    pub answer: Option<String>,
}

impl From<String> for Refusal {
    fn from(remark: String) -> Refusal {
        Refusal { remark, answer: None }
    }
}

/// The new lines of one change.
pub(in crate::workbench) struct Block {
    /// The 1-based line of the document above the block, 0 above the first.
    pub after: usize,
    pub zone: u32,
    pub rows: Vec<Row>,
}

/// A new line, or a part of it where the editor wraps.
pub(in crate::workbench) struct Row {
    pub text: SharedString,
    /// The changed characters: left and width in columns.
    pub marks: Vec<(f32, f32)>,
}

impl Proposal {
    /// The change in the answer to `old`, whose first line is the 0-based `first` of the document.
    pub(super) fn read(answer: &str, old: &[String], first: usize, layout: Layout) -> Result<Proposal, Refusal> {
        Self::change(answer, old, first, layout).map_err(|remark| Refusal { remark, answer: Some(answer.trim().to_owned()) })
    }

    fn change(answer: &str, old: &[String], first: usize, layout: Layout) -> Result<Proposal, String> {
        if answer.len() > MAX_ANSWER {
            return Err("The answer is too long for an edit in place.".into());
        }
        let Some(range) = Workbench::agent_code_block(answer) else {
            return Err(match answer.trim() {
                "" => "The agent answered nothing.".into(),
                text if text.contains("```") => "The answer is not one block of code.".into(),
                text => text.to_owned(),
            });
        };
        let mut lines: Vec<String> = match &answer[range] {
            "" => Vec::new(),
            code => code.split('\n').map(|line| line.strip_suffix('\r').unwrap_or(line).to_owned()).collect(),
        };
        restore_indent(&mut lines, old);
        if lines == old {
            return Err("The agent changed nothing.".into());
        }
        let mut diff = match lines.is_empty() {
            true => LinesDiff { changes: Vec::new(), moves: Vec::new(), hit_timeout: false },
            false => compute_diff(old, &lines, DiffOptions { max_computation_time_ms: 1000, ..Default::default() }),
        };
        if diff.changes.is_empty() || diff.changes.len() > MAX_BLOCKS {
            diff.changes = vec![LineRangeMapping::new(LineRange::new(1, old.len() + 1), LineRange::new(1, lines.len() + 1))];
        }
        for change in &mut diff.changes {
            change.original = LineRange::new(change.original.start + first, change.original.end + first);
            for inner in change.inner_changes.iter_mut().flatten() {
                let range = inner.original;
                inner.original = Range::new(range.start.line + first, range.start.column, range.end.line + first, range.end.column);
            }
        }
        let mut proposal = Proposal { lines, diff, blocks: Vec::new(), layout };
        proposal.lay_out();
        Ok(proposal)
    }

    /// The rows for `layout`. The zones stay, and the caller gives them their new heights.
    pub(super) fn lay_out(&mut self) {
        // The value is each thread's own.
        set_full_width_columns(self.layout.full_width);
        let classifier = self.layout.wrap.is_some().then(|| Classifier::new(BREAK_BEFORE, BREAK_AFTER));
        let zones: Vec<u32> = self.blocks.iter().map(|block| block.zone).collect();
        let changes = self.diff.changes.iter().filter(|change| !change.modified.is_empty());
        self.blocks = changes
            .enumerate()
            .map(|(index, change)| {
                // An empty range is a place between characters, which only the old line can show.
                let marked = LineRangeMapping { inner_changes: change.inner_changes.as_ref().map(|inner| inner.iter().filter(|inner| !inner.modified.is_empty()).copied().collect()), ..change.clone() };
                let rows = (change.modified.start..change.modified.end).flat_map(|line| {
                    let text = &self.lines[line - 1];
                    // A new line without an old one is new as a whole.
                    let marks = if change.original.is_empty() { Vec::new() } else { char_ranges(&marked, ZoneSide::Modified, line, text, self.layout.tab_size, 1., false) };
                    rows(text, marks, &self.layout, classifier.as_ref())
                });
                Block { after: change.original.end - 1, zone: zones.get(index).copied().unwrap_or_default(), rows: rows.collect() }
            })
            .collect();
    }

    /// The numbers of new and of old lines.
    pub(in crate::workbench) fn counts(&self) -> (usize, usize) {
        self.diff.changes.iter().fold((0, 0), |(added, removed), change| (added + change.modified.len(), removed + change.original.len()))
    }
}

/// The rows of one new line, as the editor wraps it.
fn rows(text: &str, marks: Vec<(f32, f32)>, layout: &Layout, classifier: Option<&Classifier>) -> Vec<Row> {
    let expanded = expand_tabs(text, layout.tab_size);
    let breaks = classifier.zip(layout.wrap.as_ref()).and_then(|(classifier, options)| line_breaks_shaped(classifier, text, options, &[], None));
    let Some(breaks) = breaks else { return vec![Row { text: expanded.into(), marks }] };
    let columns = LineLayout::new(text, layout.tab_size, []);
    // Tabs widen from the left, so a prefix of the line is a prefix of the drawn text.
    let byte = |column: usize| expand_tabs(&text.chars().take(column).collect::<String>(), layout.tab_size).len();
    (0..breaks.offsets.len())
        .map(|segment| {
            let (start, end) = (breaks.segment_start(segment).0, breaks.offsets[segment]);
            let indent = if segment == 0 { 0 } else { breaks.wrapped_indent };
            let (left, right) = (columns.text_x_at(start), columns.text_x_at(end));
            let marks = marks.iter().filter_map(|&(from, width)| {
                let (from, to) = (from.max(left), (from + width).min(right));
                (from < to).then_some((from - left + indent as f32, to - from))
            });
            Row { marks: marks.collect(), text: format!("{}{}", " ".repeat(indent), &expanded[byte(start)..byte(end)]).into() }
        })
        .collect()
}

/// The white space that every line with text starts with.
fn common_indent(lines: &[String]) -> &str {
    let mut indents = lines.iter().filter(|line| !line.trim().is_empty()).map(|line| &line[..line.len() - line.trim_start().len()]);
    let Some(first) = indents.next() else { return "" };
    indents.fold(first, |common, indent| {
        let same = common.bytes().zip(indent.bytes()).take_while(|(a, b)| a == b).count();
        &common[..common.floor_char_boundary(same)]
    })
}

/// Agents often move a block to the left edge. The shift goes back, the indentation within the block stays.
fn restore_indent(lines: &mut [String], old: &[String]) {
    let indent = common_indent(old);
    if indent.is_empty() || !common_indent(lines).is_empty() {
        return;
    }
    for line in lines.iter_mut().filter(|line| !line.trim().is_empty()) {
        line.insert_str(0, indent);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::editor::word_wrap::WrappingIndent;

    fn lines(text: &str) -> Vec<String> {
        text.split('\n').map(str::to_owned).collect()
    }

    fn layout() -> Layout {
        Layout { tab_size: 4, wrap: None, full_width: 2. }
    }

    fn read(answer: &str, old: &str, first: usize) -> Result<Proposal, Refusal> {
        Proposal::read(answer, &lines(old), first, layout())
    }

    fn shown(proposal: &Proposal) -> Vec<(usize, Vec<&str>)> {
        proposal.blocks.iter().map(|block| (block.after, block.rows.iter().map(|row| row.text.as_ref()).collect())).collect()
    }

    #[test]
    fn a_change_shows_under_the_old_lines_of_the_document() {
        let proposal = read("```\na\nB\nc\nnew\n```", "a\nb\nc", 10).unwrap();
        assert_eq!(proposal.lines, lines("a\nB\nc\nnew"));
        assert_eq!(shown(&proposal), [(12, vec!["B"]), (13, vec!["new"])]);
        assert_eq!(proposal.diff.changes.iter().map(|change| (change.original.start, change.original.end)).collect::<Vec<_>>(), [(12, 13), (14, 14)]);
        assert_eq!(proposal.counts(), (2, 1));
        assert_eq!(proposal.blocks[0].rows[0].marks, [(0., 1.)]);
        assert!(proposal.blocks[1].rows[0].marks.is_empty());
    }

    #[test]
    fn an_answer_without_one_block_is_a_remark() {
        let remark = |answer: &str| read(answer, "a", 0).err().unwrap().remark;
        assert_eq!(remark(" Which function? \n"), "Which function?");
        assert_eq!(remark(""), "The agent answered nothing.");
        assert_eq!(remark("```\nb"), "The answer is not one block of code.");
        assert_eq!(remark("```\na\n```"), "The agent changed nothing.");
        assert_eq!(remark(&format!("```\n{}\n```", "x".repeat(MAX_ANSWER))), "The answer is too long for an edit in place.");
    }

    #[test]
    fn line_endings_and_an_empty_block() {
        assert_eq!(read("```\r\nb\r\nc\r\n```", "a", 0).unwrap().lines, ["b", "c"]);
        let deleted = read("```\n```", "a\nb", 4).unwrap();
        assert!(deleted.lines.is_empty() && deleted.blocks.is_empty());
        assert_eq!((deleted.diff.changes[0].original, deleted.counts()), (LineRange::new(5, 7), (0, 2)));
        // A blank line is where new code goes.
        assert_eq!(shown(&read("```\nb\nc\n```", "", 3).unwrap()), [(4, vec!["b", "c"])]);
    }

    #[test]
    fn a_block_at_the_left_edge_gets_its_indentation_back() {
        assert_eq!(read("```\nif a {\n    b\n}\n\nc\n```", "        if a {}\n\n        c", 0).unwrap().lines, lines("        if a {\n            b\n        }\n\n        c"));
        assert_eq!(read("```\n\tb\n```", "\ta", 0).unwrap().lines, ["\tb"]);
        assert_eq!(read("```\n  b\n```", "    a", 0).unwrap().lines, ["  b"], "a smaller indentation is the agent's choice");
    }

    #[test]
    fn a_change_in_many_places_is_one_block() {
        let old: Vec<String> = (0..400).map(|line| format!("line {line}")).collect();
        let new: Vec<String> = old.iter().enumerate().map(|(index, line)| if index % 4 == 0 { format!("{line} changed") } else { line.clone() }).collect();
        let proposal = Proposal::read(&format!("```\n{}\n```", new.join("\n")), &old, 0, layout()).unwrap();
        assert_eq!((proposal.blocks.len(), proposal.blocks[0].rows.len(), proposal.blocks[0].after), (1, 400, 400));
    }

    #[test]
    fn rows_wrap_as_the_editor_does() {
        let wrap = WrapOptions { column: 10, viewport_wrapping: true, tab_size: 4, indent: WrappingIndent::Same, keep_all: false, wrap_on_escaped_line_feeds: false, columns_for_full_width_char: 2., two_cell_full_width: false, break_before: BREAK_BEFORE.into(), break_after: BREAK_AFTER.into() };
        let mut proposal = Proposal::read("```\n\tone two three\n```", &lines("\tone two"), 0, Layout { wrap: Some(wrap), ..layout() }).unwrap();
        assert_eq!(shown(&proposal), [(1, vec!["    one ", "    two ", "    three"])]);
        assert_eq!(proposal.blocks[0].rows.iter().map(|row| row.marks.clone()).collect::<Vec<_>>(), [vec![], vec![(7., 1.)], vec![(4., 5.)]]);
        proposal.blocks[0].zone = 7;
        proposal.layout = layout();
        proposal.lay_out();
        assert_eq!((shown(&proposal), proposal.blocks[0].zone), (vec![(1, vec!["    one two three"])], 7));
    }
}
