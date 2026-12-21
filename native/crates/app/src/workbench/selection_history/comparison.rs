//! The read-only lines of a selection diff. Keep a run per hunk or stretch of context, including for a
//! whole-file selection. The GPUI list looks up just its visible rows.

use std::ops::Range;

use diff::{DiffOptions, LineRange, LineRangeMapping};

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(super) enum Layout {
    #[default]
    Split,
    Unified,
}

#[derive(Default)]
pub(super) struct Comparison {
    pub changes: Vec<LineRangeMapping>,
    runs: Vec<Run>,
    pub rows: usize,
    pub columns: usize,
    pub targets: Vec<usize>,
}

struct Run {
    row: usize,
    before: Range<usize>,
    after: Range<usize>,
    change: Option<usize>,
}

#[derive(Debug, PartialEq, Eq)]
pub(super) enum Row {
    Lines { before: Option<usize>, after: Option<usize>, change: Option<usize> },
    Fold(usize),
}

impl Comparison {
    pub fn between(before: &[String], after: &[String], tab_size: usize, options: DiffOptions) -> Result<Self, &'static str> {
        // Bound the text and tab expansion the UI has to shape for any one visible row.
        let mut columns = 0;
        for line in before.iter().chain(after) {
            columns = columns.max(crate::editor::visible_column(line, usize::MAX, tab_size));
            if columns > 20_000 {
                return Err("A selected line is too long to display in the comparison.");
            }
        }
        let changes = if before.is_empty() && after.is_empty() {
            Vec::new()
        } else if before.is_empty() || after.is_empty() {
            // No block on one side is different from a block containing a single empty line.
            vec![LineRangeMapping::new(LineRange::new(1, before.len() + 1), LineRange::new(1, after.len() + 1))]
        } else {
            let diff = diff::compute_diff(before, after, options);
            if diff.hit_timeout {
                return Err("Computing the differences took too long.");
            }
            diff.changes
        };
        Ok(Self { changes, columns, ..Self::default() })
    }

    pub fn layout(&mut self, before_len: usize, after_len: usize, layout: Layout, collapse: bool) {
        self.rows = 0;
        self.runs.clear();
        self.targets.clear();
        let (mut left, mut right) = (0, 0);
        for index in 0..self.changes.len() {
            let change = &self.changes[index];
            let before = change.original.start - 1..change.original.end - 1;
            let after = change.modified.start - 1..change.modified.end - 1;
            self.context(left..before.start, right..after.start, collapse, index > 0, true);
            self.targets.push(self.rows);
            (left, right) = (before.end, after.end);
            match layout {
                Layout::Split => self.add(before, after, Some(index)),
                Layout::Unified => {
                    self.add(before, 0..0, Some(index));
                    self.add(0..0, after, Some(index));
                }
            }
        }
        self.context(left..before_len, right..after_len, collapse, !self.changes.is_empty(), false);
    }

    fn context(&mut self, before: Range<usize>, after: Range<usize>, collapse: bool, leading: bool, trailing: bool) {
        let prefix = if leading { 3 } else { 0 };
        let suffix = if trailing { 3 } else { 0 };
        if !collapse || !(leading || trailing) || before.len() != after.len() || before.len() < prefix + suffix + 3 {
            return self.add(before, after, None);
        }
        self.add(before.start..before.start + prefix, after.start..after.start + prefix, None);
        // A context run with no right-hand lines stands for a single folded row.
        self.runs.push(Run { row: self.rows, before: before.start + prefix..before.end - suffix, after: 0..0, change: None });
        self.rows += 1;
        self.add(before.end - suffix..before.end, after.end - suffix..after.end, None);
    }

    fn add(&mut self, before: Range<usize>, after: Range<usize>, change: Option<usize>) {
        let count = before.len().max(after.len());
        if count > 0 {
            self.runs.push(Run { row: self.rows, before, after, change });
            self.rows += count;
        }
    }

    /// With both fragments in view, keep each revision's own vertical rhythm. On scrolling
    /// or folded fragments aligned rows keep both ends of a change visible together.
    pub fn change_at(&self, side: usize, line: usize) -> Option<&LineRangeMapping> {
        let range = |hunk: &LineRangeMapping| [hunk.original, hunk.modified][side];
        let index = self.changes.partition_point(|hunk| range(hunk).end <= line + 1);
        self.changes.get(index).filter(|hunk| range(hunk).contains(line + 1))
    }

    pub fn row(&self, index: usize) -> Row {
        let run = &self.runs[self.runs.partition_point(|run| run.row <= index) - 1];
        if run.change.is_none() && run.after.is_empty() {
            return Row::Fold(run.before.len());
        }
        let offset = index - run.row;
        let line = |range: &Range<usize>| (offset < range.len()).then_some(range.start + offset);
        Row::Lines { before: line(&run.before), after: line(&run.after), change: run.change }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tab_expansion_counts_towards_the_display_limit() {
        assert!(Comparison::between(&[], &["\t".repeat(5_001)], 4, DiffOptions::default()).is_err());
    }

    #[test]
    fn empty_side_and_blank_line_are_distinct() {
        let mut comparison = Comparison::between(&[], &[String::new()], 4, DiffOptions::default()).unwrap();
        comparison.layout(0, 1, Layout::Split, false);
        assert_eq!(comparison.targets, [0]);
        assert_eq!(comparison.row(0), Row::Lines { before: None, after: Some(0), change: Some(0) });
    }

    #[test]
    fn unified_diff_and_folding_keep_original_line_indices_and_navigation_targets() {
        let before: Vec<String> = (0..20).map(|i| format!("line {i}")).collect();
        let mut after = before.clone();
        after[1] = "replacement".into();
        after.insert(18, "insert".into());
        let mut diff = Comparison::between(&before, &after, 4, DiffOptions::default()).unwrap();
        diff.layout(before.len(), after.len(), Layout::Split, false);
        assert_eq!(diff.targets, [1, 18]);
        assert_eq!(diff.row(18), Row::Lines { before: None, after: Some(18), change: Some(1) });
        assert_eq!(diff.row(19), Row::Lines { before: Some(18), after: Some(19), change: None });
        diff.layout(before.len(), after.len(), Layout::Unified, true);
        assert_eq!(diff.row(1), Row::Lines { before: Some(1), after: None, change: Some(0) });
        assert_eq!(diff.row(2), Row::Lines { before: None, after: Some(1), change: Some(0) });
        assert_eq!(diff.row(6), Row::Fold(10));
        assert_eq!(diff.targets, [1, 10]);
        assert_eq!(diff.row(10), Row::Lines { before: None, after: Some(18), change: Some(1) });
    }
}
