//! The code beside the Font and Code Style pages, drawn with the settings the page shows.

use gpui::{AnyElement, Context, Div, HighlightStyle, Hsla, StyledText, Window, div, prelude::*, px};
use serde_json::json;

use super::super::Workbench;
use super::super::islands::CELL_RADIUS;
use crate::settings_editor::{code_style, islands::Page};
use crate::syntax::Tokenization;

/// The tokenized code of a page, kept until its language or indent changes.
pub(super) struct Sample {
    language: &'static str,
    indent: Option<Indent>,
    lines: Vec<String>,
    tokens: Tokenization,
}

#[derive(Clone, Copy, PartialEq)]
struct Indent {
    size: usize,
    spaces: bool,
}

/// `text` with its leading spaces drawn as the whitespace they stand for, and the length of that prefix.
fn visible_indent(text: &str, indent: Indent) -> (String, usize) {
    let width = text.len() - text.trim_start_matches(' ').len();
    let mut prefix = String::with_capacity(width * 3);
    match indent.spaces {
        true => prefix.extend(std::iter::repeat_n('·', width)),
        false => {
            for _ in 0..width / indent.size {
                prefix.push('→');
                prefix.extend(std::iter::repeat_n(' ', indent.size - 1));
            }
        }
    }
    let length = prefix.len();
    prefix.push_str(&text[width..]);
    (prefix, length)
}

impl Workbench {
    fn page_indent(&self) -> Indent {
        let editor = &self.settings_editor;
        let value = |key: &str| editor.model.index_of(key).map(|index| &editor.inspections[index].value);
        Indent {
            size: value("editor.tabSize").and_then(|size| size.as_u64()).unwrap_or(4).clamp(1, 16) as usize,
            spaces: value("editor.insertSpaces").is_none_or(|spaces| *spaces == json!(true)),
        }
    }

    pub(super) fn settings_sample(&mut self, page: Page, window: &Window, cx: &mut Context<Self>) -> AnyElement {
        let (language, source, indent) = match page {
            Page::CodeStyle(language) => {
                let language = language.unwrap_or(code_style::GENERAL);
                (language, code_style::sample(language), Some(self.page_indent()))
            }
            _ => (code_style::GENERAL, code_style::FONT_SAMPLE, None),
        };
        if self.settings_editor.sample.as_ref().is_none_or(|sample| sample.language != language || sample.indent != indent) {
            let spaces = " ".repeat(indent.map_or(4, |indent| indent.size));
            let lines = source.split('\n').map(|line| line.replace('\t', &spaces)).collect();
            let tokens = Tokenization::new(self.languages.grammars.grammar(language));
            self.settings_editor.sample = Some(Sample { language, indent, lines, tokens });
        }
        let colorization = crate::syntax::BracketPairColorization {
            enabled: self.global_editor_option(&crate::workbench::editor_options::BRACKET_PAIR_COLORIZATION_ENABLED),
            independent_color_pool_per_bracket_type: self.global_editor_option(&crate::workbench::editor_options::BRACKET_PAIR_COLORIZATION_INDEPENDENT_COLOR_POOL_PER_BRACKET_TYPE),
        };
        let Some(sample) = &self.settings_editor.sample else { return div().into_any_element() };
        let whitespace = HighlightStyle { color: Some(Hsla::from(self.color("editorWhitespace.foreground"))), ..HighlightStyle::default() };
        let lines: Vec<AnyElement> = (0..sample.lines.len())
            .map(|index| {
                let text = &sample.lines[index];
                let mut highlights = sample.tokens.highlights(&self.theme, &self.languages, &sample.lines, index, 4, colorization);
                let Some(indent) = indent else { return StyledText::new(text.clone()).with_highlights(highlights).into_any_element() };
                let hidden = text.len() - text.trim_start_matches(' ').len();
                let (text, length) = visible_indent(text, indent);
                highlights.retain_mut(|(range, _)| {
                    *range = range.start.max(hidden) - hidden + length..range.end.max(hidden) - hidden + length;
                    range.start < range.end
                });
                if length > 0 {
                    highlights.insert(0, (0..length, whitespace));
                }
                StyledText::new(text).with_highlights(highlights).into_any_element()
            })
            .collect();
        self.sample_card("editor.background", "editor.foreground", lines, window, cx)
    }

    /// Lines of code on a card in the font of the editor.
    pub(super) fn sample_card(&self, background: &str, foreground: &str, lines: Vec<AnyElement>, window: &Window, _cx: &mut Context<Self>) -> AnyElement {
        let font = self.global_editor_font(window);
        let lines: Vec<Div> = lines.into_iter().map(|line| div().h(px(font.line_height)).flex().child(line)).collect();
        div()
            .id("settings-sample")
            .debug_selector(|| "settings-sample".into())
            .size_full()
            .overflow_scroll()
            .p(px(12.))
            .rounded(px(CELL_RADIUS))
            .border_1()
            .border_color(self.settings_divider())
            .bg(self.color(background))
            .text_color(self.color(foreground))
            .font_family(font.family)
            .font_features(self.global_editor_font_features())
            .font_weight(font.weight)
            .text_size(px(font.size))
            .line_height(px(font.line_height))
            .whitespace_nowrap()
            .children(lines)
            .into_any_element()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_indent_shows_as_dots_or_arrows() {
        assert_eq!(visible_indent("    a b", Indent { size: 4, spaces: true }), ("····a b".to_string(), 8));
        assert_eq!(visible_indent("    a b", Indent { size: 2, spaces: false }), ("→ → a b".to_string(), 8));
        assert_eq!(visible_indent("a", Indent { size: 2, spaces: false }), ("a".to_string(), 0));
    }
}
