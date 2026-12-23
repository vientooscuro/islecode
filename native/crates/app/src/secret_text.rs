//! Secrets out of text that is about to leave the editor for an agent, as `port/extensions/log-reader/lib/mask.js`
//! does. It is a net under the user's own look at what is sent, not a proof that nothing secret is in it.
use regex::Regex;
use std::{borrow::Cow, sync::LazyLock};

static VALUES: LazyLock<Vec<(Regex, &str)>> = LazyLock::new(|| {
    [
        (r"\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{8,}", "$1 ***"),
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
        // An unquoted one of an environment file or a log line.
        (r"(?mi)^((?:export\s+)?[a-z0-9_]*(?:password|passwd|pwd|secret|token|api_?key|private_?key|credential)[a-z0-9_]*=)[^\s$][^\s]*$", "$1***"),
    ]
    .into_iter()
    .map(|(pattern, to)| (Regex::new(pattern).expect("a fixed pattern"), to))
    .collect()
});

static KEY_BLOCK: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?s)-----BEGIN [A-Z ]{0,40}PRIVATE KEY-----.*?(?:-----END [A-Z ]{0,40}PRIVATE KEY-----|\z)").expect("a fixed pattern")
});

/// The text without the secrets that have a known form.
pub(crate) fn mask(text: &str) -> Cow<'_, str> {
    let mut masked = KEY_BLOCK.replace_all(text, "***");
    for (pattern, to) in VALUES.iter() {
        if let Cow::Owned(next) = pattern.replace_all(&masked, *to) {
            masked = Cow::Owned(next);
        }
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
            format!("url = https://user:{hidden}@host/x"),
            format!("let password = \"{hidden}\";"),
            format!("{{\"apiKey\":\"{hidden}\"}}"),
            format!("export DB_PASSWORD={hidden}"),
            format!("ghp_{hidden}{hidden}"),
            format!("-----BEGIN RSA PRIVATE KEY-----\n{hidden}\n-----END RSA PRIVATE KEY-----"),
            format!("-----BEGIN PRIVATE KEY-----\n{hidden}"),
        ] {
            let masked = mask(&text);
            assert!(!masked.contains(hidden) && masked.contains("***"), "{masked}");
        }
        for code in ["let token = lexer.next();", "password = input.value", "fn mask(secret: &str) -> String", "TOKEN=$OTHER", "tokens: 12"] {
            assert!(matches!(mask(code), Cow::Borrowed(_)), "{code}");
        }
    }
}
