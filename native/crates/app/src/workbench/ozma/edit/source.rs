//! Use the editor's grammar and theme for focused source fields. InputBox uses UTF-8
//! offsets in the original value, including tabs (the editor paints expanded tabs).
use crate::{languages::Languages, theme::Theme, workbench::input_box_view::InputColors};
use gpui::Rgba;
use std::rc::Rc;

pub(super) struct Source {
    grammar: Rc<textmate::Grammar>,
    pub colors: InputColors,
    lines: Vec<(String, textmate::State)>,
}

impl Source {
    pub fn new(languages: &Languages, language: &str) -> Option<Self> {
        let lang = language.to_ascii_lowercase();
        let id = languages.id_by_name(&lang).unwrap_or(&lang);
        Some(Self {
            grammar: languages.grammars.grammar(id)?,
            colors: Rc::default(),
            lines: vec![],
        })
    }

    pub fn invalidate(&mut self) {
        self.lines.clear();
        self.colors = Rc::default();
    }

    pub fn update(&mut self, text: &str, theme: &Theme) {
        // This is an inline editor. Keep large cell contents intact, but limit the
        // portion that can trigger grammar work while typing.
        let mut offset = 0;
        let mut count = 0;
        let mut changed = false;
        for (line_no, line) in text.split('\n').take(256).enumerate() {
            if offset + line.len() > 32768 || line.len() > 4096 {
                break;
            }
            if !changed && self.lines.get(line_no).is_some_and(|(old, _)| old == line) {
                offset += line.len() + 1;
                count += 1;
                continue;
            }
            if !changed {
                changed = true;
                self.lines.truncate(line_no);
                Rc::make_mut(&mut self.colors).retain(|(range, _)| range.end <= offset);
            }
            let Ok((tokens, state)) = self.grammar.tokenize_line(line, self.lines.last().map(|(_, state)| state)) else {
                break;
            };
            self.lines.push((line.to_owned(), state));
            let colors = Rc::make_mut(&mut self.colors);
            let map = theme.tokens.color_map();
            for token in tokens {
                let end = token.end.min(line.len());
                if token.start >= end || !line.is_char_boundary(token.start) || !line.is_char_boundary(end) {
                    continue;
                }
                let style = theme.tokens.style(&token.scopes);
                if let Some(color) = map.get(style.foreground).and_then(|hex| Rgba::try_from(hex.as_str()).ok()) {
                    colors.push((offset + token.start..offset + end, color));
                }
            }
            offset += line.len() + 1;
            count += 1;
        }
        if self.lines.len() > count {
            self.lines.truncate(count);
            Rc::make_mut(&mut self.colors).retain(|(range, _)| range.end <= offset);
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
}
