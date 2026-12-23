//! NSSpellChecker returns UTF-16 ranges. Grammar details are relative to their sentence.

use std::ops::Range;
use std::sync::LazyLock;

use objc2::rc::autoreleasepool;
use objc2_app_kit::NSSpellChecker;
use objc2_foundation::{NSArray, NSGrammarCorrections, NSGrammarRange, NSRange, NSString, NSTextCheckingType, NSValue};

pub(super) struct Issue {
    pub range: Range<usize>,
    pub grammar: bool,
    pub corrections: Vec<String>,
}

pub(super) fn check(text: &str) -> Vec<Issue> {
    autoreleasepool(|_| {
        let text = NSString::from_str(text);
        let length = text.length();
        let types = NSTextCheckingType::Spelling | NSTextCheckingType::Grammar;
        let checker = NSSpellChecker::sharedSpellChecker();
        // SAFETY: The immutable string outlives this synchronous check. Its full UTF-16 range is valid,
        // no options dictionary is supplied and the optional output pointers are null.
        let results = unsafe {
            checker.checkString_range_types_options_inSpellDocumentWithTag_orthography_wordCount(
                &text, NSRange::new(0, length), types.bits(), None, 0, None, std::ptr::null_mut(),
            )
        };
        let mut issues = Vec::new();
        for result in results.iter() {
            let range = result.range();
            let end = range.location.saturating_add(range.length);
            if range.location >= end || end > length {
                continue;
            }
            let grammar = result.resultType() == NSTextCheckingType::Grammar;
            let before = issues.len();
            if grammar && let Some(details) = result.grammarDetails() {
                for detail in details.iter() {
                    // SAFETY: Foundation exports this immutable string for the lifetime of the process.
                    let Some(value) = detail.objectForKey(unsafe { NSGrammarRange }) else { continue };
                    let Some(relative) = value.downcast_ref::<NSValue>().and_then(NSValue::get_range) else { continue };
                    if relative.length > 0 && relative.location.saturating_add(relative.length) <= range.length {
                        let start = range.location + relative.location;
                        // SAFETY: NSGrammarCorrections is an immutable Foundation constant.
                        let values = detail.objectForKey(unsafe { NSGrammarCorrections });
                        let corrections = values.as_ref().and_then(|v| v.downcast_ref::<NSArray<objc2::runtime::AnyObject>>())
                            .map(|array| array.iter().filter_map(|v| v.downcast_ref::<NSString>().map(ToString::to_string)).take(5).collect()).unwrap_or_default();
                        issues.push(Issue { range: start..start + relative.length, grammar, corrections });
                    }
                }
            }
            if issues.len() == before {
                issues.push(Issue { range: range.location..end, grammar, corrections: Vec::new() });
            }
        }
        issues
    })
}

/// The languages with a macOS dictionary, by script. A dictionary accepts any word of another script.
const CYRILLIC: [&str; 3] = ["ru", "uk", "bg"];
const LATIN: [&str; 23] = ["en", "ca", "cs", "da", "de", "es", "fi", "fr", "ga", "hu", "id", "is", "it", "lt", "nb", "nl", "nn", "pl", "pt", "ro", "sl", "sv", "tr"];

/// The dictionaries of the OS's languages in one script, or `fallback` when the OS has no language in it.
fn dictionaries(script: &[&str], fallback: &str) -> Vec<String> {
    let available: Vec<String> = NSSpellChecker::sharedSpellChecker().availableLanguages().iter().map(|language| language.to_string().replace('_', "-")).collect();
    let find = |language: &str| {
        let primary = language.split('-').next()?;
        let regional = || available.iter().find(|name| name.split('-').next() == Some(primary));
        available.iter().find(|name| *name == language).or_else(|| available.iter().find(|name| *name == primary)).or_else(regional)
            .filter(|_| script.contains(&primary)).map(|name| name.replace('-', "_"))
    };
    let own: Vec<String> = crate::nls::os_languages().iter().filter_map(|language| find(language)).collect();
    if own.is_empty() { find(fallback).into_iter().collect() } else { own }
}

/// Whether a dictionary of the person's languages has the word. `check` lets macOS guess the language of a text,
/// and it takes a short Russian one for Ukrainian.
pub(super) fn known(word: &str) -> bool {
    static DICTIONARIES: LazyLock<[Vec<String>; 2]> = LazyLock::new(|| autoreleasepool(|_| [dictionaries(&CYRILLIC, "ru"), dictionaries(&LATIN, "en")]));
    let cyrillic = |c: char| matches!(c, '\u{400}'..='\u{4ff}');
    let latin = |c: char| matches!(c, 'a'..='z' | 'A'..='Z' | '\u{c0}'..='\u{24f}');
    let mut letters = word.chars().filter(|c| c.is_alphabetic());
    let languages = match letters.clone().next() {
        Some(first) if cyrillic(first) && letters.all(cyrillic) => &DICTIONARIES[0],
        Some(first) if latin(first) && letters.all(latin) => &DICTIONARIES[1],
        _ => return false,
    };
    autoreleasepool(|_| {
        let checker = NSSpellChecker::sharedSpellChecker();
        let text = NSString::from_str(word);
        languages.iter().any(|language| {
            // SAFETY: The immutable string outlives this synchronous check and the optional word count is null.
            let mistake = unsafe {
                checker.checkSpellingOfString_startingAt_language_wrap_inSpellDocumentWithTag_wordCount(
                    &text, 0, Some(&NSString::from_str(language)), false, 0, std::ptr::null_mut(),
                )
            };
            mistake.length == 0
        })
    })
}

fn russian_layout(word: &str) -> Option<String> {
    if word.len() < 3 {
        return None;
    }
    word.chars().map(|c| {
        let index = "qwertyuiopasdfghjklzxcvbnm".find(c.to_ascii_lowercase())?;
        let letter = "йцукенгшщзфывапролдячсмить".chars().nth(index)?;
        if c.is_ascii_uppercase() { letter.to_uppercase().next() } else { Some(letter) }
    }).collect()
}

pub(super) fn guesses(word: &str) -> Vec<String> {
    autoreleasepool(|_| {
        let checker = NSSpellChecker::sharedSpellChecker();
        let mut suggestions = Vec::new();
        if let Some(converted) = russian_layout(word)
            && check(&converted).is_empty()
        {
            suggestions.push(converted);
        }
        let language = NSString::from_str(if word.chars().any(|c| matches!(c, 'а'..='я' | 'А'..='Я' | 'ё' | 'Ё')) { "ru" } else { "en" });
        let text = NSString::from_str(word);
        if let Some(guesses) = checker.guessesForWordRange_inString_language_inSpellDocumentWithTag(NSRange::new(0, text.length()), &text, Some(&language), 0) {
            for value in guesses.iter().take(6) {
                let candidate = value.to_string();
                if candidate != word && !suggestions.contains(&candidate) {
                    suggestions.push(candidate);
                }
            }
        }
        suggestions
    })
}

/// Adds the word to the person's dictionary, which every app's spelling reads.
pub(super) fn learn(word: &str) {
    NSSpellChecker::sharedSpellChecker().learnWord(&NSString::from_str(word));
}
