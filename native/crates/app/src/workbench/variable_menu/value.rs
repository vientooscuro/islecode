//! LLDB frame variable uses debug information and synthetic children, without compiling a Swift
//! expression. A per-call -z never installs a type-wide formatter in the user's debugger.

use std::borrow::Cow;

use super::Variable;

pub(super) const FORMATS: &[(&str, &str, Format)] = &[
    ("islecode.debug.format.auto", "Automatic", Format::Automatic),
    ("islecode.debug.format.decimal", "Decimal", Format::Number("d")),
    ("islecode.debug.format.unsigned", "Unsigned Decimal", Format::Number("u")),
    ("islecode.debug.format.hex", "Hexadecimal", Format::Number("x")),
    ("islecode.debug.format.octal", "Octal", Format::Number("o")),
    ("islecode.debug.format.binary", "Binary", Format::Number("b")),
    ("islecode.debug.format.float", "Floating Point", Format::Number("f")),
    ("islecode.debug.format.boolean", "Boolean", Format::Number("B")),
    ("islecode.debug.format.character", "Character", Format::Number("c")),
    ("islecode.debug.format.bytes", "Bytes", Format::Number("y")),
    ("islecode.debug.format.address", "Address", Format::Number("A")),
    ("islecode.debug.format.raw", "Raw Value", Format::Raw),
];

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) enum Format {
    Automatic,
    Number(&'static str),
    Raw,
    Summary(String),
}

// A scalar can precede the summary and a truncated aggregate can follow it in LLDB's output.
const START: &str = "[[isle-summary:";
const END: &str = ":isle-summary]]";

impl Format {
    pub(super) fn options(&self) -> Option<String> {
        match self {
            Self::Automatic => None,
            Self::Number(code) => Some(format!("-Y -D 0 -f {code}")),
            Self::Raw => Some("-R -D 1".into()),
            Self::Summary(text) => {
                validate_summary(text).ok()?;
                Some(format!("-D 0 -z '{START}{text}{END}'"))
            }
        }
    }

    pub(super) fn value(&self, output: &str) -> Option<String> {
        let output = output.trim_end();
        let value = match self {
            Self::Automatic => return None,
            Self::Summary(_) => {
                let (_, text) = output.split_once(START)?;
                let (summary, _) = text.rsplit_once(END)?;
                if summary.contains("<invalid use of aggregate type>") {
                    return None;
                }
                summary
            }
            Self::Number(_) => output.strip_suffix(" {...}").unwrap_or(output),
            Self::Raw => output,
        };
        if value.is_empty() || value == "{...}" || value.starts_with("error:") {
            return None;
        }
        let end = value.floor_char_boundary(crate::debug::ansi::MAX_LINE_RENDER_LENGTH);
        Some(if end < value.len() { format!("{}…", &value[..end]) } else { value.to_owned() })
    }
}

/// A slash in a synthetic child name must not turn into a different child path or collide with it.
pub(in crate::workbench) fn component(name: &str) -> Cow<'_, str> {
    if name.contains(['/', '%']) {
        Cow::Owned(name.replace('%', "%25").replace('/', "%2F"))
    } else {
        Cow::Borrowed(name)
    }
}

fn identifier(field: &str) -> bool {
    let mut chars = field.chars();
    chars.next().is_some_and(|ch| ch == '_' || ch.is_alphabetic())
        && chars.all(|ch| ch == '_' || ch.is_alphanumeric())
}

fn index(text: &str) -> bool {
    text.strip_suffix(']').is_some_and(|number| {
        number.bytes().all(|ch| ch.is_ascii_digit()) && number.parse::<u32>().is_ok()
    })
}

/// Neither an adapter-supplied evaluateName nor a watch is necessarily a variable path.
pub(super) fn plain_path(path: &str) -> bool {
    path.len() <= 1024 && path.split('.').all(|part| part.split("->").all(|field| {
        let mut parts = field.split('[');
        identifier(parts.next().unwrap_or_default()) && parts.all(index)
    }))
}

/// LLDB omits evaluateName for synthetic children, in particular Swift Dictionary's [n], key and value.
/// Name-only fallback is valid for roots, never for a nested field with a same-named local.
pub(super) fn path(key: &str, variable: &Variable, watch: Option<&str>) -> Option<String> {
    if variable.error || variable.is_lazy() {
        return None;
    }
    if let Some(name) = variable.evaluate_name.as_deref().filter(|s| !s.is_empty()) {
        return plain_path(name).then(|| name.to_owned());
    }
    let mut parts = key.split('/');
    let source = parts.next()?;
    let _scope_or_id = parts.next()?;
    let mut path = match source {
        "scope" => {
            let name = parts.next()?;
            if !identifier(name) {
                return None;
            }
            name.to_owned()
        }
        "watch" => watch.filter(|s| plain_path(s))?.to_owned(),
        _ => return None,
    };
    for part in parts {
        if identifier(part) {
            path.push('.');
        } else if !part.strip_prefix('[').is_some_and(index) {
            return None;
        }
        path.push_str(part);
        if path.len() > 1024 {
            return None;
        }
    }
    plain_path(&path).then_some(path)
}

/// Restrict substitutions to LLDB's variable grammar. In particular, exclude command substitution,
/// script interpreters, dynamic formatting directives and unbounded ranges.
pub(super) fn validate_summary(text: &str) -> Result<(), &'static str> {
    if text.len() > 512 {
        return Err("Use at most 512 bytes for the summary.");
    }
    if text.contains(['\'', '\x60', '\\']) || text.chars().any(char::is_control) {
        return Err("Use one line without backticks, single quotes or backslashes.");
    }
    let mut tail = text;
    let mut count = 0;
    while let Some(at) = tail.find(['$', '{', '}']) {
        let Some((field, rest)) = tail[at..].strip_prefix("${").and_then(|s| s.split_once('}')) else {
            return Err("Use a variable placeholder, for example ${var.name}.");
        };
        count += 1;
        if count > 16 {
            return Err("Use at most 16 placeholders.");
        }
        let field = field.strip_prefix('*').unwrap_or(field);
        let path = if let Some((path, format)) = field.split_once('%') {
            if !matches!(format, "d" | "u" | "x" | "X" | "o" | "b" | "B" | "f" | "c" | "y" | "Y" | "V" | "S" | "T" | "#" | "p") {
                return Err("Unknown LLDB format. Try %x, %d, %S or %#.");
            }
            path
        } else {
            field
        };
        let root = path.split(['.', '[', '-']).next();
        if !matches!(root, Some("var" | "svar")) || !plain_path(path) {
            return Err("Use var or svar with field names and numeric indices.");
        }
        tail = rest;
    }
    Ok(())
}
