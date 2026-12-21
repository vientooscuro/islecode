//! NSSpellChecker returns UTF-16 ranges. Grammar details are relative to their sentence.

use std::ops::Range;

use objc2::rc::autoreleasepool;
use objc2_app_kit::NSSpellChecker;
use objc2_foundation::{NSGrammarRange, NSRange, NSString, NSTextCheckingType, NSValue};

pub(super) fn check(text: &str) -> Vec<(Range<usize>, bool)> {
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
                        issues.push((start..start + relative.length, true));
                    }
                }
            }
            if issues.len() == before {
                issues.push((range.location..end, grammar));
            }
        }
        issues
    })
}
