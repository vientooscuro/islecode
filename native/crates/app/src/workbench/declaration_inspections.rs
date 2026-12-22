//! Local syntax diagnostics for declarations, including buffers a parser cannot yet parse.
use std::sync::LazyLock;

use regex::Regex;
use serde_json::{Value, json};

static HEAD: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^\s*((?:[\p{XID_Start}_][\p{XID_Continue}]*[ \t]+)+)[\p{XID_Start}_][\p{XID_Continue}]*\s*([({:<\[]|$)").unwrap());
static PARAMETERS: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^\((\s*[\p{XID_Start}_]\w*(?:\s*,\s*[\p{XID_Start}_]\w*)+\s*)\)").unwrap());
static QUOTE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r###"//|/\*|#|"""|'''|`|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'"###).unwrap());

pub(super) fn inspect(source: &str, language: &str) -> Vec<Value> {
    let mut warnings = Vec::new();
    let mut closing: Option<&str> = None;
    for (index, line) in source.lines().enumerate() {
        let mut rest = line;
        if closing.is_none()
            && let Some(head) = HEAD.captures(line)
        {
            let prefix = head.get(1).unwrap();
            let delimiter = head.get(2).unwrap();
            let mut last = "";
            let mut offset = prefix.start();
            let mut function = false;
            for word in prefix.as_str().split_ascii_whitespace() {
                offset += line[offset..].find(word).unwrap();
                match word {
                    "def" | "fn" | "func" | "fun" | "function" | "sub" => function = true,
                    "class" | "struct" | "interface" | "enum" | "trait" | "protocol" | "public" | "private" | "protected" | "internal" | "pub" | "static"
                    | "abstract" | "final" | "export" | "async" | "override" | "virtual" | "inline" | "open" | "sealed" => {}
                    _ => break,
                }
                if last == word {
                    warnings.push(warning(
                        index,
                        line,
                        offset,
                        word,
                        offset,
                        line.len() - line[offset + word.len()..].trim_start().len(),
                        "keyword",
                    ));
                    break;
                }
                offset += word.len();
                last = word;
            }
            // Restrict removal to simple name lists. A comma can also separate types, patterns or defaults.
            if function
                && matches!(language, "python" | "typescript" | "typescriptreact" | "ruby" | "gdscript" | "php")
                && let Some(params) = PARAMETERS.captures(&line[delimiter.start()..])
            {
                let mut previous = "";
                let mut start = delimiter.start() + 1;
                for part in params[1].split(',') {
                    let word = part.trim();
                    let pos = start + part.len() - part.trim_start().len();
                    if word == previous && word != "_" {
                        warnings.push(warning(index, line, pos, word, start - 1, pos + word.len(), "parameter"));
                        break;
                    }
                    previous = word;
                    start += part.len() + 1;
                }
            }
            if warnings.len() >= 500 {
                break;
            }
        }

        // A declaration must start a line outside a multiline literal or comment.
        loop {
            if let Some(end) = closing {
                let Some((_, tail)) = rest.split_once(end) else { break };
                rest = tail;
                closing = None;
            }
            let Some(token) = QUOTE.find(rest) else { break };
            rest = &rest[token.end()..];
            match token.as_str() {
                "//" | "#" => break,
                "/*" => closing = Some("*/"),
                "\"\"\"" => closing = Some("\"\"\""),
                "'''" => closing = Some("'''"),
                "`" => closing = Some("`"),
                _ => {}
            }
        }
    }
    warnings
}

fn warning(index: usize, line: &str, pos: usize, word: &str, from: usize, to: usize, kind: &str) -> Value {
    let row = index + 1;
    let column = |offset| line[..offset].encode_utf16().count() + 1;
    let range = |start, end| {
        json!({
            "startLineNumber": row, "startColumn": column(start),
            "endLineNumber": row, "endColumn": column(end)
        })
    };
    let mut marker = range(pos, pos + word.len());
    marker["severity"] = json!(4);
    marker["source"] = json!(crate::product::name_short());
    marker["code"] = json!(format!("duplicate-{kind}"));
    marker["message"] = json!(format!("Duplicate {kind} '{word}'"));
    marker["fixes"] = json!([{
        "title": format!("Remove duplicate {kind} '{word}'"),
        "edits": [{"range": range(from, to), "text": ""}]
    }]);
    marker
}

/// languages.ts SymbolKind. Only compare complete sibling definitions from the same provider.
/// A name or signature alone cannot distinguish overloads, partial types or conditional builds.
pub(super) fn duplicates(source: &str, outline: &crate::outline_model::OutlineModel) -> Vec<Value> {
    let lines = source.lines().collect::<Vec<_>>();
    let mut pending = outline.groups.iter().map(|group| group.children.as_slice()).collect::<Vec<_>>();
    let mut seen = std::collections::HashSet::new();
    let mut markers = Vec::new();
    while let Some(siblings) = pending.pop() {
        pending.extend(siblings.iter().filter(|child| !child.children.is_empty()).map(|child| child.children.as_slice()));
        for pair in siblings.windows(2) {
            let (first, second) = (&pair[0].symbol, &pair[1].symbol);
            let kind = match second.kind {
                4 => "class",
                5 => "method",
                11 => "function",
                22 => "struct",
                _ => continue,
            };
            let (a, b) = (first.range, second.range);
            let name = second.selection_range;
            if first.kind != second.kind || first.name != second.name || first.container_name != second.container_name
                || a.start.0 == 0 || a.start > a.end || a.end.0 >= b.start.0 || b.start > b.end || b.end.0 > lines.len()
                || name.start >= name.end || name.start < b.start || name.end > b.end || name.start.0 != name.end.0
            {
                continue;
            }
            let left = &lines[a.start.0 - 1..a.end.0];
            let right = &lines[b.start.0 - 1..b.end.0];
            if left != right || lines[a.end.0..b.start.0 - 1].iter().any(|line| !line.trim().is_empty()) {
                continue;
            }
            let last = lines[b.end.0 - 1];
            let end = last.encode_utf16().count() + 1;
            // An outline can point at just the identifier, or a declaration sharing a line with other code.
            if b.start.1 != right[0].len() - right[0].trim_start_matches([' ', '\t']).len() + 1
                || b.end.1 != end || a.end.1 != end || a.start.1 != b.start.1
                || (right.len() == 1 && !(last.contains('{') && last.ends_with('}')))
                || !seen.insert((b.start, b.end))
            {
                continue;
            }
            let title = format!("Remove duplicate {kind} '{}'", second.name);
            let edit = json!({"startLineNumber": a.end.0, "startColumn": end, "endLineNumber": b.end.0, "endColumn": end});
            markers.push(json!({
                "startLineNumber": name.start.0, "startColumn": name.start.1, "endLineNumber": name.end.0, "endColumn": name.end.1,
                "source": crate::product::name_short(), "code": "duplicate-definition", "severity": 4,
                "message": format!("Identical {kind} '{}' already defined on line {}", second.name, a.start.0),
                "fixes": [{"title": title, "edits": [{"range": edit, "text": ""}]}]
            }));
            if markers.len() == 500 {
                return markers;
            }
        }
    }
    markers
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn declaration_inspections_remove_only_repeated_tokens() {
        let warnings = inspect(&["public public class C {", "fn fn run() {}", "def 𐐀(x, x):"].join("\n"), "python");
        assert_eq!(warnings.len(), 3);
        assert_eq!(warnings[0]["startColumn"], 8);
        assert_eq!(warnings[0]["fixes"][0]["edits"][0]["range"]["endColumn"], 15);
        assert_eq!(warnings[1]["code"], "duplicate-keyword");
        assert_eq!(warnings[2]["startColumn"], 11);
        assert_eq!(warnings[2]["fixes"][0]["edits"][0]["range"]["startColumn"], 9);
    }

    #[test]
    fn declaration_inspections_skip_examples_and_overloads() {
        let lines = [
            "/*",
            "class class Comment {}",
            "*/",
            "s = \"\"\"",
            "def def example(x, x):",
            "\"\"\"",
            "public void f(int a);",
            "public void f(long a);",
            "call(x, x)",
            "fn f(_, _) {}",
        ];
        assert!(inspect("func f(int, int) {}", "go").is_empty());
        assert_eq!(inspect("fn fn run() {}", "custom").len(), 1);
        assert!(inspect(&lines.join("\n"), "custom").is_empty());
    }
}
