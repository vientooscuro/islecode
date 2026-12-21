//! Structural commands build their entire change before committing an undo step.
//! Unrelated lines keep the original Markdown, including their line endings.
use super::super::document::{Block, BlockEdit, Document, Kind, Line, Marks, Run};
use super::{InputBox, Structure};
use std::{ops::Range, rc::Rc};

type Selection = (usize, usize);

pub(super) fn apply(source: &Document, input: &InputBox, command: Structure) -> Option<(Document, Selection)> {
    let range = input.selected_range();
    let rows = source.selected_lines(&range);
    let mut doc = source.clone();
    let selection = match command {
        Structure::CodeBlock => {
            code(&mut doc, rows)?;
            input.selection
        }
        Structure::Clear => {
            clear(&mut doc, range, rows)?;
            input.selection
        }
        Structure::Rule => {
            if rows.len() > 1 {
                return None;
            }
            // Selecting a whole line often includes its newline, but not the next block.
            let end = range.end.min(doc.row_start(rows.start) + doc.lines[rows.start].len);
            let caret = rule(&mut doc, end)?;
            (caret, caret)
        }
        _ => {
            let caret = table(&mut doc, range, command)?;
            (caret, caret)
        }
    };
    (doc.source_len != source.source_len || !doc.matches_source(source.markdown())).then_some((doc, selection))
}

fn newline(doc: &Document, row: usize) -> &'static str {
    [doc.lines[row].eol, doc.lines[0].eol].into_iter().find(|eol| !eol.is_empty()).unwrap_or("\n")
}

fn clear(doc: &mut Document, mut range: Range<usize>, rows: Range<usize>) -> Option<()> {
    if doc.lines[rows.clone()].iter().any(|l| l.block.kind == Kind::Code) {
        return code(doc, rows);
    }
    if range.is_empty() {
        let row = rows.start;
        let start = doc.row_start(row);
        let line = &doc.lines[row];
        range = if matches!(line.block.kind, Kind::Table { .. }) {
            let (col, cells) = cell_ranges(line, range.start - start);
            start + cells[col].start..start + cells[col].end
        } else {
            start..start + line.len
        };
    }
    let has_marks = rows.clone().any(|row| {
        let start = doc.row_start(row);
        let selected = range.start.saturating_sub(start)..range.end.saturating_sub(start).min(doc.lines[row].len);
        doc.lines[row].slice(selected).iter().any(|r| r.marks != Marks::default())
    });
    if has_marks {
        doc.format(range, |m| *m = Marks::default());
    }
    if doc.lines[rows.clone()]
        .iter()
        .any(|l| !matches!(l.block.kind, Kind::Table { .. }) && l.block != Block::default())
    {
        doc.block(rows, BlockEdit::Clear);
    }
    Some(())
}

fn code(doc: &mut Document, mut rows: Range<usize>) -> Option<()> {
    let existing = doc.code_rows(rows.start);
    let unwrap = existing.is_some();
    if let Some(block) = existing {
        if rows.end > block.end {
            return None;
        }
        rows = block;
    } else if doc.lines[rows.clone()].iter().any(|l| matches!(l.block.kind, Kind::Code | Kind::Table { .. } | Kind::Rule)) {
        return None;
    }
    let eol = newline(doc, rows.start);
    doc.detach(rows.clone());
    let mut width = 3;
    for row in rows.clone() {
        let old = &doc.lines[row];
        let text = old.runs.iter().map(|run| run.text.as_str()).collect::<String>();
        let mut line = Line { eol: old.eol, ..Line::default() };
        if !unwrap {
            line.block.kind = Kind::Code;
            width = width.max(text.split(|c| c != '`').map(str::len).max().unwrap_or(0) + 1);
        }
        line.push(Run::new(text, Marks::default()));
        line.encode();
        if unwrap && line.markdown.contains('|') {
            // A Markdown table shown in a code sample must remain literal text.
            line.markdown = line.markdown.replace('|', "\\|");
        }
        doc.lines[row] = Rc::new(line);
    }
    if !unwrap {
        let ticks = "`".repeat(width);
        Rc::make_mut(&mut doc.lines[rows.start]).before = format!("{ticks}{eol}");
        Rc::make_mut(&mut doc.lines[rows.end - 1]).after = format!("{eol}{ticks}");
    }
    doc.rebuild();
    Some(())
}

fn rule(doc: &mut Document, at: usize) -> Option<usize> {
    let (row, offset) = doc.position(at);
    if matches!(doc.lines[row].block.kind, Kind::Code | Kind::Table { .. } | Kind::Rule) {
        return None;
    }
    doc.detach(row..row + 1);
    let source = &doc.lines[row];
    let eol = newline(doc, row);
    let mut inserted = Vec::new();
    if offset > 0 {
        let mut before = if offset == source.len {
            source.as_ref().clone()
        } else {
            let mut before = Line {
                block: source.block,
                ..Line::default()
            };
            for run in source.slice(0..offset) {
                before.push(run);
            }
            before.encode();
            before
        };
        before.eol = eol;
        inserted.push(Rc::new(before));
    }
    // Unlike three hyphens this cannot turn the preceding paragraph into a heading.
    inserted.push(Rc::new(Line {
        block: Block {
            kind: Kind::Rule,
            ..Block::default()
        },
        markdown: "***".to_owned(),
        eol,
        ..Line::default()
    }));
    let mut after = Line {
        eol: source.eol,
        ..Line::default()
    };
    for run in source.slice(offset..source.len) {
        after.push(run);
    }
    after.encode();
    let destination = row + inserted.len();
    inserted.push(Rc::new(after));
    doc.lines.splice(row..=row, inserted);
    doc.rebuild();
    Some(doc.row_start(destination))
}

fn cell_ranges(line: &Line, offset: usize) -> (usize, Vec<Range<usize>>) {
    let mut cells = Vec::new();
    let mut start = 0;
    for (index, ch) in line.runs.iter().flat_map(|r| r.text.chars()).enumerate() {
        if ch == '\t' {
            cells.push(start..index);
            start = index + 1;
        }
    }
    cells.push(start..line.len);
    let column = cells.partition_point(|range| range.end < offset);
    (column, cells)
}

fn separator(header: &Line) -> Option<(&'static str, Vec<String>)> {
    let eol = if header.after.starts_with("\r\n") { "\r\n" } else { "\n" };
    let raw = header.after.strip_prefix(eol)?.trim().trim_matches('|');
    let mut alignments = Vec::new();
    for marker in raw.split('|').map(str::trim) {
        let dashes = marker.trim_matches(':');
        if dashes.is_empty() || !dashes.bytes().all(|c| c == b'-') {
            return None;
        }
        alignments.push(marker.to_owned());
    }
    Some((eol, alignments))
}

fn table(doc: &mut Document, selection: Range<usize>, command: Structure) -> Option<usize> {
    let (row, offset) = doc.position(selection.start);
    let rows = doc.table_rows(row)?;
    let start = rows.start;
    let end = rows.end;
    if selection.end > doc.row_start(end - 1) + doc.lines[end - 1].len {
        return None;
    }
    if matches!(command, Structure::DeleteTable) {
        let eol = doc.lines[end - 1].eol;
        let blank = |line: &Rc<Line>| line.block == Block::default() && line.markdown.is_empty();
        let above = start > 0 && blank(&doc.lines[start - 1]);
        let below = doc.lines.get(end).is_some_and(blank);
        let destination = start - usize::from(above);
        if below {
            doc.lines.drain(destination..end);
        } else if above {
            doc.lines.drain(rows);
            Rc::make_mut(&mut doc.lines[destination]).eol = eol;
        } else {
            doc.lines.splice(rows, [Rc::new(Line { eol, ..Line::default() })]);
        }
        doc.rebuild();
        return Some(doc.row_start(destination));
    }

    let (eol, mut alignment) = separator(&doc.lines[start])?;
    let width = alignment.len();
    let (column, cells) = cell_ranges(&doc.lines[row], offset);
    if cells.len() != width || selection.end > doc.row_start(row) + doc.lines[row].len {
        return None;
    }
    let (new_row, new_column) = match command {
        Structure::RowAbove | Structure::RowBelow => {
            let target = row + usize::from(matches!(command, Structure::RowBelow));
            let mut line = Line {
                block: Block {
                    kind: Kind::Table { header: target == start },
                    ..Block::default()
                },
                eol,
                ..Line::default()
            };
            if target == start {
                let old = Rc::make_mut(&mut doc.lines[start]);
                old.block.kind = Kind::Table { header: false };
                line.after = std::mem::take(&mut old.after);
            }
            if target == end {
                line.eol = std::mem::replace(&mut Rc::make_mut(&mut doc.lines[row]).eol, eol);
            }
            line.push(Run::new("\t".repeat(width - 1), Marks::default()));
            line.encode();
            doc.lines.insert(target, Rc::new(line));
            (target, 0)
        }
        Structure::DeleteRow if rows.len() > 1 => {
            let deleted = doc.lines.remove(row);
            if row == start {
                let promoted = Rc::make_mut(&mut doc.lines[start]);
                promoted.block.kind = Kind::Table { header: true };
                promoted.after.clone_from(&deleted.after);
            }
            if row + 1 == end {
                Rc::make_mut(&mut doc.lines[row - 1]).eol = deleted.eol;
            }
            (row.min(end - 2), column)
        }
        Structure::ColumnBefore | Structure::ColumnAfter | Structure::DeleteColumn => {
            let remove = matches!(command, Structure::DeleteColumn);
            if (remove && width == 1) || selection.end > doc.row_start(row) + cells[column].end {
                return None;
            }
            let target = column + usize::from(matches!(command, Structure::ColumnAfter));
            if remove {
                alignment.remove(target);
            } else {
                alignment.insert(target, "---".to_owned());
            }
            for index in rows {
                let old = &doc.lines[index];
                let mut groups = vec![Vec::new()];
                for run in &old.runs {
                    if run.text == "\t" {
                        groups.push(Vec::new());
                    } else {
                        groups.last_mut()?.push(run.clone());
                    }
                }
                if groups.len() != width {
                    return None;
                }
                if remove {
                    groups.remove(target);
                } else {
                    groups.insert(target, Vec::new());
                }
                let mut line = Line {
                    block: old.block,
                    eol: old.eol,
                    ..Line::default()
                };
                if index == start {
                    line.after = format!("{eol}| {} |", alignment.join(" | "));
                }
                for (i, runs) in groups.into_iter().enumerate() {
                    if i > 0 {
                        line.push(Run::new("\t".to_owned(), Marks::default()));
                    }
                    for run in runs {
                        line.push(run);
                    }
                }
                line.encode();
                doc.lines[index] = Rc::new(line);
            }
            (row, target.min(alignment.len() - 1))
        }
        _ => return None,
    };
    doc.rebuild();
    let (_, cells) = cell_ranges(&doc.lines[new_row], 0);
    Some(doc.row_start(new_row) + cells.get(new_column)?.start)
}
