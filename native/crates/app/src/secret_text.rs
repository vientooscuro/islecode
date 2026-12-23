//! Secrets out of text that is about to leave the editor for an agent, as `port/extensions/log-reader/lib/mask.js`
//! does. It is a net under the user's own look at what is sent, not a proof that nothing secret is in it.
use regex::{Captures, Regex};
use std::{borrow::Cow, ops::Range, sync::LazyLock};

/// A form of a secret, and what is left of it: `***` with the parts of the match that say what it was.
struct Rule {
    pattern: Regex,
    to: &'static str,
    /// Where the form alone proves too little.
    only: Option<fn(&Captures) -> bool>,
}

/// In this order, for `mask` and `masked` alike, after the pieces of keys.
static RULES: LazyLock<Vec<Rule>> = LazyLock::new(|| {
    let values = [
        // A header in any case, with or without a scheme, also inside of an escaped JSON text.
        (r#"(?i)(authorization\\*["']?\s{0,4}[:=]\s{0,4}[\[(]?\\*["']?(?:(?:bearer|basic|token|digest|negotiate)\s+)?)[^\s,;&"'}]{8,}"#, "$1***"),
        (r"(?i)\b(bearer)\s+[A-Za-z0-9._~+/=-]{8,}", "$1 ***"),
        (r"\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*", "***"),
        (r"\b(?:sk|pk|rk)[-_][A-Za-z0-9_-]{16,}", "***"),
        (r"\bgh[pousr]_[A-Za-z0-9]{20,}", "***"),
        (r"\bgithub_pat_[A-Za-z0-9_]{20,}", "***"),
        (r"\bxox[abprs]-[A-Za-z0-9-]{10,}", "***"),
        (r"\b(?:AKIA|ASIA)[0-9A-Z]{16}\b", "***"),
        (r"\bAIza[A-Za-z0-9_-]{30,}", "***"),
        (r"(://[^\s/:@]*):[^\s/@]+@", "$1:***@"),
        // A quoted value of an assignment. Code that only names a password, such as `password = input.value`, stays.
        (r#"(?i)((?:password|passwd|pwd|secret|token|api[-_]?key|authorization|cookie|private[-_]?key|credential|signature)[a-z0-9_-]{0,20}["']?\s{0,4}(?::|=)\s{0,4})("[^"\n]{4,}"|'[^'\n]{4,}')"#, "$1***"),
        // An unquoted one of an environment file or a log line, also in a diff.
        (r"(?mi)^([+\- ]?[ \t]*(?:export[ \t]+)?[a-z0-9_]*(?:password|passwd|pwd|secret|token|api_?key|private_?key|credential)[a-z0-9_]*=)[^\s$][^\s]*([ \t\r]*)$", "$1***$2"),
    ];
    let rule = |(pattern, to): (&str, &'static str)| Rule { pattern: Regex::new(pattern).expect("a fixed pattern"), to, only: None };
    let mut rules: Vec<_> = values.into_iter().map(rule).collect();
    // A scheme without its header. "Basic information" is prose, so the value has to look like a credential. Last, so
    // that it never takes the name of a value for the value.
    rules.push(Rule { only: Some(|found| credential(&found[2])), ..rule((r"\b((?i:basic|token|digest|negotiate)\s+)([A-Za-z0-9._~+/=-]{8,})", "$1***")) });
    rules
});

static KEY_BLOCK: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?s)-----BEGIN [A-Z ]{0,40}PRIVATE KEY-----.*?(?:-----END [A-Z ]{0,40}PRIVATE KEY-----|\z)").expect("a fixed pattern")
});

/// The last line of a key. The leading mark is one of a diff.
static KEY_END: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[+\- ]?[ \t]*-----END [A-Z ]{0,40}PRIVATE KEY-----").expect("a fixed pattern"));

fn credential(value: &str) -> bool {
    value.bytes().skip(1).any(|byte| byte.is_ascii_uppercase() || byte.is_ascii_digit() || matches!(byte, b'=' | b'+' | b'/'))
}

/// Whether a line is nothing but base64: a full line of a key, or one that can be its last. That one is short, so
/// padding or a fair length tells it from a word of the text.
fn key_line(line: &str) -> (bool, bool) {
    // A plus can also be the first character of the line itself, which the length then counts without.
    let line = line.strip_prefix(['+', '-', ' ']).unwrap_or(line).trim_matches([' ', '\t', '\r']);
    let bytes = line.trim_end_matches('=');
    let padding = line.len() - bytes.len();
    let plain = !bytes.is_empty() && bytes.bytes().all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'+' | b'/'));
    let full = plain && padding == 0 && (60..=76).contains(&bytes.len());
    (full, full || plain && padding <= 2 && (if padding == 0 { 20 } else { 2 }..=76).contains(&bytes.len()))
}

/// The pieces of keys whose first line, or both ends, were cut off with the rest of the file: two full lines and more,
/// or all before the last line. One look at each line, as a long text of such lines comes from anywhere.
fn key_pieces(text: &str) -> Vec<Range<usize>> {
    let mut pieces: Vec<Range<usize>> = Vec::new();
    // The lines of base64 up to here: where they begin, how many pieces there were before, and the full ones at the end.
    let (mut run, mut full): (Option<(usize, usize)>, Option<(usize, usize)>) = (None, None);
    let mut at = 0;
    for line in text.split_inclusive('\n') {
        let (start, end) = (at, at + line.trim_end_matches('\n').len());
        at += line.len();
        if let Some(found) = KEY_END.find(line) {
            let (from, before) = run.unwrap_or((start, pieces.len()));
            pieces.truncate(before);
            pieces.push(from..start + found.end());
            (run, full) = (None, None);
            continue;
        }
        let (whole, last) = key_line(&text[start..end]);
        if !last {
            (run, full) = (None, None);
            continue;
        }
        run.get_or_insert((start, pieces.len()));
        match (whole, full) {
            (true, Some((from, 1))) => {
                pieces.push(from..end);
                full = Some((from, 2));
            }
            (_, Some((_, 2..))) => {
                pieces.last_mut().expect("two full lines are a piece").end = end;
                if !whole {
                    full = None;
                }
            }
            (true, _) => full = Some((start, 1)),
            (false, _) => full = None,
        }
    }
    pieces
}

/// The text without the secrets that have a known form.
pub(crate) fn mask(text: &str) -> Cow<'_, str> {
    let mut masked = KEY_BLOCK.replace_all(text, "***");
    let pieces = key_pieces(&masked);
    if !pieces.is_empty() {
        let (mut next, mut at) = (String::with_capacity(masked.len()), 0);
        for piece in pieces {
            next.push_str(&masked[at..piece.start]);
            next.push_str("***");
            at = piece.end;
        }
        next.push_str(&masked[at..]);
        masked = Cow::Owned(next);
    }
    for Rule { pattern, to, only } in RULES.iter() {
        let next = match only {
            None => pattern.replace_all(&masked, *to),
            Some(only) if pattern.captures_iter(&masked).any(|found| only(&found)) => pattern.replace_all(&masked, |found: &Captures| {
                let mut kept = String::new();
                if only(found) {
                    found.expand(to, &mut kept);
                } else {
                    kept.push_str(&found[0]);
                }
                kept
            }),
            Some(_) => continue,
        };
        if let Cow::Owned(next) = next {
            masked = Cow::Owned(next);
        }
    }
    masked
}

/// A byte of a mask, which stands for nothing in the original.
const STAR: u32 = u32::MAX;

/// `mask` with the way back, for an edit that was made from the masked text.
pub(crate) struct Masked {
    pub text: String,
    /// For each byte of `text` its place in the original, or `STAR`.
    from: Vec<u32>,
    /// The length of the original.
    len: usize,
}

pub(crate) fn masked(text: &str) -> Masked {
    let len = u32::try_from(text.len()).expect("no source is that long");
    let mut masked = Masked { text: text.to_owned(), from: (0..len).collect(), len: text.len() };
    let blocks = KEY_BLOCK.find_iter(&masked.text).map(|found| (found.range(), "***".to_owned())).collect();
    masked.cover(blocks);
    let pieces = key_pieces(&masked.text).into_iter().map(|piece| (piece, "***".to_owned())).collect();
    masked.cover(pieces);
    for rule in RULES.iter() {
        let found = masked.found(rule);
        masked.cover(found);
    }
    masked
}

impl Masked {
    /// What the rule hides, and what stands there then.
    fn found(&self, Rule { pattern, to, only }: &Rule) -> Vec<(Range<usize>, String)> {
        let (before, after) = to.split_once("***").expect("every mask has stars");
        let hidden = |found: Captures| {
            let whole = found.get(0).expect("the whole match").range();
            let (mut head, mut tail) = (String::new(), String::new());
            found.expand(before, &mut head);
            found.expand(after, &mut tail);
            let matched = &self.text[whole.clone()];
            // What the mask keeps of the match is still the original, unless the pattern writes it in another way.
            let kept = matched.len() >= head.len() + tail.len() && matched.starts_with(&head) && matched.ends_with(&tail);
            if kept { (whole.start + head.len()..whole.end - tail.len(), "***".to_owned()) } else { (whole, format!("{head}***{tail}")) }
        };
        pattern.captures_iter(&self.text).filter(|found| only.is_none_or(|only| only(found))).map(hidden).collect()
    }

    fn cover(&mut self, hidden: Vec<(Range<usize>, String)>) {
        if hidden.is_empty() {
            return;
        }
        let (mut text, mut from, mut at) = (String::with_capacity(self.text.len()), Vec::with_capacity(self.from.len()), 0);
        for (range, stars) in hidden {
            text.push_str(&self.text[at..range.start]);
            from.extend_from_slice(&self.from[at..range.start]);
            text.push_str(&stars);
            from.resize(from.len() + stars.len(), STAR);
            at = range.end;
        }
        text.push_str(&self.text[at..]);
        from.extend_from_slice(&self.from[at..]);
        (self.text, self.from) = (text, from);
    }

    /// The place of a part of `text` in the original, `None` where it holds or touches a mask.
    pub fn original(&self, part: &Range<usize>) -> Option<Range<usize>> {
        if part.is_empty() || self.from[part.start.saturating_sub(1)..(part.end + 1).min(self.from.len())].contains(&STAR) {
            return None;
        }
        let start = self.from[part.start] as usize;
        Some(start..start + part.len())
    }

    /// The parts of the original that `text` leaves out.
    pub fn secrets(&self) -> Vec<Range<usize>> {
        let (mut parts, mut next) = (Vec::new(), 0);
        for place in self.from.iter().filter(|place| **place != STAR).map(|place| *place as usize).chain([self.len]) {
            if place > next {
                parts.push(next..place);
            }
            next = place + 1;
        }
        parts
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_masked_text_knows_its_places_in_the_original() {
        let hidden = "0123456789abcdefghij";
        let source = format!("let a = 1;\nlet token = \"{hidden}\";\nfetch('https://bob:{hidden}@host/x', {{ auth: 'Bearer  {hidden}' }});\nlet ы = 2;\n-----BEGIN PRIVATE KEY-----\n{hidden}\n-----END PRIVATE KEY-----\nlet z = 3;");
        let found = masked(&source);
        assert_eq!(found.text, mask(&source), "the same text as without the places");
        for part in ["let a = 1;", "let token", "let ы = 2", "let z = 3;", "host/x"] {
            let at = found.text.find(part).unwrap();
            assert_eq!(&source[found.original(&(at..at + part.len())).unwrap()], part);
        }
        for part in ["let token = ***", "***", "token = ", "@host/x", ";\nfetch", "\nlet z"] {
            let at = found.text.find(part).unwrap();
            assert_eq!(found.original(&(at..at + part.len())), None, "{part:?} touches a mask");
        }
        let secrets = found.secrets();
        assert_eq!(secrets.len(), 4);
        assert!(secrets.iter().all(|secret| source[secret.clone()].contains(hidden)));
        let plain = masked("no secret");
        assert!(plain.secrets().is_empty() && plain.original(&(0..2)) == Some(0..2) && masked("").secrets().is_empty());
    }

    #[test]
    fn known_secrets_go_and_code_stays() {
        let hidden = "0123456789abcdefghij";
        for text in [
            format!("Authorization: Bearer {hidden}"),
            format!("authorization: bearer {hidden}"),
            format!("Authorization: Token {hidden}"),
            format!("-H 'authorization: Basic {hidden}='"),
            format!("\"Authorization\": \"{hidden}\""),
            format!("sent bearer {hidden}"),
            "got Basic 0123456789abcdefghij==".into(),
            format!(r#"{{\"authorization\":[\"Basic {hidden}\"]}}"#),
            format!("authorization=(Digest {hidden})"),
            format!(r"authorization: ab\/cd)ef]{hidden}"),
            format!("Token DB_PASSWORD=\"{hidden}\""),
            format!("url = https://user:{hidden}@host/x"),
            format!("let password = \"{hidden}\";"),
            format!("{{\"apiKey\":\"{hidden}\"}}"),
            format!("export DB_PASSWORD={hidden}"),
            format!("+DB_PASSWORD={hidden}\r\n-  export API_KEY={hidden}\n"),
            format!("ghp_{hidden}{hidden}"),
            format!("-----BEGIN RSA PRIVATE KEY-----\n{hidden}\n-----END RSA PRIVATE KEY-----"),
            format!("-----BEGIN PRIVATE KEY-----\n{hidden}"),
        ] {
            assert_eq!(masked(&text).text, mask(&text), "both know the same secrets");
            let masked = mask(&text);
            assert!(!masked.contains(hidden) && masked.contains("***"), "{masked}");
        }
        let line = "MIIEpAIBAAKCAQEA0123456789abcdefghijMIIEpAIBAAKCAQEA0123456789ab";
        assert_eq!(line.len(), 64);
        for text in [format!("{line}\n{line}\nshort==\n-----END RSA PRIVATE KEY-----\nafter"), format!("{line}\r\n{line}\r\nafter"), format!("before\n+{line}\n+{line}\n+{line}\nafter"), "c2hvcnQ=\n-----END PRIVATE KEY-----\nafter".into()] {
            assert_eq!(masked(&text).text, mask(&text));
            let masked = mask(&text);
            assert!(!masked.contains("MII") && !masked.contains("c2hv") && masked.ends_with("after"), "{masked}");
        }
        let digests = "3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855e  a.txt\n3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855e  b.txt\n";
        assert_eq!(mask(digests), digests, "a list of checksums names its files");
        for code in ["let token = lexer.next();", "password = input.value", "fn mask(secret: &str) -> String", "TOKEN=$OTHER", "tokens: 12", "Basic information about the Token validation"] {
            assert!(matches!(mask(code), Cow::Borrowed(_)) && masked(code).text == code, "{code}");
        }
    }

    #[test]
    fn a_long_text_of_key_lines_is_read_once() {
        let (short, full) = ("a".repeat(30), "b".repeat(64));
        let part = format!("{short}\n{short}\n{full}\n{full}\n");
        let text = part.repeat(1024 * 1024 / part.len());
        assert_eq!(key_pieces(&text).len(), text.len() / part.len());
        let ended = format!("a word\n{text}-----END PRIVATE KEY-----\nafter");
        assert_eq!(key_pieces(&ended), ["a word\n".len()..ended.len() - "\nafter".len()]);
    }
}
