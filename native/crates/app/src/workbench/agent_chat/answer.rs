//! The prose of an agent: its answer, a thought, a plan. Markdown with sizes for a side bar, tables, task lists and
//! code blocks that name their language and can be copied or inserted.
use super::super::{
    HoverContent, HoverOptions,
    editor_options::FONT_FAMILY,
    editor_view::font_info::resolve_family,
    markdown_view::{MARKDOWN_TEXTS, MarkdownStyle, inline_slice},
};
use super::*;
use crate::{
    markdown::{Align, Block, Inline},
    syntax::Tokenization,
    theme::color_mix,
};
use gpui::{AnyElement, ClipboardItem, Div, ElementId, HighlightStyle, Rgba, Role, Stateful, StyledText};
use std::{cell::RefCell, ops::Range, rc::Rc, time::Duration};

/// The code blocks of about two long answers.
const KEPT: usize = 48;
/// The lines of a patch in the feed. An approval shows all of them.
pub(super) const PATCH_LINES: usize = 400;
const TAB: usize = 4;
pub(super) const CODE_SIZE: f32 = 12.;
pub(super) const CODE_LINE: f32 = 18.;
/// How long a copy button shows that it copied.
const COPIED: Duration = Duration::from_millis(1400);

#[derive(Clone, Copy)]
pub(super) struct Prose {
    pub size: f32,
    pub line: f32,
    pub color: Rgba,
    /// The text takes part in the window's selection. The rows of a virtual list cannot: they measure out of order.
    pub selectable: bool,
    /// Its code can go to the active editor, which a page in an editor tab is itself.
    pub inserts: bool,
}

type Runs = Vec<(Range<usize>, HighlightStyle)>;

/// A code block with its colors. While an answer streams, only its last line and the new ones are tokenized again.
struct Kept {
    language: String,
    source: String,
    lines: Vec<String>,
    tokens: Tokenization,
    /// The runs of each line, from the line's own start.
    runs: Vec<Runs>,
    shown: (SharedString, Rc<Runs>),
}

#[derive(Default)]
pub(super) struct Codes(RefCell<Vec<Kept>>);

fn split(text: &str) -> Vec<String> {
    text.split('\n').map(|line| line.strip_suffix('\r').unwrap_or(line).to_owned()).collect()
}

/// The lines as one text with its runs, tabs as spaces.
fn join(lines: &[String], runs: &[Runs]) -> (SharedString, Rc<Runs>) {
    let mut text = String::new();
    let mut all = Vec::with_capacity(runs.iter().map(Vec::len).sum());
    for (index, line) in lines.iter().enumerate() {
        if index > 0 {
            text.push('\n');
        }
        let start = text.len();
        text.push_str(&crate::editor::expand_tabs(line, TAB));
        all.extend(runs.get(index).into_iter().flatten().map(|(range, style)| (start + range.start..start + range.end, *style)));
    }
    (text.into(), Rc::new(all))
}

impl Kept {
    fn new(language: &str, source: &str, tokens: Tokenization, theme: &crate::theme::Theme) -> Self {
        let mut kept = Self {
            language: language.to_owned(),
            source: source.to_owned(),
            lines: split(source),
            tokens,
            runs: Vec::new(),
            shown: Default::default(),
        };
        kept.color(0, theme);
        kept
    }

    fn color(&mut self, from: usize, theme: &crate::theme::Theme) {
        self.runs.truncate(from);
        for index in from..self.lines.len() {
            self.runs.push(self.tokens.token_styles(theme, &self.lines, index, TAB));
        }
        self.shown = join(&self.lines, &self.runs);
    }

    fn grow(&mut self, source: &str, theme: &crate::theme::Theme) {
        let last = self.lines.len() - 1;
        let start = self.lines[last].len();
        // A line that ended in a carriage return was kept without it.
        let begin = self.source.rfind('\n').map_or(0, |at| at + 1);
        let tail = split(&source[begin..]);
        let inserted = tail.join("\n");
        self.lines.truncate(last);
        self.lines.extend(tail);
        match inserted.get(start..).filter(|_| inserted.starts_with(&self.source[begin..begin + start])) {
            Some(inserted) => self.tokens.accept_edit(&self.lines, last, start, "", inserted),
            None => self.tokens.force_retokenize(&self.lines),
        }
        self.source = source.to_owned();
        self.color(last, theme);
    }
}

impl Codes {
    pub(super) fn clear(&self) {
        self.0.borrow_mut().clear();
    }

    fn get(&self, language: &str, source: &str, theme: &crate::theme::Theme, tokens: impl FnOnce() -> Tokenization) -> (SharedString, Rc<Runs>) {
        let mut all = self.0.borrow_mut();
        // The block that streams is the newest one and only ever grows.
        let known = all.iter().position(|kept| kept.language == language && kept.source == source);
        let known = known.or_else(|| {
            let newest = all.first().filter(|kept| kept.language == language && !kept.source.is_empty() && source.starts_with(&kept.source));
            newest.map(|_| 0)
        });
        if let Some(index) = known {
            all[..=index].rotate_right(1);
            if all[0].source != source {
                all[0].grow(source, theme);
            }
            return all[0].shown.clone();
        }
        let tokens = tokens();
        // The grammar comes with its extension, a moment after the window.
        let ready = tokens.textmate_grammar().is_some();
        let kept = Kept::new(language, source, tokens, theme);
        let shown = kept.shown.clone();
        if ready {
            all.truncate(KEPT - 1);
            all.insert(0, kept);
        }
        shown
    }
}

/// A fence such as `rust`, `rust:src/main.rs` or `12:20:src/main.rs`: the language as written, and the file.
fn fence(info: &str) -> (&str, Option<&str>) {
    let Some((first, rest)) = info.split_once(':') else { return (info, None) };
    let number = |text: &str| !text.is_empty() && text.bytes().all(|b| b.is_ascii_digit());
    match rest.split_once(':') {
        Some((end, path)) if number(first) && number(end) => ("", Some(path)),
        _ if number(first) => ("", None),
        _ => (first, Some(rest).filter(|path| !path.is_empty())),
    }
}

/// Names people give a language in a fence that are neither its name nor the extension of its files.
fn alias(name: &str) -> &str {
    match name {
        "shell" | "console" | "sh-session" | "shell-session" | "terminal" | "fish" => "sh",
        "golang" => "go",
        "objc" | "obj-c" => "m",
        "c++" => "cpp",
        "node" => "js",
        "docker" => "dockerfile",
        "yml" => "yaml",
        "patch" => "diff",
        "text" | "txt" | "plain" => "plaintext",
        "postgres" | "postgresql" | "mysql" | "sqlite" | "plsql" | "tsql" => "sql",
        "mongodb" => "json",
        name => name,
    }
}

impl Workbench {
    /// The language of a fence, by its ID, its name, or a file name that has it as the extension.
    pub(super) fn agent_language(&self, name: &str, path: Option<&str>) -> String {
        let name = name.to_lowercase();
        let name = alias(&name);
        let languages = &self.languages;
        if !name.is_empty() {
            if languages.is_registered(name) {
                return name.to_owned();
            }
            if let Some(id) = languages.id_by_name(name).or_else(|| languages.guess_language(Path::new(&format!("a.{name}")), "")) {
                return id.to_owned();
            }
        }
        let known = path.and_then(|path| languages.guess_language(Path::new(super::trail::file_name(path)), ""));
        known.unwrap_or("plaintext").to_owned()
    }

    /// The text of a code block and its colors, kept until the theme changes.
    pub(super) fn agent_colors(&self, language: &str, text: &str) -> (SharedString, Rc<Runs>) {
        let grammars = &self.languages.grammars;
        self.agent_chat.codes.get(language, text, &self.theme, || Tokenization::new(grammars.grammar(language)))
    }

    pub(super) fn agent_code_font(&self, window: &Window) -> &'static str {
        resolve_family(&self.global_editor_option(&FONT_FAMILY), window)
    }

    /// A hairline on the panel, as every frame of the feed has.
    pub(super) fn agent_line(&self) -> Rgba {
        match self.theme.color("contrastBorder") {
            Some(border) => border,
            None => Rgba {
                a: 0.13,
                ..self.foreground_or("foreground")
            },
        }
    }

    /// The fill of the frames of the feed: a shade over the panel in any theme.
    pub(super) fn agent_fill(&self, strength: f32) -> Rgba {
        if self.theme.kind.is_high_contrast() {
            return gpui::transparent_black().into();
        }
        Rgba {
            a: strength,
            ..self.foreground_or("foreground")
        }
    }

    /// An icon button of the feed.
    pub(super) fn agent_tool(&self, id: impl Into<ElementId>, icon: &str, label: &'static str) -> Stateful<Div> {
        let id = id.into();
        let hover = self.color("toolbar.hoverBackground");
        div()
            .id(id.clone())
            .role(Role::Button)
            .aria_label(label)
            .relative()
            .flex_none()
            .rounded(px(self.ui_radius(4.)))
            .cursor_pointer()
            .hover(move |button| button.bg(hover))
            .child(self.icon(icon, 22., 14., self.foreground_or("descriptionForeground")))
            .child(self.hover_target(id, HoverContent::Text(label.into()), HoverOptions::element()))
    }

    /// A copy button, which shows a check for a moment.
    pub(super) fn agent_copy(&self, key: String, label: &'static str, text: impl Fn(&Self) -> String + 'static, cx: &mut Context<Self>) -> Stateful<Div> {
        let copied = self.agent_chat.copied.as_ref() == Some(&key);
        let id = SharedString::from(format!("agents-copy-{key}"));
        let selector = id.to_string();
        self.agent_tool(id, if copied { "check" } else { "copy" }, if copied { "Copied" } else { label })
            .debug_selector(move || selector.clone())
            .on_click(cx.listener(move |wb, _, _, cx| {
                cx.stop_propagation();
                cx.write_to_clipboard(ClipboardItem::new_string(text(wb)));
                wb.agent_chat.copied = Some(key.clone());
                let shown = key.clone();
                cx.spawn(async move |wb, cx| {
                    cx.background_executor().timer(COPIED).await;
                    let _ = wb.update(cx, |wb, cx| {
                        if wb.agent_chat.copied.take_if(|key| *key == shown).is_some() {
                            cx.notify();
                        }
                    });
                })
                .detach();
                cx.notify();
            }))
    }

    /// The blocks of `text` under each other.
    pub(super) fn agent_prose(&self, id: &str, blocks: &[Block], prose: Prose, window: &Window, cx: &mut Context<Self>) -> Div {
        self.agent_blocks(id, blocks, prose, 0, window, cx).gap(px(prose.line * 0.5))
    }

    fn agent_blocks(&self, id: &str, blocks: &[Block], prose: Prose, depth: usize, window: &Window, cx: &mut Context<Self>) -> Div {
        let mut column = div().w_full().min_w_0().flex().flex_col();
        for (index, block) in blocks.iter().enumerate() {
            let id = format!("{id}-{index}");
            let element = match block {
                Block::Paragraph(inline) => div().line_height(px(prose.line)).child(self.agent_inline(&id, inline, prose, cx)).into_any_element(),
                Block::Heading(level, inline) => {
                    let scale = match level {
                        1 => 1.35,
                        2 => 1.2,
                        3 => 1.08,
                        _ => 1.,
                    };
                    let prose = Prose {
                        size: prose.size * scale,
                        line: (prose.line * scale).round(),
                        ..prose
                    };
                    div()
                        .when(index > 0, |heading| heading.pt(px(6.)))
                        .text_size(px(prose.size))
                        .line_height(px(prose.line))
                        .child(self.agent_strong(&id, inline, prose, cx))
                        .into_any_element()
                }
                Block::Code { language, text } => self.agent_code(&id, language, text, prose, window, cx).into_any_element(),
                Block::List { start, items } => self.agent_list(&id, *start, items, prose, depth, window, cx).into_any_element(),
                Block::Quote(blocks) => {
                    let muted = self.foreground_or("descriptionForeground");
                    div()
                        .pl(px(12.))
                        .border_l(px(3.))
                        .border_color(self.agent_line())
                        .text_color(muted)
                        .child(self.agent_blocks(&id, blocks, Prose { color: muted, ..prose }, depth, window, cx).gap(px(prose.line * 0.4)))
                        .into_any_element()
                }
                Block::Rule => div().h(px(1.)).my(px(4.)).bg(self.agent_line()).into_any_element(),
                Block::Table { align, rows } => self.agent_table(&id, align, rows, prose, cx),
            };
            column = column.child(element);
        }
        column
    }

    /// `agent_inline` in bold: the runs of Markdown carry their own weight, so a box around them cannot set it.
    fn agent_strong(&self, id: &str, inline: &Inline, prose: Prose, cx: &mut Context<Self>) -> AnyElement {
        let mut strong = inline_slice(inline, 0..inline.text.len());
        strong.spans.iter_mut().for_each(|span| span.bold = true);
        self.agent_inline(id, &strong, prose, cx)
    }

    fn agent_inline(&self, id: &str, inline: &Inline, prose: Prose, cx: &mut Context<Self>) -> AnyElement {
        let style = MarkdownStyle {
            font_size: prose.size,
            line_height: prose.line,
            foreground: prose.color,
            link_foreground: self.foreground_or("textLink.foreground"),
            // The fill marks code. A paler text on it would be hard to read.
            code_foreground: None,
            code_background: Some(self.agent_fill(0.09)),
            selectable: prose.selectable,
            code_font: None,
            action_handler: Some(|wb, target, window, cx| {
                if target.starts_with("https://") || target.starts_with("http://") {
                    use super::super::opener::{OpenOptions, Target};
                    drop(wb.open_link(Target::Text(target.to_owned()), OpenOptions::default(), window, cx));
                }
            }),
        };
        self.markdown_inline(id, inline, style, cx)
    }

    #[allow(clippy::too_many_arguments, reason = "what is drawn, and what drawing needs")]
    fn agent_list(&self, id: &str, start: Option<u64>, items: &[Vec<Block>], prose: Prose, depth: usize, window: &Window, cx: &mut Context<Self>) -> Div {
        let muted = self.foreground_or("descriptionForeground");
        // Room for the widest number, so the texts of a long list stay on one edge.
        let last = start.map_or(0, |first| first + items.len() as u64);
        let marker_width = if last > 99 { 30. } else if start.is_some() { 22. } else { 16. };
        let mut list = div().w_full().min_w_0().flex().flex_col().gap(px(4.));
        for (index, item) in items.iter().enumerate() {
            let task = match item.first() {
                Some(Block::Paragraph(inline)) => match inline.text.chars().next() {
                    Some(mark @ ('\u{2610}' | '\u{2611}')) => Some((mark == '\u{2611}', inline)),
                    _ => None,
                },
                _ => None,
            };
            let marker = div().flex_none().w(px(marker_width)).h(px(prose.line)).line_height(px(prose.line)).flex().items_center().text_color(muted);
            let marker = match (task, start) {
                (Some((true, _)), _) => marker.child(self.icon("pass-filled", 14., 13., self.foreground_or("charts.green"))),
                (Some((false, _)), _) => marker.child(self.icon("circle-large", 14., 13., muted)),
                (None, Some(first)) => marker.child(format!("{}.", first + index as u64)),
                (None, None) => marker.pl(px(3.)).child(if depth % 2 == 0 { "\u{2022}" } else { "\u{25E6}" }),
            };
            let id = format!("{id}-{index}");
            let mut body = div().flex_1().min_w_0().flex().flex_col().gap(px(4.));
            let mut rest = &item[..];
            if let Some((done, inline)) = task {
                let mark = inline.text.find(' ').map_or(inline.text.len(), |at| at + 1);
                let color = if done { muted } else { prose.color };
                let text = inline_slice(inline, mark..inline.text.len());
                body = body.child(div().line_height(px(prose.line)).child(self.agent_inline(&id, &text, Prose { color, ..prose }, cx)));
                rest = &item[1..];
            }
            if !rest.is_empty() {
                body = body.child(self.agent_blocks(&format!("{id}-in"), rest, prose, depth + 1, window, cx).gap(px(4.)));
            }
            list = list.child(div().w_full().min_w_0().flex().child(marker).child(body));
        }
        list
    }

    /// A table as wide as the column. Columns share the width by their longest texts, and a wide table scrolls.
    fn agent_table(&self, id: &str, align: &[Align], rows: &[Vec<Inline>], prose: Prose, cx: &mut Context<Self>) -> AnyElement {
        /// About the widest letters of the text's size, and the padding of a cell.
        const LETTER: f32 = 7.6;
        const PADDING: f32 = 20.;
        let columns = align.len().max(1);
        let mut weights = vec![4f32; columns];
        let mut least = vec![0f32; columns];
        for row in rows {
            for (column, cell) in row.iter().enumerate().take(columns) {
                weights[column] = weights[column].max(cell.text.chars().take(36).count() as f32);
                // No word breaks in the middle, except one longer than a column should be.
                let word = cell.text.split_whitespace().map(|word| word.chars().take(18).count()).max().unwrap_or_default();
                least[column] = least[column].max(word as f32 * LETTER + PADDING);
            }
        }
        let total: f32 = weights.iter().sum();
        let line = self.agent_line();
        let prose = Prose {
            size: prose.size - 1.,
            line: prose.line - 2.,
            ..prose
        };
        let mut table = div().flex().flex_col().min_w(px(least.iter().sum())).w_full();
        for (index, row) in rows.iter().enumerate() {
            let head = index == 0;
            let cells = row.iter().enumerate().map(|(column, cell)| {
                let cell_id = format!("{id}-{index}-{column}");
                let text = if head { self.agent_strong(&cell_id, cell, prose, cx) } else { self.agent_inline(&cell_id, cell, prose, cx) };
                let text = div().min_w_0().max_w_full().child(text);
                let share = gpui::relative(weights.get(column).copied().unwrap_or(4.) / total);
                div()
                    .flex()
                    .flex_shrink(1.)
                    .flex_basis(share)
                    .min_w(px(least.get(column).copied().unwrap_or(PADDING)))
                    .px(px(10.))
                    .py(px(5.))
                    .map(|cell| match align.get(column) {
                        Some(Align::End) => cell.justify_end(),
                        Some(Align::Center) => cell.justify_center(),
                        _ => cell,
                    })
                    .child(text)
            });
            let row = div()
                .flex()
                .w_full()
                .when(head, |row| row.bg(self.agent_fill(0.06)))
                .when(!head, |row| row.border_t_1().border_color(line))
                .children(cells);
            table = table.child(row);
        }
        let mut frame = div()
            .id(SharedString::from(format!("{id}-table")))
            .role(Role::Table)
            .w_full()
            .min_w_0()
            .rounded(px(self.ui_radius(6.)))
            .border_1()
            .border_color(line)
            .text_size(px(prose.size))
            .line_height(px(prose.line))
            .overflow_x_scroll()
            .child(table);
        frame.style().restrict_scroll_to_axis = Some(true);
        frame.into_any_element()
    }

    /// The frame of code and of a command: a header with what it is and its buttons, over the text.
    pub(super) fn agent_frame(&self, icon: AnyElement, title: SharedString, buttons: Vec<AnyElement>) -> Div {
        let muted = self.foreground_or("descriptionForeground");
        let line = self.agent_line();
        div()
            .w_full()
            .min_w_0()
            .overflow_hidden()
            .rounded(px(self.ui_radius(6.)))
            .border_1()
            .border_color(line)
            .bg(self.color("textCodeBlock.background"))
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(6.))
                    .h(px(28.))
                    .pl(px(8.))
                    .pr(px(4.))
                    .bg(self.agent_fill(0.04))
                    .border_b_1()
                    .border_color(line)
                    .text_size(px(11.5))
                    .line_height(px(16.))
                    .text_color(muted)
                    .child(div().flex_none().child(icon))
                    .child(div().flex_1().min_w_0().truncate().child(title))
                    .children(buttons),
            )
    }

    /// Text in the editor's font that scrolls sideways and never wraps.
    pub(super) fn agent_mono(&self, id: String, text: SharedString, runs: &Runs, selectable: bool, window: &Window) -> Stateful<Div> {
        let content = StyledText::new(text.clone()).with_highlights(runs.iter().cloned());
        let selection = selectable.then(|| self.selectable_text(MARKDOWN_TEXTS, content.layout(), text, "\n\n"));
        let mut body = div()
            .id(SharedString::from(id))
            .w_full()
            .min_w_0()
            .flex()
            .overflow_x_scroll()
            .px(px(10.))
            .py(px(8.))
            .font_family(self.agent_code_font(window))
            .text_size(px(CODE_SIZE))
            .line_height(px(CODE_LINE))
            .whitespace_nowrap()
            .child(div().flex_none().relative().children(selection).child(content));
        body.style().restrict_scroll_to_axis = Some(true);
        body
    }

    fn agent_code(&self, id: &str, info: &str, text: &str, prose: Prose, window: &Window, cx: &mut Context<Self>) -> Div {
        let (name, path) = fence(info);
        let language = self.agent_language(name, path);
        let muted = self.foreground_or("descriptionForeground");
        let title = match (path, language.as_str()) {
            (Some(path), _) => path.to_owned(),
            (None, "plaintext") if name.is_empty() || name == "text" => "Text".to_owned(),
            (None, "plaintext") => name.to_owned(),
            (None, id) => self.languages.name(id).to_owned(),
        };
        let icon = self.agent_language_icon(&language, path, muted);
        let mut buttons = Vec::with_capacity(2);
        if prose.inserts {
            let insert = text.to_owned();
            let button = self.agent_tool(SharedString::from(format!("agents-insert-{id}")), "insert", "Insert at Cursor");
            buttons.push(button.on_click(cx.listener(move |wb, _, window, cx| wb.insert_agent_code(&insert, window, cx))).into_any_element());
        }
        let copy = text.to_owned();
        buttons.push(self.agent_copy(id.to_owned(), "Copy Code", move |_| copy.clone(), cx).into_any_element());
        let frame = self.agent_frame(icon, title.into(), buttons);
        if language == "diff" {
            return frame.child(self.agent_patch(id, text, None, PATCH_LINES, window));
        }
        let (shown, runs) = self.agent_colors(&language, text);
        frame.child(self.agent_mono(format!("{id}-code"), shown, &runs, prose.selectable, window))
    }

    fn agent_language_icon(&self, language: &str, path: Option<&str>, muted: Rgba) -> AnyElement {
        let name = path.map(super::trail::file_name).unwrap_or("a");
        let themed = self.file_icons.as_ref().filter(|_| language != "plaintext").and_then(|icons| icons.file_icon(Path::new(name), language, self.theme.kind, 13., 16., muted));
        themed.map_or_else(|| self.icon("code", 16., 13., muted).into_any_element(), IntoElement::into_any_element)
    }

    /// The lines of a patch, the new ones on green and the gone ones on red, wrapped. With `language` the lines are
    /// colored as its code.
    pub(in crate::workbench) fn agent_patch(&self, id: &str, text: &str, language: Option<&str>, most: usize, window: &Window) -> Div {
        let muted = self.foreground_or("descriptionForeground");
        let tone = |line: &str, whole: &str, fallback: u32| self.theme.color(line).or_else(|| self.theme.color(whole)).unwrap_or(gpui::rgba(fallback));
        let added = tone("diffEditor.insertedLineBackground", "diffEditor.insertedTextBackground", 0x2ea04326);
        let gone = tone("diffEditor.removedLineBackground", "diffEditor.removedTextBackground", 0xf8514926);
        let (green, red) = (self.color("gitDecoration.addedResourceForeground"), self.foreground_or("gitDecoration.deletedResourceForeground"));
        let mut lines: Vec<(char, &str)> = text
            .lines()
            .map(|line| match line.chars().next() {
                Some(mark @ ('+' | '-' | ' ')) => (mark, &line[1..]),
                _ => (' ', line),
            })
            .collect();
        let rest = lines.len().saturating_sub(most);
        lines.truncate(most);
        let code: Vec<String> = lines.iter().map(|(_, line)| (*line).to_owned()).collect();
        let runs = match language {
            Some(language) => self.agent_colors(language, &code.join("\n")),
            None => join(&code, &[]),
        };
        let (shown, runs) = runs;
        let mut body = div()
            .id(SharedString::from(format!("{id}-patch")))
            .w_full()
            .min_w_0()
            .py(px(4.))
            .flex()
            .flex_col()
            .font_family(self.agent_code_font(window))
            .text_size(px(CODE_SIZE))
            .line_height(px(CODE_LINE));
        let (mut start, mut run) = (0, 0);
        for (line, (mark, _)) in shown.split('\n').zip(&lines) {
            let end = start + line.len();
            let mut styles = Vec::new();
            while let Some((range, style)) = runs.get(run).filter(|(range, _)| range.end <= end) {
                styles.push((range.start - start..range.end - start, *style));
                run += 1;
            }
            start = end + 1;
            let (fill, ink) = match mark {
                '+' => (Some(added), green),
                '-' => (Some(gone), red),
                _ => (None, muted),
            };
            let sign = if *mark == '-' { "\u{2212}".to_owned() } else { mark.to_string() };
            body = body.child(
                div()
                    .w_full()
                    .min_w_0()
                    .flex()
                    .px(px(8.))
                    .when_some(fill, |row, fill| row.bg(fill))
                    .child(div().flex_none().w(px(14.)).text_color(ink).child(sign))
                    .child(div().flex_1().min_w_0().min_h(px(CODE_LINE)).child(StyledText::new(line.to_owned()).with_highlights(styles))),
            );
        }
        if rest > 0 {
            body = body.child(div().px(px(8.)).text_color(muted).child(format!("{rest} more lines")));
        }
        div().child(body)
    }

    /// Puts code into the active editor in place of its selection, as one undo step.
    fn insert_agent_code(&mut self, text: &str, window: &mut Window, cx: &mut Context<Self>) {
        cx.stop_propagation();
        let editable = self.editors.active().is_some_and(|editor| editor.document().scheme != "output") && self.active_editor_readonly().is_none();
        if !editable {
            self.agent_chat.active_mut().notice = Some("Open an editable file to insert the code.".into());
            cx.notify();
            return;
        }
        // The snippet syntax gives the code the indentation of the line it lands on.
        let mut snippet = String::with_capacity(text.len());
        for c in text.chars() {
            if matches!(c, '$' | '}' | '\\') {
                snippet.push('\\');
            }
            snippet.push(c);
        }
        self.execute_command("editor.action.insertSnippet", vec![serde_json::json!({ "snippet": snippet })], window, cx);
    }

    /// The tint a provider is known by, mixed to stand on the panel.
    pub(super) fn agent_tint(&self, provider: Provider) -> Rgba {
        let foreground = self.foreground_or("foreground");
        match provider {
            Provider::Codex | Provider::Cursor | Provider::Local => foreground,
            Provider::Claude if self.theme.kind.is_high_contrast() => foreground,
            Provider::Claude => color_mix(gpui::rgb(0xd97757), 0.9, foreground),
        }
    }
}

pub(super) fn provider_icon(provider: Provider) -> &'static str {
    match provider {
        Provider::Codex => "openai",
        Provider::Claude => "claude",
        Provider::Cursor => "cursor",
        Provider::Local => "server",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_fence_names_a_language_a_file_or_both() {
        assert_eq!(fence("rust"), ("rust", None));
        assert_eq!(fence("rust:src/main.rs"), ("rust", Some("src/main.rs")));
        assert_eq!(fence("12:20:src/main.rs"), ("", Some("src/main.rs")));
        assert_eq!(fence(""), ("", None));
        assert_eq!((alias("shell"), alias("golang"), alias("swift")), ("sh", "go", "swift"));
    }

    #[test]
    fn joined_lines_keep_their_runs() {
        let style = HighlightStyle::default();
        let (text, runs) = join(&["ab".into(), "\tc".into()], &[vec![(0..1, style)], vec![(4..5, style)]]);
        assert_eq!(text.as_str(), "ab\n    c");
        assert_eq!(runs.iter().map(|(range, _)| &text[range.clone()]).collect::<Vec<_>>(), ["a", "c"]);
    }
}
