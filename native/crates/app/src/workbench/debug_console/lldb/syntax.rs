//! LLDB's REPL mixes debugger commands, expressions and pretty-printed values in one response.
//! Keep byte ranges into the original UTF-8. Only colors change, not the text used for copying.

use std::ops::Range;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum Kind {
    Command,
    Option,
    Keyword,
    Variable,
    Type,
    Function,
    String,
    Number,
    Address,
    Comment,
    Error,
    Warning,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Hash)]
pub(super) enum Source {
    Input,
    Result,
    Output,
}

pub(super) type Tokens = Vec<(Range<usize>, Kind)>;

// Keep the cost of a giant dump or a paste bounded independently of its display and clipboard limits.
pub(super) const MAX_BYTES: usize = 8192;
const MAX_TOKENS: usize = 384;

pub(super) fn command(word: &str) -> bool {
    matches!(word,
        "p" | "po" | "v" | "e" | "expr" | "expression" | "print" | "parray" | "poarray" | "dwim-print"
        | "bt" | "btall" | "up" | "down" | "f" | "fr" | "frame" | "thread" | "t" | "thread-list"
        | "run" | "r" | "c" | "continue" | "n" | "next" | "ni" | "s" | "step" | "si" | "finish"
        | "b" | "br" | "breakpoint" | "break" | "watchpoint" | "w" | "watch" | "process" | "target"
        | "register" | "reg" | "memory" | "x" | "image" | "type" | "settings" | "source" | "list" | "l"
        | "disassemble" | "dis" | "command" | "language" | "platform" | "help" | "apropos" | "version"
        | "script" | "repl" | "quit" | "q"
    )
}

fn subcommand(word: &str) -> bool {
    matches!(word, "variable" | "var" | "info" | "select" | "list" | "backtrace" | "step-in" | "step-out"
        | "step-over" | "read" | "write" | "find" | "set" | "show" | "enable" | "disable" | "delete"
        | "lookup" | "modules" | "status" | "launch" | "continue" | "attach" | "detach" | "stop" | "return")
}

fn identifier_end(text: &str) -> usize {
    text.find(|ch: char| ch != '_' && !ch.is_alphanumeric()).unwrap_or(text.len())
}

fn literal_end(text: &str) -> usize {
    let quote = text.as_bytes()[0];
    let mut escaped = false;
    for (index, &byte) in text.as_bytes().iter().enumerate().skip(1) {
        if !escaped && byte == quote {
            return index + 1;
        }
        escaped = !escaped && byte == b'\\';
    }
    text.len()
}

fn number_end(text: &str) -> (usize, Kind) {
    let bytes = text.as_bytes();
    let mut pos = 0;
    let radix = if text.starts_with("0x") || text.starts_with("0X") {
        pos = 2;
        16
    } else if text.starts_with("0b") || text.starts_with("0B") {
        pos = 2;
        2
    } else { 10 };
    while bytes.get(pos).is_some_and(|&b| b == b'_' || (b as char).is_digit(radix)) {
        pos += 1;
    }
    if radix == 10 {
        if bytes.get(pos) == Some(&b'.') && bytes.get(pos + 1).is_some_and(u8::is_ascii_digit) {
            pos += 1;
            while bytes.get(pos).is_some_and(|b| b.is_ascii_digit() || *b == b'_') {
                pos += 1;
            }
        }
        if matches!(bytes.get(pos), Some(b'e' | b'E')) {
            let digits = pos + 1 + usize::from(matches!(bytes.get(pos + 1), Some(b'+' | b'-')));
            if bytes.get(digits).is_some_and(u8::is_ascii_digit) {
                pos = digits;
                while bytes.get(pos).is_some_and(u8::is_ascii_digit) {
                    pos += 1;
                }
            }
        }
    }
    (pos, if radix == 16 { Kind::Address } else { Kind::Number })
}

pub(super) fn tokens(text: &str, source: Source) -> Tokens {
    let text = &text[..text.floor_char_boundary(MAX_BYTES)];
    let mut tokens = Vec::new();
    let mut start = 0;
    let mut comments = 0usize;
    let mut string = false;
    for line in text.split('\n') {
        let mut pos = line.len() - line.trim_start().len();
        let prompt = comments == 0 && !string && line[pos..].starts_with("(lldb)");
        if prompt {
            tokens.push((start + pos..start + pos + 6, Kind::Command));
            pos += 6;
        }
        let mut first = prompt || (source == Source::Input && start == 0);
        let mut flags = false;
        let mut sub = false;
        while pos < line.len() && tokens.len() < MAX_TOKENS {
            let tail = &line[pos..];
            let byte = tail.as_bytes()[0];
            if byte.is_ascii_whitespace() {
                pos += 1;
                continue;
            }
            let word_start = pos;
            let mut kind = None;
            if source == Source::Input && (comments > 0 || !string && tail.starts_with("/*")) {
                let block = line.as_bytes();
                while pos < line.len() {
                    if block[pos..].starts_with(b"/*") {
                        comments += 1;
                        pos += 2;
                    } else if block[pos..].starts_with(b"*/") {
                        comments -= 1;
                        pos += 2;
                        if comments == 0 { break; }
                    } else {
                        pos += 1;
                    }
                }
                tokens.push((start + word_start..start + pos, Kind::Comment));
                continue;
            }
            if source == Source::Input && (string || tail.starts_with("\"\"\"")) {
                if !string {
                    pos += 3;
                }
                let end = line[pos..].find("\"\"\"");
                string = end.is_none();
                pos = end.map_or(line.len(), |len| pos + len + 3);
                tokens.push((start + word_start..start + pos, Kind::String));
                continue;
            }
            if first && byte == b'`' {
                pos += 1;
                continue;
            }
            if tail.starts_with("//") && source != Source::Output {
                kind = Some(Kind::Comment);
                pos = line.len();
            } else if byte == b'"' || byte == b'\'' {
                kind = Some(Kind::String);
                pos += literal_end(tail);
            } else if byte == b'-' && flags && line[..pos].ends_with(char::is_whitespace)
                && tail.as_bytes().get(1).is_some_and(|b| *b == b'-' || b.is_ascii_alphabetic()) {
                pos += tail.find(|c: char| !c.is_ascii_alphanumeric() && c != '-' && c != '_').unwrap_or(tail.len());
                flags = &line[word_start..pos] != "--";
                kind = Some(Kind::Option);
            } else if byte.is_ascii_digit() {
                let (len, number) = number_end(tail);
                pos += len;
                kind = Some(number);
            } else if byte == b'$' && tail.len() > 1 {
                pos += 1 + identifier_end(&tail[1..]);
                kind = Some(Kind::Variable);
            } else {
                let mut len = identifier_end(tail);
                if (first || sub) && tail[len..].starts_with('-') {
                    let end = len + 1 + identifier_end(&tail[len + 1..]);
                    if (first && command(&tail[..end])) || (sub && subcommand(&tail[..end])) {
                        len = end;
                    }
                }
                let word = &tail[..len];
                pos += len;
                if len == 0 {
                    pos += tail.chars().next().unwrap().len_utf8();
                } else if first && command(word) && (len == tail.len() || tail.as_bytes()[len].is_ascii_whitespace()) {
                    flags = true;
                    sub = matches!(word, "frame" | "fr" | "thread" | "memory" | "register" | "reg" | "process" | "target" | "breakpoint" | "br" | "watchpoint" | "image" | "settings" | "source");
                    first = false;
                    tokens.push((start + word_start..start + pos, Kind::Command));
                    continue;
                } else if sub && subcommand(word) {
                    kind = Some(Kind::Command);
                } else if word == "error" && tail[len..].starts_with(':') {
                    kind = Some(Kind::Error);
                } else if word == "warning" && tail[len..].starts_with(':') {
                    kind = Some(Kind::Warning);
                } else if matches!(word, "true" | "false" | "nil" | "null" | "nullptr" | "YES" | "NO" | "NULL" | "as" | "is" | "let" | "var" | "try" | "await" | "return" | "const" | "struct" | "class" | "enum" | "some" | "any" | "if" | "else" | "for" | "in" | "while" | "switch" | "case" | "guard" | "func" | "throw" | "catch" | "do" | "defer" | "async") {
                    kind = Some(Kind::Keyword);
                } else if source != Source::Output || prompt {
                    kind = if word.chars().next().is_some_and(char::is_uppercase) || matches!(word, "int" | "long" | "short" | "float" | "double" | "unsigned" | "char" | "bool" | "void" | "id") {
                        Some(Kind::Type)
                    } else if tail[len..].starts_with('(') {
                        Some(Kind::Function)
                    } else if source == Source::Input || prompt || word == "self" || line[..word_start].ends_with('.') || tail[len..].trim_start().starts_with([':', '=']) {
                        Some(Kind::Variable)
                    } else { None };
                }
            }
            if let Some(kind) = kind {
                tokens.push((start + word_start..start + pos, kind));
            }
            first = false;
            sub = false;
        }
        if tokens.len() >= MAX_TOKENS {
            break;
        }
        start += line.len() + 1;
    }
    tokens
}

/// The adapter cannot see the user's unexecuted declarations. Offer simple Swift bindings
/// from complete lines without evaluating code, skipping comments, strings and closed scopes.
pub(in crate::workbench::debug_console) fn block_names(previous: &str) -> Vec<&str> {
    if previous.len() > MAX_BYTES {
        return Vec::new();
    }
    let mut names = Vec::new();
    let mut scopes = Vec::new();
    let mut at = 0;
    let mut tokens = tokens(previous, Source::Input);
    if tokens.len() == MAX_TOKENS {
        return names;
    }
    tokens.push((previous.len()..previous.len(), Kind::Comment));
    for (span, kind) in tokens {
        for byte in previous.as_bytes()[at..span.start].iter() {
            match byte {
                b'{' => scopes.push(names.len()),
                b'}' => names.truncate(scopes.pop().unwrap_or(0)),
                _ => {}
            }
        }
        at = span.end;
        if kind != Kind::Keyword || !matches!(&previous[span], "let" | "var") {
            continue;
        }
        let tail = previous[at..].split('\n').next().unwrap_or_default();
        let word = tail.trim_start();
        if tail.len() > word.len() && word.starts_with(|c: char| c.is_alphabetic() || c == '_') {
            let name = &word[..identifier_end(word)];
            if name != "_" {
                names.push(name);
            }
        }
    }
    names
}

#[cfg(test)]
mod tests {
    use super::*;

    fn colored(text: &str, source: Source) -> Vec<(&str, Kind)> {
        tokens(text, source).into_iter().map(|(range, kind)| (&text[range], kind)).collect()
    }

    #[test]
    fn lldb_options_end_before_swift_and_objc_expressions() {
        let input = r#"expr -l swift -- self.café(-1.2e-3, "a \"b\"") // 42"#;
        assert_eq!(colored(input, Source::Input), [
            ("expr", Kind::Command), ("-l", Kind::Option), ("swift", Kind::Variable), ("--", Kind::Option),
            ("self", Kind::Variable), ("café", Kind::Function), ("1.2e-3", Kind::Number),
            (r#""a \"b\"""#, Kind::String), ("// 42", Kind::Comment),
        ]);
        assert_eq!(colored("frame variable -R -- foo-bar", Source::Input), [
            ("frame", Kind::Command), ("variable", Kind::Command), ("-R", Kind::Option), ("--", Kind::Option),
            ("foo", Kind::Variable), ("bar", Kind::Variable),
        ]);
        assert_eq!(colored("po [self name:@\"🌊", Source::Input).last(), Some(&("\"🌊", Kind::String)));
        assert_eq!(colored("p.count - 2", Source::Input)[0], ("p", Kind::Variable));
    }

    #[test]
    fn values_use_utf8_ranges_and_output_is_not_interpreted_as_input() {
        assert_eq!(colored("(Swift.Int) $R0 = 42\nself.ok = true\nptr = 0x12Fa", Source::Result), [
            ("Swift", Kind::Type), ("Int", Kind::Type), ("$R0", Kind::Variable), ("42", Kind::Number),
            ("self", Kind::Variable), ("ok", Kind::Variable), ("true", Kind::Keyword),
            ("ptr", Kind::Variable), ("0x12Fa", Kind::Address),
        ]);
        assert_eq!(colored("po café\n(lldb) po self\nerror: nil", Source::Output), [
            ("(lldb)", Kind::Command), ("po", Kind::Command), ("self", Kind::Variable), ("error", Kind::Error), ("nil", Kind::Keyword),
        ]);
        let dump = format!("\"{}🌊\"", "x".repeat(MAX_BYTES - 2));
        assert_eq!(colored(&dump, Source::Result)[0].0.len(), MAX_BYTES - 1);
        assert!(colored(&"1 ".repeat(50_000), Source::Result).len() <= MAX_TOKENS);
    }
}
