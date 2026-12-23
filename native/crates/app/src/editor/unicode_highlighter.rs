//! editor/contrib/unicodeHighlighter and editor/common/services/unicodeTextModelHighlighter.ts: the characters
//! `editor.unicodeHighlight` marks, with the ambiguous and invisible character tables of base/common/strings.ts.

use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;

use super::smart_select::pattern_word_at;
use super::in_place_replace::DEFAULT_WORD_REGEXP;
use super::folding::tracked;
use super::{Position, TextModel};

#[cfg(test)]
mod tests;

/// `UnicodeHighlighterOptions` with `allowedLocales` already resolved (`_os`, `_vscode`).
#[derive(Clone, Debug, PartialEq, Default)]
pub struct UnicodeHighlighterOptions {
    pub non_basic_ascii: bool,
    /// The untrusted default of `non_basic_ascii`: Cyrillic words and accented Latin letters read as text.
    pub allow_words: bool,
    pub ambiguous_characters: bool,
    pub invisible_characters: bool,
    pub include_comments: bool,
    pub include_strings: bool,
    pub allowed_code_points: Vec<char>,
    pub allowed_locales: Vec<String>,
    /// Further languages the person reads: their characters are fine in words of their own, but not among Latin letters.
    pub familiar_locales: &'static [String],
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum HighlightReason {
    NonBasicAscii,
    Invisible,
    Ambiguous,
}

#[derive(Clone, Debug, PartialEq, Default)]
pub struct UnicodeHighlights {
    /// Line and char range of each highlighted character.
    pub ranges: Vec<(Position, Position)>,
    // Token types are only available when painting or hovering a tokenized line.
    cyrillic_lookalikes: Vec<(usize, usize)>,
    /// Those of words made of look-alikes only, next to words that are plainly Cyrillic, and accented Latin letters.
    prose_marks: Vec<(usize, usize)>,
    pub has_more: bool,
    pub ambiguous_character_count: usize,
    pub invisible_character_count: usize,
    pub non_basic_ascii_character_count: usize,
}

impl UnicodeHighlights {
    pub fn is_cyrillic_lookalike(&self, position: Position) -> bool {
        self.cyrillic_lookalikes.binary_search(&(position.line, position.column)).is_ok()
    }

    /// Whether the character reads as text once it is in a comment or a string.
    pub fn is_prose(&self, position: Position) -> bool {
        self.prose_marks.binary_search(&(position.line, position.column)).is_ok()
    }

    /// The highlights shown at model version `version` moved through the model's edits since, as unicodeHighlighter.ts
    /// decorations of stickiness `NeverGrowsWhenTypingAtEdges` move; `None` when the log no longer holds those edits.
    pub fn moved(&self, model: &TextModel, version: u32) -> Option<Self> {
        let mut ranges = self.ranges.clone();
        for (start, end, new_end) in model.edits_since(version)? {
            for (range_start, range_end) in &mut ranges {
                *range_start = tracked(*range_start, start, end, new_end, false);
                *range_end = tracked(*range_end, start, end, new_end, true);
            }
        }
        // Their columns move with the character; `binary_search` needs them in order.
        let (mut cyrillic_lookalikes, mut prose_marks) = (self.cyrillic_lookalikes.clone(), self.prose_marks.clone());
        for (start, end, new_end) in model.edits_since(version)? {
            for at in cyrillic_lookalikes.iter_mut().chain(&mut prose_marks) {
                let moved = tracked(Position::new(at.0, at.1), start, end, new_end, false);
                *at = (moved.line, moved.column);
            }
        }
        cyrillic_lookalikes.sort_unstable();
        prose_marks.sort_unstable();
        Some(UnicodeHighlights {
            ranges,
            cyrillic_lookalikes,
            prose_marks,
            has_more: self.has_more,
            ambiguous_character_count: self.ambiguous_character_count,
            invisible_character_count: self.invisible_character_count,
            non_basic_ascii_character_count: self.non_basic_ascii_character_count,
        })
    }
}

/// The highlight cap of `computeUnicodeHighlights`; past it the banner offers to turn the highlight off.
const MAX_RESULT_LENGTH: usize = 1000;

struct UnicodeData {
    /// Locale (`_common`, `_default`, `de`, ...) to confusable code point and the ASCII it looks like.
    ambiguous: HashMap<String, Vec<u32>>,
    invisible: HashSet<u32>,
}

static DATA: LazyLock<UnicodeData> = LazyLock::new(|| {
    let value: serde_json::Value = serde_json::from_str(include_str!("unicode_data.json")).expect("valid unicode data");
    let numbers = |value: &serde_json::Value| value.as_array().expect("array").iter().map(|n| n.as_u64().expect("code point") as u32).collect::<Vec<_>>();
    let ambiguous = value["ambiguous"].as_object().expect("ambiguous map").iter().map(|(locale, pairs)| (locale.clone(), numbers(pairs))).collect();
    UnicodeData { ambiguous, invisible: numbers(&value["invisible"]).into_iter().collect() }
});

fn pairs_to_map(pairs: &[u32]) -> HashMap<u32, u32> {
    pairs.chunks(2).map(|pair| (pair[0], pair[1])).collect()
}

/// strings.ts `AmbiguousCharacters.getInstance`: `_common` merged with the confusables every given locale shares,
/// `_default` when no locale has its own table.
pub fn ambiguous_characters(locales: &[String]) -> HashMap<u32, u32> {
    let data = &DATA.ambiguous;
    let mut filtered: Vec<&str> = locales.iter().map(String::as_str).filter(|locale| !locale.starts_with('_') && data.contains_key(*locale)).collect();
    if filtered.is_empty() {
        filtered = vec!["_default"];
    }
    let mut language_specific: Option<HashMap<u32, u32>> = None;
    for locale in filtered {
        let map = pairs_to_map(&data[locale]);
        language_specific = Some(match language_specific {
            None => map,
            Some(previous) => previous.into_iter().filter(|(key, _)| map.contains_key(key)).collect(),
        });
    }
    let mut map = pairs_to_map(&data["_common"]);
    map.extend(language_specific.unwrap_or_default());
    map
}

/// The confusables' table of a language tag (`ru-RU` is `ru`): the tables have regions and scripts only where those differ.
pub fn table_locale(tag: &str) -> String {
    let tag = tag.to_lowercase();
    let mut parts = tag.split('-');
    let language = parts.next().unwrap_or_default();
    match language {
        "zh" => match parts.next() {
            Some("hant" | "tw" | "hk" | "mo") => "zh-hant".to_owned(),
            _ => "zh-hans".to_owned(),
        },
        "pt" => "pt-BR".to_owned(),
        language => language.to_owned(),
    }
}

/// unicodeTextModelHighlighter.ts `notAmbiguousInLocales`: the locales that, added, make `c` unambiguous.
pub fn not_ambiguous_in_locales(c: char, allowed_locales: &[String]) -> Vec<String> {
    let mut result = Vec::new();
    for locale in DATA.ambiguous.keys().filter(|locale| !locale.starts_with('_')) {
        let mut locales = allowed_locales.to_vec();
        locales.push(locale.clone());
        if !ambiguous_characters(&locales).contains_key(&(c as u32)) {
            result.push(locale.clone());
        }
    }
    // The data file lists the locales sorted, the order `getLocales` keeps.
    result.sort();
    result
}

pub fn is_invisible_character(c: char) -> bool {
    DATA.invisible.contains(&(c as u32))
}

fn is_allowed_invisible_character(c: char) -> bool {
    matches!(c, ' ' | '\n' | '\t')
}

/// strings.ts `isBasicASCII` for one char.
pub(super) fn is_basic_ascii(c: char) -> bool {
    matches!(c, '\t' | '\n' | '\r' | '\x20'..='\x7E')
}

/// A letter of Latin-1 Supplement, Latin Extended-A and -B or Latin Extended Additional.
fn is_accented_latin(c: char) -> bool {
    matches!(c, '\u{c0}'..='\u{24f}' | '\u{1e00}'..='\u{1eff}') && c.is_alphabetic()
}

/// `CodePointHighlighter`.
pub struct CodePointHighlighter<'a> {
    options: &'a UnicodeHighlighterOptions,
    pub ambiguous: HashMap<u32, u32>,
    /// The confusables that are letters of a familiar locale.
    familiar: HashSet<u32>,
}

impl<'a> CodePointHighlighter<'a> {
    pub fn new(options: &'a UnicodeHighlighterOptions) -> Self {
        let ambiguous = ambiguous_characters(&options.allowed_locales);
        let mut familiar = HashSet::new();
        for locale in options.familiar_locales.iter().filter(|locale| DATA.ambiguous.contains_key(*locale)) {
            let strange = ambiguous_characters(std::slice::from_ref(locale));
            familiar.extend(ambiguous.keys().filter(|c| !strange.contains_key(c)));
        }
        CodePointHighlighter { options, ambiguous, familiar }
    }

    /// `getCandidateCodePoints`: whether `c` is worth checking at all.
    fn is_candidate(&self, c: char) -> bool {
        if self.options.non_basic_ascii {
            return !is_basic_ascii(c);
        }
        if self.options.allowed_code_points.contains(&c) {
            return false;
        }
        (self.options.invisible_characters && is_invisible_character(c) && !is_allowed_invisible_character(c))
            || (self.options.ambiguous_characters && self.ambiguous.contains_key(&(c as u32)))
    }

    /// The reason of a character already highlighted, whose word was looked at then.
    pub fn reason_of_mark(&self, c: char) -> Option<HighlightReason> {
        self.reason(c, Some("a"))
    }

    /// `shouldHighlightNonBasicASCII`.
    pub fn reason(&self, c: char, word_context: Option<&str>) -> Option<HighlightReason> {
        if self.options.allowed_code_points.contains(&c) {
            return None;
        }
        if self.options.non_basic_ascii {
            return Some(HighlightReason::NonBasicAscii);
        }
        let mut has_basic_ascii = false;
        let mut has_non_confusable_non_basic_ascii = false;
        for word_char in word_context.unwrap_or_default().chars() {
            let basic = is_basic_ascii(word_char);
            has_basic_ascii |= basic;
            if !basic && !self.ambiguous.contains_key(&(word_char as u32)) && !is_invisible_character(word_char) {
                has_non_confusable_non_basic_ascii = true;
            }
        }
        // Don't allow mixing weird looking characters with ASCII.
        if !has_basic_ascii && has_non_confusable_non_basic_ascii {
            return None;
        }
        if self.options.invisible_characters && !is_allowed_invisible_character(c) && is_invisible_character(c) {
            return Some(HighlightReason::Invisible);
        }
        let foreign_word = || word_context.is_some_and(|word| word.contains(|c: char| c.is_ascii_alphabetic()));
        if self.options.ambiguous_characters && self.ambiguous.contains_key(&(c as u32)) && (!self.familiar.contains(&(c as u32)) || foreign_word()) {
            return Some(HighlightReason::Ambiguous);
        }
        None
    }
}

// Only ordinary spaces can join words. Controls and invisible separators must remain candidates.
static CYRILLIC_TEXT: LazyLock<regex::Regex> = LazyLock::new(|| {
    let word = r"[\p{Cyrillic}&&\p{Letter}]+";
    regex::Regex::new(&format!(r"\b{word}(?: +{word})*\b")).unwrap()
});

// The same across punctuation, which says less: it counts only in a comment or a string.
static CYRILLIC_PROSE: LazyLock<regex::Regex> = LazyLock::new(|| {
    let word = r"[\p{Cyrillic}&&\p{Letter}]+";
    regex::Regex::new(&format!(r"\b{word}(?:[ ,.;:!?()«»„“/–—-]+{word})*\b")).unwrap()
});

/// The runs `pattern` finds in `line`, each with whether a letter no Latin one looks like makes it plainly Cyrillic.
fn cyrillic_runs<'l>(pattern: &'static regex::Regex, line: &'l str, ambiguous: &HashMap<u32, u32>) -> Vec<(std::ops::Range<usize>, bool)> {
    let plain = |c: char| c.is_alphabetic() && !ambiguous.contains_key(&(c as u32));
    pattern.find_iter(line).map(|text: regex::Match<'l>| (text.range(), text.as_str().contains(plain))).collect()
}

fn run_at(runs: &[(std::ops::Range<usize>, bool)], byte: usize) -> Option<bool> {
    let index = runs.partition_point(|(run, _)| run.end <= byte);
    runs.get(index).filter(|(run, _)| run.start <= byte).map(|(_, prose)| *prose)
}

/// `UnicodeTextModelHighlighter.computeUnicodeHighlights` over `lines` (the document, or a viewport's lines
/// starting at `first_line`).
pub fn compute_unicode_highlights(lines: &[String], first_line: usize, options: &UnicodeHighlighterOptions) -> UnicodeHighlights {
    let highlighter = CodePointHighlighter::new(options);
    let mut result = UnicodeHighlights::default();
    for (index, line) in lines.iter().enumerate() {
        // `mightContainNonBasicASCII` per line: every candidate is outside basic ASCII.
        // Every byte of a multibyte code point is above 0x7f. Keep ASCII controls
        // in the candidate set without decoding each character of ordinary lines.
        if line.bytes().all(|byte| is_basic_ascii(char::from(byte))) {
            continue;
        }
        // A standalone look-alike identifier must still be marked, even if every letter is Cyrillic.
        let (mut words, mut wide) = (None, None);
        for (column, (byte, c)) in line.char_indices().enumerate() {
            if !highlighter.is_candidate(c) {
                continue;
            }
            let mut lookalike = false;
            if options.allow_words || !options.non_basic_ascii {
                match run_at(words.get_or_insert_with(|| cyrillic_runs(&CYRILLIC_TEXT, line, &highlighter.ambiguous)), byte) {
                    Some(true) => continue,
                    Some(false) => lookalike = true,
                    None => {}
                }
            }
            // Only ambiguous-character detection needs the surrounding word.
            let word = if options.non_basic_ascii { None } else { pattern_word_at(&DEFAULT_WORD_REGEXP, line, column).filter(|word| word.end > column) };
            let word: Option<String> = word.map(|word| line.chars().skip(word.start).take(word.len()).collect());
            let Some(reason) = highlighter.reason(c, word.as_deref()) else { continue };
            match reason {
                HighlightReason::Ambiguous => result.ambiguous_character_count += 1,
                HighlightReason::Invisible => result.invisible_character_count += 1,
                HighlightReason::NonBasicAscii => result.non_basic_ascii_character_count += 1,
            }
            if result.ranges.len() >= MAX_RESULT_LENGTH {
                result.has_more = true;
                return result;
            }
            let prose = lookalike && run_at(wide.get_or_insert_with(|| cyrillic_runs(&CYRILLIC_PROSE, line, &highlighter.ambiguous)), byte) == Some(true);
            let line = first_line + index;
            if lookalike && options.allow_words {
                result.cyrillic_lookalikes.push((line, column));
            }
            if prose || options.allow_words && is_accented_latin(c) && !highlighter.ambiguous.contains_key(&(c as u32)) {
                result.prose_marks.push((line, column));
            }
            result.ranges.push((Position::new(line, column), Position::new(line, column + 1)));
        }
    }
    result
}
