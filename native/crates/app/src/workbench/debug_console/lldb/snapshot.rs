//! LLDB CLI commands (including `p` and `po`) return display text without a DAP reference.
//! Only project a complete, bounded description. The original response stays intact for
//! Find, Copy and Show Raw. Reading a child must never evaluate the expression again.

use std::ops::Range;

pub(super) const MAX_BYTES: usize = 64 * 1024;
const MAX_NODES: usize = 1024;
const MAX_DEPTH: usize = 32;

#[derive(Debug)]
pub(super) struct Snapshot {
    pub name: String,
    pub summary: String,
    pub raw: Range<usize>,
    pub fields: Vec<Snapshot>,
}

pub(super) fn parse(text: &str) -> Option<Snapshot> {
    if text.len() > MAX_BYTES {
        return None;
    }
    let bounds = trim(text, 0..text.len());
    let mut budget = MAX_NODES;
    let value = &text[bounds.clone()];
    if value.starts_with("▿ ") {
        let mut lines = Vec::new();
        let mut start = bounds.start;
        for line in value.split_inclusive('\n') {
            let body = line.trim_start();
            let indent = line.len() - body.len();
            let end = start + line.trim_end().len();
            let marker = body.chars().next()?;
            if !matches!(marker, '▿' | '▹' | '-' | '•') || !body[marker.len_utf8()..].starts_with(' ') || lines.len() == MAX_NODES {
                return None;
            }
            lines.push((indent, marker == '▿', start + indent + marker.len_utf8() + 1..end));
            start += line.len();
        }
        let mut lines = lines.into_iter().peekable();
        let result = mirror(text, &mut lines, 0, false)?;
        return (lines.next().is_none() && !result.fields.is_empty()).then_some(result);
    }
    if !value.ends_with([')', ']', '}']) && !value.contains('\n') {
        return None;
    }
    let result = object(text, bounds, &mut budget, 0)?;
    (!result.fields.is_empty()).then_some(result)
}

fn trim(text: &str, range: Range<usize>) -> Range<usize> {
    let value = text[range.clone()].trim_start();
    let start = range.end - value.len();
    start..start + value.trim_end().len()
}

type MirrorLines = std::iter::Peekable<std::vec::IntoIter<(usize, bool, Range<usize>)>>;

fn mirror(text: &str, lines: &mut MirrorLines, depth: usize, indexed: bool) -> Option<Snapshot> {
    let (indent, branch, range) = lines.next()?;
    if depth > MAX_DEPTH || range.is_empty() {
        return None;
    }
    let (name, summary) = match text[range.clone()].split_once(" : ") {
        Some((key, value)) if depth > 0 => (key, value),
        _ => ("", &text[range.clone()]),
    };
    let mut raw = range.end - summary.len()..range.end;
    let name = if indexed && name.parse::<usize>().is_ok() { format!("[{name}]") } else { name.to_owned() };
    let mut fields = Vec::new();
    let mut child_indent = None;
    let array = summary.ends_with(" elements") || summary == "1 element";
    while let Some(&(next, _, _)) = lines.peek() {
        if next <= indent {
            break;
        }
        if !branch || *child_indent.get_or_insert(next) != next {
            return None;
        }
        let child = mirror(text, lines, depth + 1, array)?;
        raw.end = child.raw.end;
        fields.push(child);
    }
    Some(Snapshot { name, summary: summary.to_owned(), raw, fields })
}

/// Delimiters at depth zero. A trailing pair is a candidate container, e.g. the second
/// pair in `(Stop) (port = "Tórshavn", id = 1)`, not a type annotation or array index.
#[derive(Default)]
struct Parts {
    key: Option<usize>,
    group: Option<usize>,
    entries: Vec<Range<usize>>,
}

fn split(text: &str, range: Range<usize>) -> Option<Parts> {
    let bytes = text.as_bytes();
    let mut parts = Parts::default();
    let mut stack = Vec::new();
    let mut quote = None;
    let mut escaped = false;
    let mut start = range.start;
    for i in range.clone() {
        let ch = bytes[i];
        if let Some(delimiter) = quote {
            if escaped {
                escaped = false;
            } else if ch == b'\\' {
                escaped = true;
            } else if ch == delimiter {
                quote = None;
            }
            continue;
        }
        match ch {
            b'"' | b'\'' => quote = Some(ch),
            b'(' | b'[' | b'{' => {
                if stack.len() == MAX_DEPTH {
                    return None;
                }
                stack.push((i, ch));
            }
            b')' | b']' | b'}' => {
                let (opening, pair) = stack.pop()?;
                if !matches!((pair, ch), (b'(', b')') | (b'[', b']') | (b'{', b'}')) {
                    return None;
                }
                if i + 1 == range.end && stack.is_empty() {
                    parts.group = Some(opening);
                }
            }
            b',' | b';' | b'\n' if stack.is_empty() => {
                let entry = trim(text, start..i);
                if !entry.is_empty() {
                    if parts.entries.len() == MAX_NODES {
                        return None;
                    }
                    parts.entries.push(entry);
                }
                start = i + 1;
            }
            b'=' | b':' if stack.is_empty() && parts.key.is_none() && i > range.start
                && bytes[i - 1] != ch && bytes.get(i + 1) != Some(&ch) && bytes.get(i + 1) != Some(&b'>') => parts.key = Some(i),
            _ => {}
        }
    }
    if quote.is_some() || !stack.is_empty() {
        return None;
    }
    let last = trim(text, start..range.end);
    if !last.is_empty() {
        parts.entries.push(last);
    }
    Some(parts)
}

fn object(text: &str, range: Range<usize>, budget: &mut usize, depth: usize) -> Option<Snapshot> {
    *budget = budget.checked_sub(1)?;
    if depth > MAX_DEPTH || range.is_empty() {
        return None;
    }
    let parts = split(text, range.clone())?;
    if depth == 0 && parts.entries.len() > 1 {
        let fields = parts.entries.into_iter().map(|entry| {
            let value = object(text, entry, budget, depth + 1)?;
            (value.name.starts_with('(') && value.name.contains(") ")).then_some(value)
        }).collect::<Option<Vec<_>>>()?;
        return Some(Snapshot { name: String::new(), summary: format!("{} variables", fields.len()), raw: range, fields });
    }
    let (name, raw) = match parts.key {
        Some(key) => (text[range.start..key].trim(), trim(text, key + 1..range.end)),
        None => ("", range),
    };
    if raw.is_empty() {
        return None;
    }
    let mut node = Snapshot { name: name.to_owned(), summary: String::new(), raw: raw.clone(), fields: Vec::new() };
    if let Some(open) = parts.group.filter(|&open| open >= raw.start) {
        let prefix = text[raw.start..open].trim();
        let kind = text.as_bytes()[open];
        let children = split(text, open + 1..raw.end - 1)?.entries;
        let sequence = kind == b'[' || !prefix.is_empty() && prefix.ends_with(" values") || children.len() > 1;
        if !children.is_empty() {
            for (index, entry) in children.into_iter().enumerate() {
                let mut child = object(text, entry, budget, depth + 1)?;
                if child.name.is_empty() {
                    if !sequence && kind == b'(' {
                        break;
                    }
                    child.name = format!("[{index}]");
                }
                node.fields.push(child);
            }
        }
        if !node.fields.is_empty() {
            node.summary = if prefix.is_empty() {
                let unit = if node.fields.len() == 1 { "item" } else { "items" };
                format!("{} {unit}", node.fields.len())
            } else {
                prefix.to_owned()
            };
            return Some(node);
        }
    }
    node.summary = text[raw].to_owned();
    Some(node)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn swift_tuples_preserve_values_and_quotes_for_copy() {
        let text = r#"(Itinerary.Stop)  (name = "Tórshavn, \"north\" (=🛟)", location = (latitude = 62.01, longitude = -6.77), open = true)
"#;
        let value = parse(text).unwrap();
        assert_eq!(value.summary, "(Itinerary.Stop)");
        assert_eq!(value.fields[0].name, "name");
        assert_eq!(value.fields[0].summary, r#""Tórshavn, \"north\" (=🛟)""#);
        let location = &value.fields[1];
        assert_eq!(&text[location.raw.clone()], "(latitude = 62.01, longitude = -6.77)");
        assert_eq!(location.fields[1].summary, "-6.77");
        assert_eq!(value.fields[2].summary, "true");
    }

    #[test]
    fn typed_arrays_and_frame_variables_keep_their_structure() {
        let text = "([Stop]) 2 values {\n  [0] = (id = 1, name = \"Vágar\")\n  [1] = (id = 2, name = \"Eysturoy\")\n}\n";
        let values = parse(text).unwrap();
        assert_eq!(values.fields[1].name, "[1]");
        assert_eq!(values.fields[1].fields[0].summary, "2");
        let variables = parse("(Int) distance = 288\n(Bool) isOpen = true\n").unwrap();
        assert_eq!(variables.fields[0].name, "(Int) distance");
        assert_eq!(variables.fields[1].summary, "true");
        let value = parse("(Stop) island = (name = \"Hej\", version = 2)").unwrap();
        assert_eq!(value.name, "(Stop) island");
        assert_eq!(value.fields.len(), 2);
    }

    #[test]
    fn swift_mirror_keeps_hierarchy_multibyte_strings_and_exact_subtrees() {
        let text = "▿ 2 elements\n  ▿ 0 : Stop\n    - name : \"Tórshavn\"\n    ▿ crew : 1 element\n      - 0 : \"E: H\"\n  ▿ 1 : Stop\n    - name : \"Klaksvík\"\n\n";
        let mirror = parse(text).unwrap();
        assert_eq!(mirror.fields.len(), 2);
        assert_eq!(mirror.fields[1].name, "[1]");
        let first = &mirror.fields[0];
        assert_eq!(first.fields[1].fields[0].summary, "\"E: H\"");
        assert_eq!(&text[first.raw.clone()], "Stop\n    - name : \"Tórshavn\"\n    ▿ crew : 1 element\n      - 0 : \"E: H\"");
        assert_eq!(parse("▿ Person\n  - 例 : 💫\n").unwrap().fields[0].name, "例");
    }

    #[test]
    fn foundation_dictionaries_and_json_strings_with_separators_are_not_split_inside_quotes() {
        let dict = parse("{\n    route = {\n        city = \"A;{B}\";\n        active = YES;\n    };\n}").unwrap();
        assert_eq!(dict.fields[0].fields[0].summary, "\"A;{B}\"");
        let json = parse(r#"{"items":[true, {"id":"a:b{c}"}, null]}"#).unwrap();
        assert_eq!(json.fields[0].fields[1].fields[0].summary, "\"a:b{c}\"");
    }

    #[test]
    fn partial_oversized_or_unrelated_output_stays_plain_text() {
        for text in ["", "A message (ok)", "(Int) 5", "(String) \"(a = b)\"", "(a = 1, b = 2", "[a, b}", "{a = \"bad}", "x\nnothing", "▿ Item\n  - a : 1\nout", "(Bool) true\n", "frame #1: 0x104... at Sources/Foo.swift:20:10"] {
            assert!(parse(text).is_none(), "{text}");
        }
        assert!(parse(&format!("{{x = {}}}", "a".repeat(MAX_BYTES))).is_none());
        assert!(parse(&format!("{}1{}", "[".repeat(1000), "]".repeat(1000))).is_none());
        assert!(parse(&format!("[{}]", "1,".repeat(MAX_NODES + 1))).is_none());
    }
}
