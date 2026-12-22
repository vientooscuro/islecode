//! NSSpellChecker returns UTF-16 ranges. Grammar details are relative to their sentence.

use std::ops::Range;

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
