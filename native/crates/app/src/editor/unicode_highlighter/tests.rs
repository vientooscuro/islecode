use super::*;

fn options() -> UnicodeHighlighterOptions {
    UnicodeHighlighterOptions { ambiguous_characters: true, invisible_characters: true, ..Default::default() }
}

fn ranges(result: &UnicodeHighlights) -> Vec<String> {
    result.ranges.iter().map(|(start, end)| format!("[{},{} -> {},{}]", start.line + 1, start.column + 1, end.line + 1, end.column + 1)).collect()
}

// unicodeTextModelHighlighter.test.ts
#[test]
fn compute_unicode_highlights_168068() {
    let lines = ["", "\tFor\u{a0}å\u{a0}gi\u{a0}et\u{a0}eksempel", ""].map(String::from);
    let result = compute_unicode_highlights(&lines, 0, &options());
    assert_eq!(ranges(&result), ["[2,5 -> 2,6]", "[2,7 -> 2,8]", "[2,10 -> 2,11]", "[2,13 -> 2,14]"]);
    assert_eq!((result.ambiguous_character_count, result.invisible_character_count, result.non_basic_ascii_character_count, result.has_more), (0, 4, 0, false));
}

#[test]
fn ambiguous_characters_depend_on_the_word_and_the_locales() {
    // Cyrillic а in an ASCII word looks like a.
    let result = compute_unicode_highlights(&["let vаlue = 1;".into()], 0, &options());
    assert_eq!((ranges(&result), result.ambiguous_character_count), (vec!["[1,6 -> 1,7]".to_string()], 1));
    // A word of Cyrillic letters only is not mixed with ASCII.
    assert!(compute_unicode_highlights(&["привет мир".into()], 0, &options()).ranges.is_empty());
    // Russian makes the Cyrillic look-alikes common.
    let russian = UnicodeHighlighterOptions { allowed_locales: vec!["ru".into()], ..options() };
    assert!(compute_unicode_highlights(&["let vаlue = 1;".into()], 0, &russian).ranges.is_empty());
    let allowed = UnicodeHighlighterOptions { allowed_code_points: vec!['а'], ..options() };
    assert!(compute_unicode_highlights(&["let vаlue = 1;".into()], 0, &allowed).ranges.is_empty());
}

#[test]
fn automatic_highlighting_skips_cyrillic_words_before_the_cap() {
    let strict = UnicodeHighlighterOptions { non_basic_ascii: true, ..options() };
    let automatic = UnicodeHighlighterOptions { allow_words: true, ..strict.clone() };
    let lines = [format!("{}\u{200b} vаlue", "Ёж ".repeat(501))];
    let result = compute_unicode_highlights(&lines, 0, &automatic);
    assert_eq!(ranges(&result), ["[1,1504 -> 1,1505]", "[1,1507 -> 1,1508]"]);
    assert!(compute_unicode_highlights(&lines, 0, &strict).has_more);
    let price = [r#"f"{cost} руб. vаlue""#.to_string()];
    let marks = compute_unicode_highlights(&price, 3, &automatic);
    assert_eq!(marks.ranges.iter().map(|(start, _)| marks.is_cyrillic_lookalike(*start)).collect::<Vec<_>>(), [true, true, true, false]);
    assert!(!compute_unicode_highlights(&price, 3, &strict).is_cyrillic_lookalike(Position::new(3, 9)));
}

#[test]
fn ascii_controls_still_reach_the_unicode_highlighter() {
    let all = UnicodeHighlighterOptions { non_basic_ascii: true, ..options() };
    let result = compute_unicode_highlights(&["\t ordinary text".into(), "x\x00\x7f".into()], 5, &all);
    assert_eq!(ranges(&result), ["[7,2 -> 7,3]", "[7,3 -> 7,4]"]);
}

#[test]
fn non_basic_ascii_marks_every_other_character_and_stops_at_the_cap() {
    let all = UnicodeHighlighterOptions { non_basic_ascii: true, ..options() };
    let result = compute_unicode_highlights(&["é\tx\u{200b}".into()], 0, &all);
    assert_eq!((ranges(&result), result.non_basic_ascii_character_count), (vec!["[1,1 -> 1,2]".to_string(), "[1,4 -> 1,5]".to_string()], 2));
    let result = compute_unicode_highlights(&["\u{200b}".repeat(1001)], 0, &options());
    assert_eq!((result.ranges.len(), result.invisible_character_count, result.has_more), (1000, 1001, true));
}

// unicodeTextModelHighlighter.test.ts "matches whole code points when highlighting non-basic ASCII (#269591)" (1.150.0).
// The port's columns are chars, so a column is a whole code point; upstream's sixth line, lone surrogates, cannot be
// a Rust string.
#[test]
fn matches_whole_code_points_when_highlighting_non_basic_ascii() {
    let allowed = UnicodeHighlighterOptions { non_basic_ascii: true, include_comments: true, include_strings: true, allowed_code_points: vec!['\u{1D448}', '\u{1D703}', '\u{2018}', '\u{B0}'], ..options() };
    let lines = ["𝑈", "𝑈a", "𝑈𝜃", "‘°", "𝑈😀😀"].map(String::from);
    let result = compute_unicode_highlights(&lines, 0, &allowed);
    assert_eq!((ranges(&result), result.non_basic_ascii_character_count, result.ambiguous_character_count, result.invisible_character_count), (vec!["[5,2 -> 5,3]".to_string(), "[5,3 -> 5,4]".to_string()], 2, 0, 0));
}

// unicodeTextModelHighlighter.test.ts "matches supplementary ambiguous characters once in the candidate scan" (1.150.0).
#[test]
fn matches_supplementary_ambiguous_characters_once() {
    let allowed = UnicodeHighlighterOptions { invisible_characters: false, include_comments: true, include_strings: true, allowed_code_points: vec!['\u{1D448}'], ..options() };
    let result = compute_unicode_highlights(&["a𝑈𝐀b".into()], 0, &allowed);
    assert_eq!((ranges(&result), result.ambiguous_character_count), (vec!["[1,3 -> 1,4]".to_string()], 1));
}

fn marked(text: &str, options: &UnicodeHighlighterOptions) -> String {
    let lines = [text.to_owned()];
    let marks = compute_unicode_highlights(&lines, 0, options);
    marks.ranges.iter().filter(|(start, _)| !marks.is_prose(*start)).map(|(start, _)| text.chars().nth(start.column).unwrap()).collect()
}

#[test]
fn a_second_language_of_the_person_is_not_ambiguous_in_words_of_its_own() {
    static RUSSIAN: std::sync::LazyLock<Vec<String>> = std::sync::LazyLock::new(|| vec![table_locale("ru-RU")]);
    let options = UnicodeHighlighterOptions { allowed_locales: vec![table_locale("en-US")], familiar_locales: &RUSSIAN, ..options() };
    assert_eq!(marked("// с \"Не\", (его)", &options), "");
    assert_eq!(marked("let \u{430}dmin = p\u{430}y", &options), "\u{430}\u{430}", "a letter among Latin ones");
    // A Greek omicron is no letter of either language.
    assert_eq!(marked("\u{3bf}", &options), "\u{3bf}");
}

#[test]
fn look_alike_words_among_plainly_cyrillic_ones_are_text() {
    let english = options();
    assert_eq!(marked("// значит его отметили", &english), "");
    assert_eq!(marked("// (Прошел, Не оплатил), суб-секундный", &english), "");
    assert_eq!(marked("let \u{430}dmin = '\u{441}'", &english), "\u{430}\u{441}", "a look-alike alone or in a Latin word");
    // Punctuation joins words only in comments and strings, so the mark stays in the result.
    let lines = ["сор, привет".to_owned()];
    assert_eq!(compute_unicode_highlights(&lines, 0, &english).ranges.len(), 3);
}

#[test]
fn accented_latin_letters_are_text_only_under_the_untrusted_default() {
    let untrusted = UnicodeHighlighterOptions { non_basic_ascii: true, allow_words: true, ..options() };
    assert_eq!(marked("(\"Klaksv\u{ed}k\", \"Gj\u{f3}gv\", \"\u{c5}lesund\", \"Vi\u{1ec7}t\")", &untrusted), "");
    // The mark stays in the result: outside a comment or a string it is painted.
    assert_eq!(compute_unicode_highlights(&["caf\u{e9}".to_owned()], 0, &untrusted).ranges.len(), 1);
    // A look-alike, a fullwidth letter, a sign and an invisible character are no accented letters.
    assert_eq!(marked("\"p\u{430}y \u{ff41} \u{d7} \u{200b}\"", &untrusted), "\u{430}\u{ff41}\u{d7}\u{200b}");
    let strict = UnicodeHighlighterOptions { non_basic_ascii: true, ..options() };
    assert_eq!(marked("\"Klaksv\u{ed}k\"", &strict), "\u{ed}", "the setting turned on by hand");
}

#[test]
fn a_language_tag_names_its_table() {
    assert_eq!(["ru-RU", "zh-Hant-TW", "zh-CN", "pt-PT", "en"].map(table_locale), ["ru", "zh-hant", "zh-hans", "pt-BR", "en"]);
}

#[test]
fn a_moved_mark_is_still_prose_marks() {
    let text = "// (Прошел), его";
    let document = crate::editor::TextDocument::untitled(std::path::Path::new("Untitled-1"), text, None, &crate::languages::Languages::new(&[]), &crate::default_settings().lock().unwrap());
    let mut group = crate::editor::EditorGroup::default();
    group.open(document, false);
    let editor = group.active_mut().unwrap();
    let found = compute_unicode_highlights(&[text.to_owned()], 0, &options());
    let prose = |highlights: &UnicodeHighlights| highlights.ranges.iter().map(|(start, _)| (start.column, highlights.is_prose(*start))).collect::<Vec<_>>();
    assert_eq!(prose(&found), [(13, true), (14, true), (15, true)]);
    let version = editor.text_model().version_id;
    editor.move_to(Position::new(0, 0), false);
    editor.type_text("x").unwrap();
    assert_eq!(prose(&found.moved(&editor.text_model(), version).unwrap()), [(14, true), (15, true), (16, true)]);
}
