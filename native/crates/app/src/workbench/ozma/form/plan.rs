//! How the blocks of a form share the width it was measured at. FormGrid.vue keeps the declared
//! twelfths even when a record hides a block. Here the visible blocks of a line fill it.
use super::super::design::{EDGE, SMALL};
use super::geometry::{Block, Section};
use std::ops::Range;

const BLOCK_MIN: f32 = 320.;
const BESIDE_MIN: f32 = 340.;
const COLUMNS_MIN: f32 = 640.;
/// One column of fields. Longer inputs are harder to scan than an empty margin.
const COLUMN_MAX: f32 = 800.;
pub(in crate::workbench::ozma) const FORM_MAX: f32 = 1600.;

pub(in crate::workbench::ozma) struct Plan {
    pub lines: Vec<Range<usize>>,
    /// Fields without block_sizes go two in a row.
    pub columns: bool,
    /// The label column of the whole form, or None with every label above its field.
    pub label: Option<f32>,
    /// The width the form asks for when nothing else limits it.
    pub wanted: f32,
}

fn block_width(blocks: &[Block], line: &Range<usize>, index: usize, width: f32) -> f32 {
    let total: usize = blocks[line.clone()].iter().map(|b| b.span).sum();
    (width - SMALL * (line.len() - 1) as f32) * blocks[index].span as f32 / total as f32
}

/// Paired sections and split fields need a block of two columns.
pub(super) fn halves(width: f32) -> bool {
    width >= COLUMNS_MIN
}

fn halved(section: &Section) -> bool {
    section.span < 12 || !section.right.is_empty()
}

pub(super) fn plan(blocks: &[Block], width: f32, embed: impl Fn(usize) -> bool) -> Plan {
    let mut declared: Vec<Range<usize>> = Vec::new();
    let mut taken = 0;
    for (index, block) in blocks.iter().enumerate() {
        match declared.last_mut() {
            Some(line) if taken + block.span <= 12 => line.end = index + 1,
            _ => {
                declared.push(index..index + 1);
                taken = 0;
            }
        }
        taken += block.span;
    }
    let mut lines = Vec::with_capacity(blocks.len());
    for line in declared {
        // The most blocks per row which leave each one readable. One always fits.
        let split = |size: usize| line.clone().step_by(size).map(move |start| start..(start + size).min(line.end));
        let size = (1..=line.len()).rev()
            .find(|&size| size == 1 || split(size).all(|row| row.clone().all(|i| block_width(blocks, &row, i, width) >= BLOCK_MIN)))
            .unwrap_or(1);
        lines.extend(split(size));
    }
    let mut inner = f32::MAX;
    let mut wide = false;
    let mut most = 1;
    let mut paired = false;
    for line in &lines {
        most = most.max(line.len());
        for index in line.clone() {
            let block = block_width(blocks, line, index, width);
            for section in &blocks[index].sections {
                let mut fields = section.fields.iter().chain(&section.right).chain(&section.inset);
                wide |= fields.clone().any(|f| embed(f.col));
                paired |= halved(section) || fields.clone().any(|f| f.span < 12 && !embed(f.col));
                if !fields.all(|f| embed(f.col)) {
                    inner = inner.min(if halved(section) && halves(block) { (block - SMALL) / 2. } else { block } - EDGE * 2.);
                }
            }
        }
    }
    let columns = inner >= COLUMNS_MIN && blocks.iter().flat_map(|b| &b.sections).flat_map(|s| &s.fields).any(|f| f.span < 12);
    let cell = if columns { (inner - SMALL) / 2. } else { inner };
    Plan {
        lines,
        columns,
        label: (cell >= BESIDE_MIN).then(|| (cell * 0.36).clamp(128., 208.).round()),
        wanted: if wide { FORM_MAX } else { COLUMN_MAX * most.max(if paired { 2 } else { 1 }) as f32 },
    }
}

#[cfg(test)]
mod tests {
    use super::super::geometry::layout;
    use super::*;
    use serde_json::{Value, json};

    fn blocks(sizes: Value, columns: &[Value]) -> Vec<Block> {
        layout(&json!({"block_sizes":sizes}), columns, &[], &Value::Null, &[], None, true)
    }

    #[test]
    fn visible_blocks_fill_their_line_and_wrap_before_they_get_unreadable() {
        let columns = [0, 1, 3].map(|block| json!({"form_block":block}));
        let blocks = blocks(json!([4, 3, 5, 12]), &columns);
        let wide = plan(&blocks, 1500., |_| false);
        assert_eq!(wide.lines, [0..2, 2..3]);
        assert_eq!(block_width(&blocks, &wide.lines[0], 0, 1500.) + block_width(&blocks, &wide.lines[0], 1, 1500.) + SMALL, 1500.);
        assert_eq!(plan(&blocks, 700., |_| false).lines, [0..1, 1..2, 2..3]);
        assert_eq!(plan(&blocks, 0., |_| false).lines.len(), 3);
    }

    #[test]
    fn one_label_side_serves_the_whole_form() {
        let columns = [0, 1].map(|block| json!({"form_block":block}));
        let blocks = blocks(json!([8, 4]), &columns);
        assert!(plan(&blocks, 1500., |_| false).label.is_some());
        // The narrow block alone would need its labels above.
        assert!(plan(&blocks, 1000., |_| false).label.is_none());
        // A nested view has no label to align.
        assert!(plan(&blocks, 1000., |col| col == 1).label.is_some());
    }

    #[test]
    fn unsized_fields_pair_up_only_when_both_stay_readable() {
        let blocks = blocks(Value::Null, &[json!({}), json!({})]);
        assert!(plan(&blocks, 1200., |_| false).columns);
        assert!(!plan(&blocks, 500., |_| false).columns);
    }
}
