//! Swift declarations, including local scopes, parameters and string interpolation.

use std::sync::LazyLock;

use regex::Regex;
use serde_json::Value;

use super::Location;
use super::fallback::{MAX_RESULTS, Receiver, Symbol, comment_length, locations, previous_word};

pub(super) const KEYWORDS: &str = "(?:class|struct|enum|actor|protocol|typealias|associatedtype|func|macro|let|var|case)";

/// A declaration inside a function or closure is visible only inside that block. Prefer the innermost enclosing
/// scope, keeping overloads for the usual multiple-definition picker. This does not infer receiver types.
pub(super) fn declarations(text: &str, uri: &Value, symbol: &Symbol, cursor: Option<usize>) -> Option<Vec<Location>> {
    static TOKEN: LazyLock<Regex> = LazyLock::new(|| Regex::new(&format!(r##"//|/\*|#*(?:"""|")|[{{}}]|\b(?:extension|init|subscript|{KEYWORDS})\b"##)).unwrap());
    static NAME: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[ \t]+`?([\p{L}_][\p{L}_\p{N}\p{M}]*)").unwrap());
    let mut blocks = Vec::new();
    let mut offsets = Vec::new();
    let mut nearest = None;
    let mut type_body = false;
    let mut signature = None;
    let mut conditional_binding = None;
    let mut local = false;
    let mut pos = 0;
    loop {
        // The user can ask for a definition before typing the closing braces.
        let (kind, start) = match TOKEN.find_at(text, pos) {
            Some(token) => {
                pos = token.end();
                (token.as_str(), token.start())
            }
            None if !blocks.is_empty() => {
                pos = text.len();
                ("}", pos)
            }
            None => break,
        };
        match kind {
            "{" => {
                blocks.push((start, offsets.len(), local, signature.take()));
                if let Some(binding) = conditional_binding.take() {
                    offsets.push(binding);
                }
                local |= !type_body;
                type_body = false;
            }
            "}" => {
                if let Some((start, first, parent, function)) = blocks.pop() {
                    if cursor.is_some_and(|at| start < at && at < pos) {
                        if nearest.is_none() && offsets.len() == first && symbol.receiver == Receiver::Implicit
                            && let Some(from) = function && let Some(offset) = parameter(&text[from..start], &symbol.name)
                        {
                            offsets.push(from + offset);
                        }
                        if symbol.receiver != Receiver::Other && nearest.is_none() && offsets.len() > first {
                            nearest = Some(first..offsets.len());
                        }
                    } else if local {
                        offsets.truncate(first);
                    }
                    local = parent;
                }
            }
            "//" | "/*" => {
                pos += comment_length(&text[pos..], kind == "//");
                if cursor.is_some_and(|at| (start..pos).contains(&at)) {
                    return None;
                }
            }
            marker if marker.ends_with('"') => {
                pos += string_length(&text[pos..], marker, cursor.and_then(|at| at.checked_sub(pos)))?;
            }
            keyword => {
                type_body = matches!(keyword, "class" | "struct" | "enum" | "actor" | "protocol" | "extension");
                signature = matches!(keyword, "func" | "init" | "subscript").then_some(pos);
                if matches!(keyword, "extension" | "init" | "subscript") || (local && keyword == "case") {
                    continue;
                }
                if let Some(id) = NAME.captures(&text[pos..]).and_then(|found| found.get(1))
                    && id.as_str() == symbol.name && offsets.len() < MAX_RESULTS
                {
                    let offset = pos + id.start();
                    if cursor == Some(offset) {
                        return None;
                    }
                    // In "if let value = value" the initializer still sees the enclosing declaration.
                    let prefix = text[..start].trim_end();
                    if matches!(keyword, "let" | "var") && (matches!(previous_word(prefix), "if" | "while") || conditional_binding.is_some() && prefix.ends_with(',')) {
                        if symbol.receiver == Receiver::Implicit && cursor.is_some_and(|at| at > offset) {
                            conditional_binding = Some(offset);
                        }
                    } else if !local || symbol.receiver == Receiver::Implicit && cursor.is_some_and(|at| at > offset || keyword == "func") {
                        offsets.push(offset);
                    }
                }
            }
        }
    }
    // Bindings deferred until a block opens can precede other hits in the source.
    let range = nearest.unwrap_or(0..offsets.len());
    let hits = &mut offsets[range];
    hits.sort_unstable();
    Some(locations(text, uri, &symbol.name, hits))
}

/// As in swift.tmLanguage.json's declarations-parameter-list, the last name before the colon is the internal name.
fn parameter(signature: &str, name: &str) -> Option<usize> {
    static PARAMETER: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^\s*(?:`?[\p{L}_][\p{L}_\p{N}\p{M}]*`?\s+)?`?([\p{L}_][\p{L}_\p{N}\p{M}]*)`?\s*:").unwrap());
    let mut depth = 0;
    for (i, delimiter) in signature.match_indices(['(', ')', '[', ']', ',']) {
        match delimiter {
            "(" | "[" => depth += 1,
            ")" | "]" if depth <= 1 => break,
            ")" | "]" => depth -= 1,
            _ => {}
        }
        if depth == 1 && matches!(delimiter, "(" | ",")
            && let Some(id) = PARAMETER.captures(&signature[i + 1..]).and_then(|found| found.get(1))
            && id.as_str() == name
        {
            return Some(i + 1 + id.start());
        }
    }
    None
}

/// A Swift expression inside \(...), or \#(...) in a raw string, can be the source of a jump.
fn string_length(rest: &str, marker: &str, cursor: Option<usize>) -> Option<usize> {
    let hashes = marker.trim_end_matches('"');
    let quotes = &marker[hashes.len()..];
    let mut depth = 0;
    let mut skip = 0;
    for (i, ch) in rest.char_indices() {
        if cursor == Some(i) && depth == 0 {
            return None;
        }
        if i < skip {
            continue;
        }
        match ch {
            '\n' if quotes.len() == 1 => return Some(i),
            '\\' if rest[i + 1..].starts_with(hashes) => {
                let escaped = i + 1 + hashes.len();
                if rest[escaped..].starts_with('(') {
                    depth += 1;
                }
                skip = escaped + 1;
            }
            '(' if depth > 0 => depth += 1,
            ')' if depth > 0 => depth -= 1,
            '"' if depth == 0 && rest[i..].starts_with(quotes) && rest[i + quotes.len()..].starts_with(hashes) => return Some(i + marker.len()),
            _ => {}
        }
    }
    Some(rest.len())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn find(text: &str, name: &str) -> (usize, usize) {
        let offset = text.find('|').unwrap();
        let text = text.replace('|', "");
        let symbol = Symbol::new(&text, name.into(), offset, None).unwrap();
        let locations = declarations(&text, &json!({ "scheme": "file", "path": "/Item.swift" }), &symbol, Some(offset)).unwrap();
        assert_eq!(locations.len(), 1);
        locations[0].range.start
    }

    fn definition(body: &str) -> (usize, usize) {
        find(&format!("struct Item {{\n    var value: Int\n{body}\n}}"), "value")
    }

    #[test]
    fn unfinished_scopes_resolve_the_last_binding_or_parameter() {
        let body = "func f(_ value: String??) {\n    if let value = value, let value = value {\n        print(|value)";
        assert_eq!(find(body, "value"), (2, 31));
        assert_eq!(find(&format!("{body} }} }}"), "value"), (2, 31));
        assert_eq!(find("let имя = 0\nfunc показать(_ имя: Int) {\n    print(|имя)", "имя"), (2, 17));
    }

    #[test]
    fn self_prefers_the_property_over_a_local() {
        assert_eq!(definition("    func use() {\n        let value = 1\n        print(|value)\n    }"), (4, 13));
        assert_eq!(definition("    func use() {\n        let value = 1\n        print(self.|value)\n    }"), (2, 9));
    }

    #[test]
    fn the_parameter_is_visible_by_its_internal_name_only_inside_its_body() {
        assert_eq!(definition("    init(initial value: Int) { self.value = |value }"), (3, 18));
        assert_eq!(definition("    func use(_ value: Int) {}\n    func read() -> Int { |value }"), (2, 9));
    }

    #[test]
    fn a_conditional_binding_shadows_a_parameter_only_inside_the_branch() {
        assert_eq!(definition("    func use(value: Int?) {\n        if let value = |value { print(value) }\n    }"), (3, 14));
        assert_eq!(definition("    func use(value: Int?) {\n        if let value = value { print(|value) }\n    }"), (4, 16));
        assert_eq!(definition("    func use(value: Int?) {\n        if let value = value {}\n        print(|value)\n    }"), (3, 14));
    }
}
