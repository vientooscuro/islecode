//! pulldown-cmark supplies both the formatting and the exact original source ranges.
//! HTML remains inert text. Only changed lines go through the Markdown encoder.
use super::document::{Block, Document, Fragment, Kind, Line, Link, Marks, Run};
use pulldown_cmark::{CodeBlockKind, Event, Options, Parser, Tag, TagEnd};
use std::{ops::Range, rc::Rc};

fn append(line: &mut Line, text: &str, marks: Marks, raw: Option<&str>) {
    if text.is_empty() {
        return;
    }
    line.len += text.chars().count();
    let original = raw.map(|markdown| {
        Rc::new(Fragment {
            len: text.len(),
            markdown: markdown.to_owned(),
        })
    });
    line.runs.push(Run {
        text: text.to_owned(),
        marks,
        original,
    });
}

fn retain_fragment(line: &mut Line, first: usize, markdown: &str) {
    let runs = &mut line.runs[first..];
    let len = runs.iter().map(|run| run.text.len()).sum();
    let original = Rc::new(Fragment {
        markdown: markdown.to_owned(),
        len,
    });
    for run in runs {
        run.original = Some(original.clone());
    }
}

impl Document {
    pub fn parse(value: &str) -> Self {
        let mut starts = Vec::new();
        let mut offset = 0;
        let mut lines = Vec::new();
        for raw in value.split('\n') {
            starts.push(offset);
            offset += raw.len();
            let (body, eol) = if offset == value.len() {
                (raw, "")
            } else if let Some(body) = raw.strip_suffix('\r') {
                (body, "\r\n")
            } else {
                (raw, "\n")
            };
            lines.push(Line {
                markdown: body.to_owned(),
                eol,
                ..Line::default()
            });
            offset += 1;
        }
        let row_at = |byte: usize| starts.partition_point(|&start| start <= byte).saturating_sub(1);
        let mut hidden = vec![false; lines.len()];
        let mut lists: Vec<Option<u64>> = Vec::new();
        let mut marks = Marks::default();
        let mut stack = Vec::new();
        let mut fragment = None;
        let mut cells = 0;
        let mut in_code = false;
        let options = Options::ENABLE_STRIKETHROUGH | Options::ENABLE_TASKLISTS | Options::ENABLE_TABLES;
        for (event, range) in Parser::new_ext(value, options).into_offset_iter() {
            let row = row_at(range.start);
            let last = row_at(range.end.saturating_sub(1));
            let raw = &value[range.clone()];
            match event {
                Event::Start(tag @ (Tag::Strong | Tag::Emphasis | Tag::Strikethrough | Tag::Link { .. } | Tag::Image { .. })) => {
                    if stack.is_empty() {
                        if row == last {
                            fragment = Some((row, lines[row].runs.len()));
                        } else {
                            for i in row..last {
                                lines[i].join_right = true;
                                lines[i + 1].join_left = true;
                            }
                        }
                    }
                    stack.push(marks.clone());
                    let image = matches!(tag, Tag::Image { .. });
                    match tag {
                        Tag::Strong => marks.bold = true,
                        Tag::Emphasis => marks.italic = true,
                        Tag::Strikethrough => marks.strike = true,
                        Tag::Link { dest_url, title, .. } | Tag::Image { dest_url, title, .. } => {
                            marks.link = Some(Rc::new(Link {
                                url: dest_url.as_ref().into(),
                                title: title.to_string(),
                                image,
                            }));
                            if image && raw.starts_with("![]") {
                                // Provide a selectable caption while retaining the empty alt in the original fragment.
                                lines[row].push(Run::new("Image".into(), marks.clone()));
                            }
                        }
                        _ => unreachable!(),
                    }
                }
                Event::End(TagEnd::Strong | TagEnd::Emphasis | TagEnd::Strikethrough | TagEnd::Link | TagEnd::Image) => {
                    let closed = std::mem::replace(&mut marks, stack.pop().unwrap_or_default());
                    if stack.is_empty()
                        && let Some((i, first)) = fragment.take()
                    {
                        if lines[i].runs.len() == first && (raw.starts_with("![]") || raw.starts_with("[]")) {
                            append(&mut lines[i], if raw.starts_with('!') { "🖼" } else { "↗" }, closed, None);
                        }
                        retain_fragment(&mut lines[i], first, raw);
                    }
                }
                Event::Start(Tag::Heading { level, .. }) => {
                    lines[row].block.kind = Kind::Heading(level as u8);
                    if last > row && lines[last].markdown.trim().chars().all(|c| matches!(c, '=' | '-')) {
                        let underline = format!("{}{}", lines[last - 1].eol, lines[last].markdown);
                        lines[last - 1].markdown.push_str(&underline);
                        lines[last - 1].eol = lines[last].eol;
                        hidden[last] = true;
                    }
                }
                Event::Start(Tag::BlockQuote(_)) => {
                    for line in &mut lines[row..=last] {
                        line.block.quote = line.block.quote.saturating_add(1);
                    }
                }
                Event::Start(Tag::List(number)) => lists.push(number),
                Event::End(TagEnd::List(_)) => {
                    lists.pop();
                }
                Event::Start(Tag::Item) => {
                    let block = &mut lines[row].block;
                    block.depth = lists.len().saturating_sub(1).min(12) as u8;
                    block.kind = if let Some(Some(number)) = lists.last_mut() {
                        let next = *number;
                        *number = number.saturating_add(1);
                        Kind::Number(next)
                    } else {
                        Kind::Bullet
                    };
                }
                Event::TaskListMarker(checked) => lines[row].block.kind = Kind::Task(checked),
                Event::Start(Tag::CodeBlock(kind)) => {
                    in_code = true;
                    let fenced = matches!(kind, CodeBlockKind::Fenced(_));
                    let mut first = row;
                    let mut end = last + 1;
                    if fenced && last > row {
                        first += 1;
                        let fence = raw.chars().next().unwrap_or('`');
                        let width = raw.chars().take_while(|&c| c == fence).count();
                        let closing = lines[last].markdown.trim();
                        if closing.len() >= width && closing.chars().all(|c| c == fence) {
                            end -= 1;
                        }
                        lines[first].before = format!("{}{}", lines[row].markdown, lines[row].eol);
                        hidden[row] = true;
                        if first == end {
                            lines[first].block.kind = Kind::Code;
                            lines[first].after = std::mem::take(&mut lines[first].markdown);
                        } else if end == last {
                            lines[last - 1].after = format!("{}{}", lines[last - 1].eol, lines[last].markdown);
                            lines[last - 1].eol = lines[last].eol;
                            hidden[last] = true;
                        }
                    }
                    for line in &mut lines[first..end] {
                        line.block.kind = Kind::Code;
                        let mut body = line.markdown.as_str();
                        line.indented_code = !fenced;
                        if !fenced {
                            body = body.strip_prefix("    ").or_else(|| body.strip_prefix('\t')).unwrap_or(body);
                        }
                        line.push(Run::new(body.to_owned(), Marks::default()));
                    }
                }
                Event::End(TagEnd::CodeBlock) => in_code = false,
                Event::Start(Tag::TableHead | Tag::TableRow) => {
                    let header = matches!(event, Event::Start(Tag::TableHead));
                    lines[row].block.kind = Kind::Table { header };
                    cells = 0;
                    if header && row + 1 < lines.len() {
                        lines[row].after = format!("{}{}", lines[row].eol, lines[row + 1].markdown);
                        lines[row].eol = lines[row + 1].eol;
                        hidden[row + 1] = true;
                    }
                }
                Event::Start(Tag::TableCell) => {
                    if cells > 0 {
                        append(&mut lines[row], "\t", Marks::default(), None);
                    }
                    cells += 1;
                }
                Event::Rule => lines[row].block.kind = Kind::Rule,
                Event::HardBreak => lines[row].hard_break = true,
                Event::Code(text) if row == last => append(&mut lines[row], &text, Marks { code: true, ..marks.clone() }, Some(raw)),
                Event::Code(_) => {
                    let delimiter = raw.chars().take_while(|&ch| ch == '`').count();
                    let body = &raw[delimiter..raw.len() - delimiter];
                    for (i, part) in body.split('\n').enumerate() {
                        let line = &mut lines[row + i];
                        line.join_left |= i > 0;
                        line.join_right |= row + i < last;
                        append(line, part.trim_end_matches('\r'), Marks { code: true, ..marks.clone() }, None);
                    }
                }
                Event::InlineHtml(text) | Event::Html(text) => {
                    for (line, body) in lines[row..=last].iter_mut().zip(text.lines()) {
                        append(line, body, marks.clone(), Some(body));
                    }
                }
                Event::Text(text) if !in_code => {
                    for (i, part) in text.split('\n').enumerate() {
                        if let Some(line) = lines.get_mut(row + i) {
                            let literal = row == last && raw != part && !raw.contains('\n');
                            let escaped = range.start > 0 && value.as_bytes()[range.start - 1] == b'\\';
                            let original = if literal {
                                Some(raw)
                            } else if escaped && row == last {
                                Some(&value[range.start - 1..range.end])
                            } else {
                                None
                            };
                            append(line, part.trim_end_matches('\r'), marks.clone(), original);
                        }
                    }
                }
                _ => {}
            }
        }

        let mut visible = Vec::new();
        for (mut line, hidden) in lines.into_iter().zip(hidden) {
            if hidden {
                continue;
            }
            // Uninterpreted constructs (including reference definitions) remain editable
            // and retain their original bytes when an adjacent paragraph is modified.
            if line.block == Block::default() && !line.markdown.is_empty() {
                if line.runs.is_empty() {
                    let raw = line.markdown.clone();
                    append(&mut line, &raw, Marks::default(), Some(&raw));
                } else {
                    let leading = line.markdown.len() - line.markdown.trim_start_matches(' ').len();
                    let trailing = line.markdown.len() - line.markdown.trim_end_matches(' ').len();
                    if leading > 0 && !line.runs[0].text.starts_with(' ') {
                        line.runs.insert(0, Run::new(" ".repeat(leading), Marks::default()));
                        line.len += leading;
                    }
                    if trailing > 0 && !line.hard_break && !line.runs.last().unwrap().text.ends_with(' ') {
                        line.push(Run::new(" ".repeat(trailing), Marks::default()));
                    }
                }
            }
            visible.push(Rc::new(line));
        }
        Self::new(visible)
    }

    /// Only the lines containing the anchor and caret need a source map. A link
    /// destination can contain the same text as the next visible word.
    pub fn project(&self, selection: (usize, usize), to_visual: bool) -> (usize, usize) {
        let mut result = [None, None];
        let (mut source, mut visual) = (0, 0);
        for (i, line) in self.lines.iter().enumerate() {
            source += line.before.chars().count();
            let width = line.markdown.chars().count();
            let next_source = source + width + line.after.chars().count() + line.eol.chars().count();
            let next_visual = visual + line.len + 1;
            let next = if to_visual { next_source } else { next_visual };
            let mut columns = None;
            for (slot, index) in [selection.0, selection.1].into_iter().enumerate() {
                if result[slot].is_some() || (index >= next && i + 1 < self.lines.len()) {
                    continue;
                }
                let end = index > selection.0.min(selection.1);
                let local = index.saturating_sub(if to_visual { source } else { visual });
                let column = if width == line.len || (to_visual && local == 0) {
                    local.min(if to_visual { line.len } else { width })
                } else {
                    let map = columns.get_or_insert_with(|| line.source_columns(width));
                    if to_visual {
                        map.partition_point(|span| span.start < local)
                    } else if end && local > 0 {
                        map.get(local - 1).map_or(width, |span| span.end)
                    } else {
                        map.get(local).map_or(width, |span| span.start)
                    }
                };
                result[slot] = Some(if to_visual { visual } else { source } + column);
            }
            if let [Some(anchor), Some(caret)] = result {
                return (anchor, caret);
            }
            source = next_source;
            visual = next_visual;
        }
        (0, 0)
    }
}

impl Line {
    fn source_columns(&self, width: usize) -> Vec<Range<usize>> {
        let mut map = Vec::with_capacity(self.len);
        let (mut byte, mut column) = (0, 0);
        let options = Options::ENABLE_STRIKETHROUGH | Options::ENABLE_TASKLISTS | Options::ENABLE_TABLES;
        // Parse either kind of table row as a one-row table. Without the separator
        // pulldown-cmark sees the pipes as text and includes them in the source map.
        let table = matches!(self.block.kind, Kind::Table { .. }).then(|| {
            let cells = 1 + self.runs.iter().map(|run| run.text.matches('\t').count()).sum::<usize>();
            format!("{}\n{}|", self.markdown, "| --- ".repeat(cells))
        });
        let mut first_cell = true;
        for (event, mut span) in Parser::new_ext(table.as_deref().unwrap_or(&self.markdown), options).into_offset_iter() {
            if span.start > self.markdown.len() {
                break;
            }
            let text = match event {
                Event::Start(Tag::TableCell) => {
                    if first_cell {
                        first_cell = false;
                    } else if let Some(separator) = self.markdown.get(byte..span.start).and_then(|s| s.rfind('|')) {
                        let pipe = byte + separator;
                        column += self.markdown[byte..pipe].chars().count();
                        map.push(column..column + 1);
                        column += 1;
                        byte = pipe + 1;
                    }
                    continue;
                }
                Event::Text(text) | Event::InlineHtml(text) | Event::Html(text) => text,
                Event::Code(text) => {
                    let raw = &self.markdown[span.clone()];
                    let fence = raw.bytes().take_while(|&c| c == b'`').count();
                    span.start += fence + usize::from(raw.len() > 2 * fence + text.len());
                    span.end = (span.start + text.len()).min(span.end);
                    text
                }
                _ => continue,
            };
            if span.start < byte || !self.markdown.is_char_boundary(span.start) || !self.markdown.is_char_boundary(span.end) {
                break;
            }
            column += self.markdown[byte..span.start].chars().count();
            let raw = &self.markdown[span.clone()];
            let end = column + raw.chars().count();
            if raw == text.as_ref() {
                map.extend((column..end).map(|x| x..x + 1));
            } else if text.chars().count() == 1 {
                map.push(column..end);
            } else {
                break;
            }
            column = end;
            byte = span.end;
        }
        if map.len() == self.len {
            return map;
        }

        // Continued spans can require surrounding lines to parse in isolation.
        let mut original = self.markdown.chars().enumerate();
        self.runs
            .iter()
            .flat_map(|run| run.text.chars())
            .map(|ch| {
                let index = original.find(|(_, c)| *c == ch || (ch == '\t' && *c == '|')).map_or(width, |(i, _)| i);
                index..(index + 1).min(width)
            })
            .collect()
    }
}

#[derive(Clone, PartialEq, Eq)]
enum Wrapper {
    Link(Rc<Link>),
    Strong,
    Italic,
    Strike,
}

impl Wrapper {
    fn applies(&self, marks: &Marks) -> bool {
        match self {
            Self::Strong => marks.bold,
            Self::Italic => marks.italic,
            Self::Strike => marks.strike,
            Self::Link(link) => marks.link.as_ref() == Some(link),
        }
    }

    fn write(&self, output: &mut String, close: bool) {
        match self {
            Self::Link(link) if close => {
                output.push_str("](");
                let quote = link.url.contains([' ', '(', ')']);
                if quote {
                    output.push('<');
                }
                if link.url.contains(['\\', '<', '>']) {
                    output.push_str(&link.url.replace('\\', "\\\\").replace('<', "%3C").replace('>', "%3E"));
                } else {
                    output.push_str(&link.url);
                }
                if quote {
                    output.push('>');
                }
                if !link.title.is_empty() {
                    output.push_str(" \"");
                    output.push_str(&link.title.replace('\\', "\\\\").replace('"', "\\\""));
                    output.push('"');
                }
                output.push(')');
            }
            Self::Link(link) => output.push_str(if link.image { "![" } else { "[" }),
            Self::Strong => output.push_str("**"),
            Self::Italic => output.push('*'),
            Self::Strike => output.push_str("~~"),
        }
    }
}

fn escape(output: &mut String, text: &str, table: bool, first_entity: bool, last_entity: bool) {
    for (index, ch) in text.char_indices() {
        let rest = &text[index + ch.len_utf8()..];
        if ch.is_alphanumeric() && ((first_entity && index == 0) || (last_entity && rest.is_empty())) {
            output.push_str(&format!("&#{};", ch as u32));
            continue;
        }
        if ch == '\t' && table {
            output.push_str(" | ");
            continue;
        }
        let special = matches!(ch, '\\' | '*' | '_' | '[' | ']' | '`' | '<' | '~')
            || (table && ch == '|')
            || (matches!(ch, '#' | '-' | '+' | '>') && index == 0 && output.trim().is_empty())
            || (matches!(ch, '.' | ')') && index > 0 && text[..index].bytes().all(|b| b.is_ascii_digit()) && rest.starts_with(' '))
            || (ch == '&' && rest.split_whitespace().next().is_some_and(|s| s.contains(';')));
        if special {
            output.push('\\');
        }
        output.push(ch);
    }
}

fn code(output: &mut String, text: &str) {
    let width = text.split(|ch| ch != '`').map(str::len).max().unwrap_or_default() + 1;
    let fence = "`".repeat(width);
    let pad = text.starts_with('`') || text.ends_with('`') || (text.starts_with(' ') && text.ends_with(' ') && !text.trim().is_empty());
    output.push_str(&fence);
    if pad {
        output.push(' ');
    }
    output.push_str(text);
    if pad {
        output.push(' ');
    }
    output.push_str(&fence);
}

fn write_runs(output: &mut String, runs: &[Run], table: bool) {
    let mut open = Vec::<Wrapper>::new();
    for (i, run) in runs.iter().enumerate() {
        let mut marks = run.marks.clone();
        let mut body = run.text.as_str();
        let mut prefix = "";
        let mut suffix = "";
        if !marks.code {
            let trimmed = body.trim_start_matches(' ');
            (prefix, body) = body.split_at(body.len() - trimmed.len());
            (body, suffix) = body.split_at(body.trim_end_matches(' ').len());
            if body.is_empty() {
                marks = Marks::default();
            }
        }
        while open.iter().any(|wrapper| !wrapper.applies(&marks)) {
            open.pop().unwrap().write(output, true);
        }
        output.push_str(prefix);
        let mut entering = Vec::new();
        if let Some(link) = &marks.link {
            entering.push(Wrapper::Link(link.clone()));
        }
        entering.extend([Wrapper::Strong, Wrapper::Italic, Wrapper::Strike]);
        entering.retain(|w| w.applies(&marks) && !open.contains(w));
        // Prefer the longest-lived outer mark, keeping nested emphasis balanced.
        entering.sort_by_cached_key(|w| std::cmp::Reverse(runs[i..].iter().take_while(|r| w.applies(&r.marks)).count()));
        for wrapper in entering {
            wrapper.write(output, false);
            open.push(wrapper);
        }
        if marks.code {
            if table && body.contains('|') {
                code(output, &body.replace('|', "\\|"));
            } else {
                code(output, body);
            }
        } else {
            // A delimiter beside punctuation (including an emoji) cannot open/close
            // emphasis against a word. A Markdown character reference on the plain
            // side gives the delimiter a boundary without adding an invisible glyph.
            let punctuation = |c: char| !c.is_alphanumeric() && !c.is_whitespace();
            let boundary = |r: &Run| (r.marks.bold && !marks.bold) || (r.marks.italic && !marks.italic) || (r.marks.strike && !marks.strike);
            let first = i > 0 && boundary(&runs[i - 1]) && runs[i - 1].text.ends_with(punctuation);
            let last = runs.get(i + 1).is_some_and(|r| boundary(r) && r.text.starts_with(punctuation));
            escape(output, body, table, first, last);
        }
        if !suffix.is_empty() {
            while open.last().is_some_and(|w| !runs.get(i + 1).is_some_and(|r| w.applies(&r.marks))) {
                open.pop().unwrap().write(output, true);
            }
            output.push_str(suffix);
        }
    }
    for wrapper in open.into_iter().rev() {
        wrapper.write(output, true);
    }
}

fn preserve(runs: &[Run], start: usize) -> Option<(Range<usize>, &str)> {
    let original = runs[start].original.as_ref()?;
    let related = |run: &&Run| run.original.as_ref().is_some_and(|other| Rc::ptr_eq(original, other));
    let count = runs[start..].iter().take_while(related).count();
    let end = start + count;
    if runs[start..end].iter().map(|r| r.text.len()).sum::<usize>() != original.len {
        return None;
    }
    // Removing a space can turn an underscore delimiter into a literal word
    // character. Re-encode just that fragment with intraword-safe asterisks.
    if original.markdown.starts_with('_')
        && ((start > 0 && runs[start - 1].text.ends_with(char::is_alphanumeric)) || runs.get(end).is_some_and(|next| next.text.starts_with(char::is_alphanumeric)))
    {
        return None;
    }
    let overlaps = |a: &Marks, b: &Marks| (a.bold && b.bold) || (a.italic && b.italic) || (a.strike && b.strike) || (a.code && b.code) || (a.link.is_some() && a.link == b.link);
    if (start > 0 && overlaps(&runs[start - 1].marks, &runs[start].marks)) || (end < runs.len() && overlaps(&runs[end - 1].marks, &runs[end].marks)) {
        return None;
    }
    Some((start..end, &original.markdown))
}

impl Line {
    pub fn encode(&mut self) {
        self.join_left = false;
        self.join_right = false;
        let mut output = String::new();
        if self.block.kind == Kind::Code {
            if self.indented_code {
                output.push_str("    ");
            }
            for run in &self.runs {
                output.push_str(&run.text);
            }
            if !self.after.is_empty() && !self.after.starts_with(['\r', '\n']) && !output.is_empty() {
                self.after.insert(0, '\n');
            }
            self.markdown = output;
            return;
        }
        output.push_str(&"> ".repeat(self.block.quote.into()));
        output.push_str(&"    ".repeat(self.block.depth.into()));
        let table = matches!(self.block.kind, Kind::Table { .. });
        match self.block.kind {
            Kind::Paragraph | Kind::Code => {}
            Kind::Bullet => output.push_str("- "),
            Kind::Number(n) => output.push_str(&format!("{n}. ")),
            Kind::Task(checked) => output.push_str(if checked { "- [x] " } else { "- [ ] " }),
            Kind::Heading(n) => output.push_str(&format!("{} ", "#".repeat(n.into()))),
            Kind::Rule => output.push_str("---"),
            Kind::Table { .. } => output.push_str("| "),
        }
        let mut cursor = 0;
        let mut start = 0;
        while cursor < self.runs.len() {
            if let Some((range, raw)) = preserve(&self.runs, cursor)
                && !(table && raw.contains('|'))
            {
                write_runs(&mut output, &self.runs[start..cursor], table);
                output.push_str(raw);
                cursor = range.end;
                start = cursor;
            } else {
                cursor += 1;
            }
        }
        write_runs(&mut output, &self.runs[start..], table);
        if table {
            output.push_str(" |");
        } else if self.hard_break {
            output.push_str("  ");
        }
        // Four spaces or a tab at the start of a plain paragraph would turn it
        // back into code when the user reopens the field.
        if self.block == Block::default() && (output.starts_with("    ") || output.trim_start_matches(' ').starts_with('\t')) {
            let leading = if output.starts_with('\t') { "&#9;" } else { "&#32;" };
            output.replace_range(..1, leading);
        }
        self.markdown = output;
    }
}
