//! Use the editor's grammar and theme for focused source fields. InputBox uses UTF-8
//! offsets in the original value, including tabs (the editor paints expanded tabs).
use crate::{languages::Languages, theme::Theme, workbench::input_box_view::InputColors};
use gpui::Rgba;
use std::{ops::Range, rc::Rc};

/// The lines and bytes of an inline editor that are colored: large cell contents stay intact, but only this much can
/// trigger grammar work while typing.
const INLINE: (usize, usize) = (256, 32768);
const LONGEST_LINE: usize = 4096;

struct Line {
    text: String,
    /// After the line.
    state: textmate::State,
    /// Byte ranges in the line.
    colors: Vec<(Range<usize>, Rgba)>,
}

pub(in crate::workbench) struct Source {
    grammar: Rc<textmate::Grammar>,
    pub colors: InputColors,
    lines: Vec<Line>,
    limits: (usize, usize),
}

impl Source {
    pub fn new(languages: &Languages, language: &str) -> Option<Self> {
        Self::with_limits(languages, language, INLINE)
    }

    pub fn with_limits(languages: &Languages, language: &str, limits: (usize, usize)) -> Option<Self> {
        let lang = language.to_ascii_lowercase();
        let id = languages.id_by_name(&lang).unwrap_or(&lang);
        Some(Self {
            grammar: languages.grammars.grammar(id)?,
            colors: Rc::default(),
            lines: vec![],
            limits,
        })
    }

    pub fn invalidate(&mut self) {
        self.lines.clear();
        self.colors = Rc::default();
    }

    fn tokenize(&self, line: &str, theme: &Theme) -> Option<Line> {
        let (tokens, state) = self.grammar.tokenize_line(line, self.lines.last().map(|line| &line.state)).ok()?;
        let map = theme.tokens.color_map();
        let mut colors = Vec::with_capacity(tokens.len());
        for token in tokens {
            let end = token.end.min(line.len());
            if token.start >= end || !line.is_char_boundary(token.start) || !line.is_char_boundary(end) {
                continue;
            }
            let style = theme.tokens.style(&token.scopes);
            if let Some(color) = map.get(style.foreground).and_then(|hex| Rgba::try_from(hex.as_str()).ok()) {
                colors.push((token.start..end, color));
            }
        }
        Some(Line { text: line.to_owned(), state, colors })
    }

    /// Colors `text`. The lines before an edit keep theirs, and those after it too once the grammar is back in the
    /// state they were read in.
    pub fn update(&mut self, text: &str, theme: &Theme) {
        let mut end = 0;
        let fresh: Vec<&str> = text
            .split('\n')
            .take(self.limits.0)
            .take_while(|line| {
                end += line.len() + 1;
                end <= self.limits.1 + 1 && line.len() <= LONGEST_LINE
            })
            .collect();
        let same = |(old, line): &(&Line, &&str)| old.text == **line;
        let prefix = self.lines.iter().zip(&fresh).take_while(same).count();
        let suffix = self.lines[prefix..].iter().rev().zip(fresh[prefix..].iter().rev()).take_while(same).count();
        if prefix == fresh.len() && prefix == self.lines.len() {
            return;
        }
        let tail = self.lines.split_off(self.lines.len() - suffix);
        let mut before = self.lines.last().map(|line| line.state.clone());
        self.lines.truncate(prefix);
        let mut tail = tail.into_iter();
        for (index, line) in fresh.iter().enumerate().skip(prefix) {
            if index >= fresh.len() - suffix {
                let settled = match (&before, self.lines.last()) {
                    (None, None) => true,
                    (Some(before), Some(line)) => before.equals(&line.state),
                    _ => false,
                };
                if settled {
                    self.lines.extend(tail);
                    break;
                }
                before = tail.next().map(|line| line.state);
            }
            let Some(line) = self.tokenize(line, theme) else { break };
            self.lines.push(line);
        }
        let mut offset = 0;
        let colors = Rc::make_mut(&mut self.colors);
        colors.clear();
        for line in &self.lines {
            colors.extend(line.colors.iter().map(|(range, color)| (offset + range.start..offset + range.end, *color)));
            offset += line.text.len() + 1;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;

    #[test]
    fn source_fields_keep_byte_ranges_through_utf8_tabs_and_shortened_multiline_edits() {
        let root = Path::new(env!("VSCODE_SRC")).join("extensions");
        let ext = [
            exthost::scan::scan_extension(Path::new(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../port/extensions/islands")), true).unwrap(),
            exthost::scan::scan_extension(&root.join("javascript"), true).unwrap(),
        ];
        let theme = crate::theme::load_theme(&ext, "Islands Dark").unwrap();
        let mut editor = Source::new(&Languages::new(&ext), "JavaScript").unwrap();
        let sample = "const π = 3;\n\treturn '🟢';";
        editor.update(sample, &theme);
        assert!(editor.colors.iter().all(|(range, _)| sample.get(range.clone()).is_some()));
        assert!(editor.colors.iter().any(|(_, c)| *c != editor.colors[0].1));
        assert!(editor.colors.iter().any(|(range, _)| range.contains(&sample.find('🟢').unwrap())));
        let dark = editor.colors.clone();
        let theme = crate::theme::load_theme(&ext, "Islands Light").unwrap();
        editor.invalidate();
        editor.update(sample, &theme);
        assert_ne!(dark, editor.colors);
        assert!(editor.colors.iter().any(|(range, _)| range.contains(&sample.find('🟢').unwrap())));
        let one = sample.lines().next().unwrap();
        editor.update(one, &theme);
        assert!(editor.colors.iter().all(|(range, _)| range.end <= one.len()));
    }

    #[test]
    fn an_edit_colors_a_text_as_reading_it_afresh_does() {
        let root = Path::new(env!("VSCODE_SRC")).join("extensions");
        let ext = [exthost::scan::scan_extension(&root.join("theme-defaults"), true).unwrap(), exthost::scan::scan_extension(&root.join("javascript"), true).unwrap()];
        let theme = crate::theme::load_theme(&ext, "Dark Modern").unwrap();
        let languages = Languages::new(&ext);
        let mut edited = Source::new(&languages, "javascript").unwrap();
        for text in [
            "const a = 1;\nconst b = 2;\nconst c = 3;",
            "const a = 1;\n/* const b = 2;\nconst c = 3;",
            "const a = 1;\n/* const b = 2; */\nconst c = 3;",
            "const b = 2; */\nconst c = 3;",
            "const c = 3;\nconst c = 3;\nconst c = 3;",
            "const c = 3;",
            "",
        ] {
            edited.update(text, &theme);
            let mut fresh = Source::new(&languages, "javascript").unwrap();
            fresh.update(text, &theme);
            assert_eq!(edited.colors, fresh.colors, "{text}");
        }
    }
}
