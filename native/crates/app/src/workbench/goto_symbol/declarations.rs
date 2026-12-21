//! Conservative declaration markers for languages without a definition provider. The same expression
//! selects files in ripgrep and names in the buffer. Only the latter can rule out comments and literals.

use regex::Regex;

use super::fallback::{MAX_RESULTS, comment_length};
use crate::languages::Comments;

pub(super) struct Syntax {
    line: Option<String>,
    open: String,
    close: String,
}

impl Syntax {
    pub(super) fn new(comments: Comments<'_>) -> Self {
        let line = comments.line.filter(|token| !token.is_empty()).map(str::to_owned);
        let (open, close) = comments.block.filter(|(open, close)| !open.is_empty() && !close.is_empty()).unwrap_or(("/*", "*/"));
        Self { line, open: open.into(), close: close.into() }
    }
}

pub(super) struct Pattern {
    pub(super) query: String,
    tokens: Regex,
    syntax: Syntax,
}

pub(super) fn is_call(suffix: &str) -> bool {
    suffix.starts_with('(') || suffix.starts_with("::<") || suffix.starts_with("!(")
}

pub(super) fn accepts_kind(call: bool, kind: u64) -> bool {
    // languages.ts SymbolKind: a field or binding with the same name is not the method being called.
    !call || !matches!(kind, 6 | 7 | 12 | 13)
}

impl Pattern {
    pub(super) fn new(syntax: Syntax, name: &str, suffix: &str) -> Option<Self> {
        let bindings = if is_call(suffix) { "" } else { r"|let(?:[ \t]+mut)?|val|var|const|static" };
        let functions = r"fn|fun|func(?:[ \t]+\([\w *.\t]+\))?|function[ \t]*\*?|def|sub|proc|procedure|macro_rules!";
        let types = "class|struct|enum|union|trait|interface|record|protocol|actor|object|type|typealias|module";
        let query = format!(r"\b(?:{functions}|{types}{bindings})[ \t]+(?:r#)?(?P<id>{})\b", regex::escape(name));
        let block = regex::escape(&syntax.open);
        let line = syntax.line.as_deref().map(regex::escape).unwrap_or_else(|| "(?://|#)".into());
        let tokens = Regex::new(&format!(r###"(?P<block>{block})|{line}[^\n]*|(?P<quote>\bb?r#+"|"""|'''|`|")|'(?:\\.|[^'\\\n])*'|{query}"###)).ok()?;
        Some(Self { query, tokens, syntax })
    }

    pub(super) fn offsets(&self, text: &str, cursor: Option<usize>) -> Option<Vec<usize>> {
        let mut offsets = Vec::new();
        let mut pos = 0;
        while let Some(hit) = self.tokens.captures_at(text, pos) {
            let token = hit.get(0)?;
            pos = token.end();
            if let Some(id) = hit.name("id") {
                if cursor == Some(id.start()) {
                    return None;
                }
                if offsets.len() < MAX_RESULTS {
                    offsets.push(id.start());
                }
                continue;
            }
            let rest = &text[pos..];
            if hit.name("block").is_some() {
                pos += if self.syntax.open == "/*" && self.syntax.close == "*/" {
                    comment_length(rest, false)
                } else {
                    rest.find(&self.syntax.close).map_or(rest.len(), |i| i + self.syntax.close.len())
                };
            } else if let Some(quote) = hit.name("quote") {
                pos += string_length(rest, quote.as_str());
            }
            if cursor.is_some_and(|at| (token.start()..pos).contains(&at)) {
                return None;
            }
        }
        Some(offsets)
    }
}

fn string_length(rest: &str, quote: &str) -> usize {
    if let Some(hashes) = quote.strip_suffix('"').filter(|s| s.ends_with('#')) {
        let end = format!("\"{}", hashes.trim_start_matches(['b', 'r']));
        return rest.find(&end).map_or(rest.len(), |i| i + end.len());
    }
    let mut chars = rest.char_indices();
    while let Some((i, ch)) = chars.next() {
        if ch == '\\' {
            chars.next();
        } else if rest[i..].starts_with(quote) {
            return i + quote.len();
        }
    }
    rest.len()
}
