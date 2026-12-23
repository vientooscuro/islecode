//! Secrets out of text that is about to leave the editor for an agent, as `port/extensions/log-reader/lib/mask.js`
//! does. It is a net under the user's own look at what is sent, not a proof that nothing secret is in it.
use regex::Regex;
use std::{borrow::Cow, sync::LazyLock};

static VALUES: LazyLock<Vec<(Regex, &str)>> = LazyLock::new(|| {
    [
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
    ]
    .into_iter()
    .map(|(pattern, to)| (Regex::new(pattern).expect("a fixed pattern"), to))
    .collect()
});

static KEY_BLOCK: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?s)-----BEGIN [A-Z ]{0,40}PRIVATE KEY-----.*?(?:-----END [A-Z ]{0,40}PRIVATE KEY-----|\z)").expect("a fixed pattern")
});

/// A piece of a key whose first line, or both ends, were cut off with the rest of the file: lines of nothing but base64.
/// The leading mark is one of a diff.
static KEY_PIECE: LazyLock<Regex> = LazyLock::new(|| {
    // The last line is short, so padding or a fair length tells it from a word of the text.
    const LAST: &str = r"^[+\- ]?[ \t]*(?:[A-Za-z0-9+/]{20,76}={0,2}|[A-Za-z0-9+/]{2,76}={1,2})[ \t\r]*";
    Regex::new(&format!(r"(?m)(?:^[+\- ]?[ \t]*[A-Za-z0-9+/]{{60,76}}[ \t\r]*(?:\n|\z)){{2,}}(?:{LAST}(?:\n|\z))?|(?:{LAST}\n)*^[+\- ]?[ \t]*-----END [A-Z ]{{0,40}}PRIVATE KEY-----")).expect("a fixed pattern")
});

/// A scheme without its header. "Basic information" is prose, so the value has to look like a credential.
static SCHEME: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\b((?i:basic|token|digest|negotiate)\s+)([A-Za-z0-9._~+/=-]{8,})").expect("a fixed pattern"));

fn credential(value: &str) -> bool {
    value.bytes().skip(1).any(|byte| byte.is_ascii_uppercase() || byte.is_ascii_digit() || matches!(byte, b'=' | b'+' | b'/'))
}

/// The text without the secrets that have a known form.
pub(crate) fn mask(text: &str) -> Cow<'_, str> {
    let mut masked = KEY_BLOCK.replace_all(text, "***");
    if let Cow::Owned(next) = KEY_PIECE.replace_all(&masked, "***\n") {
        masked = Cow::Owned(next);
    }
    for (pattern, to) in VALUES.iter() {
        if let Cow::Owned(next) = pattern.replace_all(&masked, *to) {
            masked = Cow::Owned(next);
        }
    }
    // Last, so that it never takes the name of a value for the value.
    let schemes = SCHEME.replace_all(&masked, |found: &regex::Captures| if credential(&found[2]) { format!("{}***", &found[1]) } else { found[0].to_owned() });
    // The closure answers for prose too, so only a change counts.
    if let Cow::Owned(next) = schemes
        && next != masked
    {
        masked = Cow::Owned(next);
    }
    masked
}

#[cfg(test)]
mod tests {
    use super::*;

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
            let masked = mask(&text);
            assert!(!masked.contains(hidden) && masked.contains("***"), "{masked}");
        }
        let line = "MIIEpAIBAAKCAQEA0123456789abcdefghijMIIEpAIBAAKCAQEA0123456789ab";
        assert_eq!(line.len(), 64);
        for text in [format!("{line}\n{line}\nshort==\n-----END RSA PRIVATE KEY-----\nafter"), format!("{line}\r\n{line}\r\nafter"), format!("before\n+{line}\n+{line}\n+{line}\nafter"), "c2hvcnQ=\n-----END PRIVATE KEY-----\nafter".into()] {
            let masked = mask(&text);
            assert!(!masked.contains("MII") && !masked.contains("c2hv") && masked.ends_with("after"), "{masked}");
        }
        let digests = "3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855e  a.txt\n3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855e  b.txt\n";
        assert_eq!(mask(digests), digests, "a list of checksums names its files");
        for code in ["let token = lexer.next();", "password = input.value", "fn mask(secret: &str) -> String", "TOKEN=$OTHER", "tokens: 12", "Basic information about the Token validation"] {
            assert!(matches!(mask(code), Cow::Borrowed(_)), "{code}");
        }
    }
}
