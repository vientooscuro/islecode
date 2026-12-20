//! The editable projection is a list of logical lines. Markdown delimiters and list
//! markers never occupy a caret position. Cloned history steps share untouched lines.
use std::{cell::OnceCell, ops::Range, rc::Rc};

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct Link {
    pub url: std::sync::Arc<str>,
    pub title: String,
    pub image: bool,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(super) struct Marks {
    pub bold: bool,
    pub italic: bool,
    pub strike: bool,
    pub code: bool,
    pub link: Option<Rc<Link>>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Mark {
    Bold,
    Italic,
    Strike,
    Code,
}

impl Marks {
    pub fn has(&self, mark: Mark) -> bool {
        match mark {
            Mark::Bold => self.bold,
            Mark::Italic => self.italic,
            Mark::Strike => self.strike,
            Mark::Code => self.code,
        }
    }

    pub fn set(&mut self, mark: Mark, value: bool) {
        match mark {
            Mark::Bold => self.bold = value,
            Mark::Italic => self.italic = value,
            Mark::Strike => self.strike = value,
            Mark::Code => self.code = value,
        }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(super) enum Kind {
    #[default]
    Paragraph,
    Heading(u8),
    Bullet,
    Number(u64),
    Task(bool),
    Code,
    Table {
        header: bool,
    },
    Rule,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(super) struct Block {
    pub kind: Kind,
    pub quote: u8,
    pub depth: u8,
}

impl Block {
    pub fn list(self) -> bool {
        matches!(self.kind, Kind::Bullet | Kind::Number(_) | Kind::Task(_))
    }

    pub fn next(mut self) -> Self {
        self.kind = match self.kind {
            Kind::Heading(_) | Kind::Rule => Kind::Paragraph,
            Kind::Task(_) => Kind::Task(false),
            Kind::Number(number) => Kind::Number(number.saturating_add(1)),
            Kind::Table { .. } => Kind::Table { header: false },
            other => other,
        };
        self
    }
}

/// A source fragment is reused only if every byte of its visible text is still present
/// contiguously. This keeps links, escapes and alternative spellings around an edit.
#[derive(Clone, Debug)]
pub(super) struct Fragment {
    pub markdown: String,
    pub len: usize,
}

#[derive(Clone, Debug, Default)]
pub(super) struct Run {
    pub text: String,
    pub marks: Marks,
    pub original: Option<Rc<Fragment>>,
}

impl Run {
    pub fn new(text: String, marks: Marks) -> Self {
        Self { text, marks, original: None }
    }

    fn split(&self, range: Range<usize>) -> Self {
        if range.start == 0 && range.end == self.text.chars().count() {
            return self.clone();
        }
        Self::new(self.text.chars().skip(range.start).take(range.len()).collect(), self.marks.clone())
    }
}

#[derive(Clone, Debug, Default)]
pub(super) struct Line {
    pub block: Block,
    pub runs: Vec<Run>,
    /// Includes the original spelling of unchanged content. Fences and table separators
    /// stay attached to their adjacent editable line, including their line endings.
    pub before: String,
    pub markdown: String,
    pub after: String,
    pub eol: &'static str,
    pub hard_break: bool,
    pub join_left: bool,
    pub join_right: bool,
    pub indented_code: bool,
    pub len: usize,
}

impl Line {
    pub fn push(&mut self, run: Run) {
        if run.text.is_empty() {
            return;
        }
        // Tabs in a table are structural boundaries. A mark must never span two cells.
        let table = matches!(self.block.kind, Kind::Table { .. });
        if table && run.text.contains('\t') {
            for (index, cell) in run.text.split('\t').enumerate() {
                if index > 0 {
                    self.runs.push(Run::new("\t".into(), Marks::default()));
                    self.len += 1;
                }
                if !cell.is_empty() {
                    self.push(Run::new(cell.to_owned(), run.marks.clone()));
                }
            }
            return;
        }
        self.len += run.text.chars().count();
        if run.original.is_none()
            && let Some(last) = self.runs.last_mut().filter(|r| r.original.is_none() && r.marks == run.marks && !(table && r.text == "\t"))
        {
            last.text.push_str(&run.text);
        } else {
            self.runs.push(run);
        }
    }

    pub fn slice(&self, range: Range<usize>) -> Vec<Run> {
        let mut start = 0;
        let mut output = Vec::new();
        for run in &self.runs {
            if start >= range.end {
                break;
            }
            let len = run.text.chars().count();
            let from = range.start.saturating_sub(start);
            let to = range.end.saturating_sub(start).min(len);
            if from < to {
                output.push(run.split(from..to));
            }
            start += len;
        }
        output
    }

    fn marks(&self, col: usize) -> Marks {
        let mut end = 0;
        for run in &self.runs {
            end += run.text.chars().count();
            if col < end {
                return run.marks.clone();
            }
        }
        Marks::default()
    }

    fn blank(&self) -> Self {
        Self {
            block: self.block,
            before: self.before.clone(),
            after: self.after.clone(),
            eol: self.eol,
            hard_break: self.hard_break,
            indented_code: self.indented_code,
            ..Self::default()
        }
    }
}

#[derive(Debug)]
pub(super) struct Document {
    pub lines: Vec<Rc<Line>>,
    starts: Vec<usize>,
    pub source_len: usize,
    source: OnceCell<String>,
}

impl Clone for Document {
    fn clone(&self) -> Self {
        Self {
            lines: self.lines.clone(),
            starts: self.starts.clone(),
            source_len: self.source_len,
            source: OnceCell::new(),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum BlockEdit {
    Set(Kind),
    Quote,
    Indent(bool),
    Check,
    Clear,
}

impl Document {
    pub fn new(lines: Vec<Rc<Line>>) -> Self {
        let mut doc = Self {
            lines,
            starts: Vec::new(),
            source_len: 0,
            source: OnceCell::new(),
        };
        doc.rebuild();
        doc
    }

    pub(super) fn rebuild(&mut self) {
        self.starts.clear();
        self.source.take();
        self.source_len = 0;
        let mut offset = 0;
        for line in &self.lines {
            self.starts.push(offset);
            offset += line.len + 1;
            self.source_len += line.before.len() + line.markdown.len() + line.after.len() + line.eol.len();
        }
    }

    // A visual edit shares the unchanged lines with history. Assemble the complete
    // Markdown (including embedded pictures) only on a source switch, copy or save.
    fn fragments(&self) -> impl Iterator<Item = &str> {
        self.lines
            .iter()
            .flat_map(|line| [line.before.as_str(), line.markdown.as_str(), line.after.as_str(), line.eol])
    }

    pub fn markdown(&self) -> &str {
        self.source.get_or_init(|| {
            let mut value = String::with_capacity(self.source_len);
            value.extend(self.fragments());
            value
        })
    }

    pub fn matches_source(&self, mut original: &str) -> bool {
        self.source_len == original.len()
            && self.fragments().all(|part| {
                let Some(rest) = original.strip_prefix(part) else { return false };
                original = rest;
                true
            })
    }

    pub fn text(&self) -> String {
        let mut text = String::with_capacity(self.starts.last().copied().unwrap_or_default() + self.lines.last().map_or(0, |line| line.len));
        for (index, line) in self.lines.iter().enumerate() {
            if index != 0 {
                text.push('\n');
            }
            for run in &line.runs {
                text.push_str(&run.text);
            }
        }
        text
    }

    pub fn position(&self, offset: usize) -> (usize, usize) {
        let row = self.starts.partition_point(|&start| start <= offset).saturating_sub(1);
        (row, (offset - self.starts[row]).min(self.lines[row].len))
    }

    /// Markdown tables require one cell per column. New rows keep the caret's
    /// column, and deleting across cells clears them without swallowing a divider.
    pub fn table_insertion(&self, range: &Range<usize>, text: &str) -> Option<(String, usize)> {
        let (first, from) = self.position(range.start);
        let (last, to) = self.position(range.end);
        let left = &self.lines[first];
        let right = &self.lines[last];
        if !matches!(left.block.kind, Kind::Table { .. })
            || !matches!(right.block.kind, Kind::Table { .. })
            || (range.is_empty() && !text.contains(['\n', '\t']))
            || (first != last && from == 0 && to == right.len)
        {
            return None;
        }
        let tabs = |line: &Line, range: Range<usize>| {
            line.runs
                .iter()
                .flat_map(|run| run.text.chars())
                .skip(range.start)
                .take(range.len())
                .filter(|&c| c == '\t')
                .count()
        };
        let total = tabs(left, 0..left.len);
        let before = tabs(left, 0..from);
        let after = tabs(right, to..right.len);
        let mut output = String::new();
        let mut caret = range.start;
        let mut parts = text.split('\n').enumerate().peekable();
        while let Some((index, part)) = parts.next() {
            let tail = if parts.peek().is_some() { 0 } else { after };
            let prefix = if index == 0 { before } else { before.min(total.saturating_sub(tail)) };
            if index > 0 {
                output.push('\n');
                output.push_str(&"\t".repeat(prefix));
            }
            let mut slots = total.saturating_sub(prefix + tail);
            for ch in part.chars() {
                if ch == '\t' {
                    if slots == 0 {
                        output.push(' ');
                        continue;
                    }
                    slots -= 1;
                }
                output.push(ch);
            }
            if parts.peek().is_none() {
                caret = range.start + output.chars().count();
            }
            output.push_str(&"\t".repeat(slots));
        }
        (output != text).then_some((output, caret))
    }

    pub(super) fn row_start(&self, row: usize) -> usize {
        self.starts[row]
    }

    pub(super) fn table_rows(&self, row: usize) -> Option<Range<usize>> {
        if !matches!(self.lines[row].block.kind, Kind::Table { .. }) {
            return None;
        }
        let mut first = row;
        while first > 0 && self.continues_container(first) {
            first -= 1;
        }
        if self.lines[first].block.kind != (Kind::Table { header: true }) {
            return None;
        }
        let mut end = row + 1;
        while self.continues_container(end) {
            end += 1;
        }
        Some(first..end)
    }

    pub fn last_table_cell(&self, selection: &Range<usize>) -> bool {
        let (row, column) = self.position(selection.start);
        let line = &self.lines[row];
        matches!(line.block.kind, Kind::Table { .. })
            && !self.continues_container(row + 1)
            && selection.end <= self.starts[row] + line.len
            && !line.runs.iter().flat_map(|run| run.text.chars()).skip(column).any(|ch| ch == '\t')
    }

    pub fn table_cell(&self, selection: Range<usize>, previous: bool) -> Range<usize> {
        let (row, _) = self.position(selection.start);
        let Some(rows) = self.table_rows(row) else { return selection };
        let mut cells = Vec::new();
        for i in rows {
            let line = &self.lines[i];
            let mut start = self.starts[i];
            for (offset, ch) in line.runs.iter().flat_map(|r| r.text.chars()).enumerate() {
                if ch == '\t' {
                    let end = self.starts[i] + offset;
                    cells.push(start..end);
                    start = end + 1;
                }
            }
            cells.push(start..self.starts[i] + line.len);
        }
        let index = cells.partition_point(|cell| cell.end < selection.start).min(cells.len() - 1);
        let next = if previous { index.saturating_sub(1) } else { (index + 1).min(cells.len() - 1) };
        cells[next].clone()
    }

    pub fn selected_lines(&self, range: &Range<usize>) -> Range<usize> {
        let first = self.position(range.start).0;
        let last = self.position(range.end.saturating_sub(1).max(range.start)).0;
        first..last + 1
    }

    pub fn marks(&self, range: &Range<usize>) -> Marks {
        let (row, col) = self.position(range.start);
        let at = if range.is_empty() { col.saturating_sub(1) } else { col };
        self.lines[row].marks(at)
    }

    pub fn link_range(&self, at: usize) -> Range<usize> {
        let (row, col) = self.position(at);
        let line = &self.lines[row];
        let Some(link) = line.marks(col.saturating_sub(1)).link else { return at..at };
        let mut start = 0;
        let mut active = None;
        for run in &line.runs {
            if run.marks.link.as_ref() == Some(&link) {
                active.get_or_insert(start);
            } else if let Some(first) = active.take()
                && start >= col
            {
                return self.starts[row] + first..self.starts[row] + start;
            }
            start += run.text.chars().count();
        }
        self.starts[row] + active.unwrap_or(col)..self.starts[row] + start
    }

    fn selected_columns(&self, range: &Range<usize>, row: usize) -> Range<usize> {
        let start = self.starts[row];
        range.start.saturating_sub(start)..range.end.saturating_sub(start).min(self.lines[row].len)
    }

    // A single emphasis or link can span soft line breaks. When editing it, rebalance
    // the delimiters on every affected line, leaving unrelated Markdown untouched.
    pub(super) fn detach(&mut self, rows: Range<usize>) {
        let mut from = rows.start;
        while from > 0 && self.lines[from].join_left {
            from -= 1;
        }
        let mut end = rows.end;
        while end < self.lines.len() && self.lines[end - 1].join_right {
            end += 1;
        }
        for row in (from..rows.start).chain(rows.end..end) {
            Rc::make_mut(&mut self.lines[row]).encode();
        }
    }

    pub fn format(&mut self, range: Range<usize>, update: impl Fn(&mut Marks)) {
        self.detach(self.selected_lines(&range));
        for row in self.selected_lines(&range) {
            let source = &self.lines[row];
            if matches!(source.block.kind, Kind::Code | Kind::Rule) {
                continue;
            }
            let cols = self.selected_columns(&range, row);
            let mut line = source.blank();
            for run in source.slice(0..cols.start) {
                line.push(run);
            }
            for mut run in source.slice(cols.clone()) {
                let old = run.marks.clone();
                update(&mut run.marks);
                if run.marks != old {
                    run.original = None;
                }
                line.push(run);
            }
            for run in source.slice(cols.end..source.len) {
                line.push(run);
            }
            line.encode();
            self.lines[row] = Rc::new(line);
        }
        self.rebuild();
    }

    pub fn block(&mut self, rows: Range<usize>, edit: BlockEdit) {
        self.detach(rows.clone());
        let remove = self.lines[rows.clone()].iter().all(|line| match edit {
            BlockEdit::Quote => line.block.quote > 0,
            BlockEdit::Set(kind) => matches!((kind, line.block.kind), (Kind::Number(_), Kind::Number(_)) | (Kind::Task(_), Kind::Task(_))) || kind == line.block.kind,
            _ => false,
        });
        let mut number = 1;
        for row in rows {
            let line = Rc::make_mut(&mut self.lines[row]);
            if matches!(line.block.kind, Kind::Code | Kind::Table { .. }) {
                continue;
            }
            let block = &mut line.block;
            match edit {
                BlockEdit::Quote => block.quote = u8::from(!remove),
                BlockEdit::Set(kind) => {
                    block.kind = if remove {
                        Kind::Paragraph
                    } else if matches!(kind, Kind::Number(_)) {
                        Kind::Number(number)
                    } else {
                        kind
                    };
                    if !block.list() {
                        block.depth = 0;
                    }
                }
                BlockEdit::Indent(true) if block.list() => block.depth = (block.depth + 1).min(12),
                BlockEdit::Indent(false) if block.depth > 0 => block.depth -= 1,
                BlockEdit::Indent(_) | BlockEdit::Clear => *block = Block::default(),
                BlockEdit::Check => {
                    if let Kind::Task(checked) = &mut block.kind {
                        *checked = !*checked
                    }
                }
            }
            number += 1;
            line.encode();
        }
        self.rebuild();
    }

    fn continues_container(&self, row: usize) -> bool {
        if row == 0 || row == self.lines.len() {
            return false;
        }
        let (left, right) = (&self.lines[row - 1], &self.lines[row]);
        match (left.block.kind, right.block.kind) {
            (Kind::Code, Kind::Code) => left.after.is_empty() && right.before.is_empty(),
            (Kind::Table { .. }, Kind::Table { header: false }) => true,
            _ => false,
        }
    }

    pub(super) fn code_rows(&self, row: usize) -> Option<Range<usize>> {
        if self.lines[row].block.kind != Kind::Code {
            return None;
        }
        let mut range = row..row + 1;
        while self.continues_container(range.start) {
            range.start -= 1;
        }
        while self.continues_container(range.end) {
            range.end += 1;
        }
        Some(range)
    }

    /// A user can type a closing fence after creating the block. Keep the opener's
    /// language and the closer's indentation, and widen just this pair if needed.
    fn protect_fence(&mut self, changed: Range<usize>) {
        let candidates = self.lines[changed.clone()]
            .iter()
            .map(|line| line.markdown.trim())
            .filter(|text| text.len() >= 3 && text.starts_with(['`', '~']));
        if candidates.clone().next().is_none() {
            return;
        }
        let Some(rows) = self.code_rows(changed.start) else { return };
        let opener = self.lines[rows.start].before.trim_start();
        let Some(marker @ ('`' | '~')) = opener.chars().next() else { return };
        let width = opener.chars().take_while(|&c| c == marker).count();
        let Some(longest) = candidates.filter(|text| text.chars().all(|c| c == marker)).map(str::len).max().filter(|&n| n >= width) else {
            return;
        };
        let fence = marker.to_string().repeat(longest + 1);
        let replace = |s: &mut String| {
            let start = s.len() - s.trim_start().len();
            let len = s[start..].chars().take_while(|&c| c == marker).count();
            if len > 0 && len < fence.len() {
                s.replace_range(start..start + len, &fence);
            }
        };
        replace(&mut Rc::make_mut(&mut self.lines[rows.start]).before);
        replace(&mut Rc::make_mut(&mut self.lines[rows.end - 1]).after);
    }

    /// Only ordinary paragraphs and lines of a single code block can be joined.
    /// Deleting the blank paragraph next to a fence removes that paragraph intact.
    pub fn replace(&mut self, range: Range<usize>, text: &str, marks: Marks, paste: Option<&Document>) -> bool {
        let (first, from) = self.position(range.start);
        let (last, to) = self.position(range.end);
        let crosses = (first + 1..=last).any(|row| {
            let (left, right) = (self.lines[row - 1].block.kind, self.lines[row].block.kind);
            match (left, right) {
                (Kind::Code, Kind::Code) => !self.continues_container(row),
                (Kind::Code | Kind::Table { .. }, _) | (_, Kind::Code | Kind::Table { .. }) => true,
                _ => false,
            }
        });
        let replace_whole = crosses && range.len() > 1 && from == 0 && to == self.lines[last].len && !self.continues_container(first) && !self.continues_container(last + 1);
        if crosses && !replace_whole {
            if text.is_empty() && range.len() == 1 {
                let blank = |line: &Line| line.block == Block::default() && line.len == 0 && line.markdown.is_empty();
                if blank(&self.lines[first]) {
                    self.lines.remove(first);
                } else if blank(&self.lines[last]) {
                    let removed = self.lines.remove(last);
                    Rc::make_mut(&mut self.lines[first]).eol = removed.eol;
                } else {
                    return false;
                }
                self.rebuild();
                return true;
            }
            return false;
        }
        self.detach(first..last + 1);
        let left = &self.lines[first];
        let right = &self.lines[last];
        let mut block = if replace_whole { Block::default() } else { left.block };
        let protected = matches!(block.kind, Kind::Code | Kind::Table { .. });
        let mut inserted = Vec::new();
        let eol = if left.eol.is_empty() {
            self.lines.first().map(|l| l.eol).filter(|e| !e.is_empty()).unwrap_or("\n")
        } else {
            left.eol
        };
        let mut parts = text.split('\n').enumerate().peekable();
        while let Some((i, part)) = parts.next() {
            let final_line = parts.peek().is_none();
            let mut line = Line {
                block,
                eol,
                indented_code: left.indented_code,
                ..Line::default()
            };
            if i == 0 {
                if !replace_whole {
                    line.before.clone_from(&left.before);
                }
                for run in left.slice(0..from) {
                    line.push(run);
                }
            }
            if let Some(rich) = paste.and_then(|doc| doc.lines.get(i))
                && !(protected && block.kind == Kind::Code)
            {
                if !protected {
                    if i > 0 || (from == 0 && (rich.block != Block::default() || left.len == 0 || replace_whole)) {
                        line.block = rich.block;
                        line.before.clone_from(&rich.before);
                    }
                    line.after.clone_from(&rich.after);
                }
                // A multiline paste into a cell can add empty columns on either side.
                let value = rich.runs.iter().map(|r| r.text.as_str()).collect::<String>();
                if let Some(start) = part.find(&value) {
                    line.push(Run::new(part[..start].to_owned(), Marks::default()));
                    for run in rich.runs.iter().cloned() {
                        line.push(run);
                    }
                    line.push(Run::new(part[start + value.len()..].to_owned(), Marks::default()));
                } else {
                    line.push(Run::new(part.to_owned(), Marks::default()));
                }
            } else {
                line.push(Run::new(part.to_owned(), if line.block.kind == Kind::Code { Marks::default() } else { marks.clone() }));
            }
            if final_line {
                for run in right.slice(to..right.len) {
                    line.push(run);
                }
                let split_table_header = i > 0 && matches!(right.block.kind, Kind::Table { header: true });
                if !replace_whole && !split_table_header && !right.after.is_empty() && (paste.is_none() || line.after.is_empty()) {
                    line.after.clone_from(&right.after);
                }
                line.eol = right.eol;
                line.hard_break = right.hard_break;
            } else if i == 0 && line.after.is_empty() && matches!(line.block.kind, Kind::Table { header: true }) {
                line.after.clone_from(&left.after);
            }
            if line.block.kind == Kind::Rule && line.len > 0 {
                line.block.kind = Kind::Paragraph;
            }
            line.encode();
            block = line.block.next();
            inserted.push(Rc::new(line));
        }
        let changed = first..first + inserted.len();
        self.lines.splice(first..=last, inserted);
        if self.lines[first].block.kind == Kind::Code {
            self.protect_fence(changed);
        }
        self.rebuild();
        true
    }

    pub fn clipboard(&self, range: Range<usize>) -> String {
        let mut output = String::new();
        let first = self.position(range.start).0;
        let last = self.position(range.end).0;
        for row in first..=last {
            let columns = self.selected_columns(&range, row);
            let source = &self.lines[row];
            let mut line = Line::default();
            if columns.start == 0 && columns.end == source.len && !matches!(source.block.kind, Kind::Code | Kind::Table { .. }) {
                line.block = source.block;
            }
            for run in source.slice(columns) {
                line.push(run);
            }
            line.encode();
            if row != first {
                output.push('\n');
            }
            output.push_str(&line.markdown);
        }
        output
    }
}
