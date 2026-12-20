use super::{
    document::{BlockEdit, Document, Kind, Link, Mark},
    editor::Editor,
};
use crate::input_box::{InputBox, Motion};
use std::rc::Rc;

fn visual(value: &str) -> (Editor, InputBox) {
    let mut input = InputBox::new(value.to_owned());
    (Editor::new(&mut input, true), input)
}

fn assert_document(editor: &Editor, input: &InputBox, markdown: &str) {
    assert_eq!(editor.markdown(), markdown);
    assert_eq!(editor.document().unwrap().text(), input.value);
    assert_eq!(Document::parse(markdown).text(), input.value);
}

#[test]
fn visual_edits_and_source_commands_share_history_in_both_modes() {
    let (mut editor, mut input) = visual("📐 Café");
    editor.edit(&mut input, |i| i.select(6, 2));
    editor.toggle(&mut input, Mark::Bold);
    assert_document(&editor, &input, "📐 **Café**");
    editor.switch(&mut input, false);
    assert_eq!(input.value, "📐 **Café**");
    assert_eq!(input.selected_text(), "Café");
    editor.edit(&mut input, |i| i.insert_separate(None, "東京"));
    editor.switch(&mut input, true);
    assert_document(&editor, &input, "📐 **東京**");
    editor.edit(&mut input, |i| i.undo(false));
    assert_document(&editor, &input, "📐 **Café**");
    assert_eq!(input.selected_text(), "Café");
    editor.edit(&mut input, |i| i.undo(false));
    assert_document(&editor, &input, "📐 Café");
    assert_eq!(input.selection, (6, 2));
    editor.switch(&mut input, false);
    editor.edit(&mut input, |i| i.undo(true));
    assert_eq!(input.value, "📐 **Café**");
    editor.edit(&mut input, |i| i.undo(true));
    assert_eq!(input.value, "📐 **東京**");
}

#[test]
fn typing_marks_stick_until_moved_and_replacements_use_the_exact_ime_range() {
    let (mut editor, mut input) = visual("aaa");
    editor.edit(&mut input, |i| i.select(1, 1));
    editor.toggle(&mut input, Mark::Bold);
    editor.edit(&mut input, |i| i.insert(None, "a"));
    editor.edit(&mut input, |i| i.insert(None, "📐"));
    assert_document(&editor, &input, "a**a📐**&#97;a");
    editor.edit(&mut input, |i| i.insert(Some(1..3), "世界"));
    assert_document(&editor, &input, "a**世界**aa");
    editor.edit(&mut input, |i| i.undo(false));
    assert_document(&editor, &input, "a**a📐**&#97;a");
    editor.edit(&mut input, |i| i.undo(false));
    assert_document(&editor, &input, "aaa");
    editor.edit(&mut input, |i| i.move_caret(Motion::End, false));
    editor.edit(&mut input, |i| i.insert(None, "x"));
    assert_document(&editor, &input, "aaax");
}

#[test]
fn unchanged_markdown_and_untouched_inline_fragments_keep_their_bytes() {
    let original = "## Plan\r\n\r\n__Keep__ _this_ &amp; [a](<a b> \"Title\") here\r\n\r\n```rs\r\n**x**\r\n```\r\n";
    let (mut editor, mut input) = visual(original);
    assert_eq!(input.value, "Plan\n\nKeep this & a here\n\n**x**\n");
    assert_document(&editor, &input, original);
    editor.switch(&mut input, false);
    assert_eq!(input.value, original);
    editor.switch(&mut input, true);
    editor.edit(&mut input, |i| i.insert(Some(20..24), "there"));
    assert_document(&editor, &input, &original.replace("here", "there"));
}

#[test]
fn nested_inline_styles_and_literal_punctuation_survive_reopening() {
    let (mut editor, mut input) = visual("One two three");
    editor.edit(&mut input, |i| i.select_all());
    editor.toggle(&mut input, Mark::Bold);
    editor.edit(&mut input, |i| i.select(4, 7));
    editor.toggle(&mut input, Mark::Italic);
    assert_document(&editor, &input, "**One *two* three**");
    let doc = Document::parse(editor.markdown());
    assert!(doc.marks(&(4..7)).italic && doc.marks(&(4..7)).bold);
    editor.edit(&mut input, |i| i.select_all());
    editor.edit(&mut input, |i| i.insert_separate(None, "*literal* [x] `code`"));
    assert_document(&editor, &input, "**\\*literal\\* \\[x\\] \\`code\\`**");
}

#[test]
fn quote_lists_tasks_and_multiline_delete_never_put_markers_in_the_input() {
    let (mut editor, mut input) = visual("one\ntwo");
    editor.edit(&mut input, |i| i.select_all());
    editor.block(&mut input, BlockEdit::Set(Kind::Task(false)));
    assert!(editor.check_task(&mut input, 0));
    assert_document(&editor, &input, "- [x] one\n- [ ] two");
    editor.block(&mut input, BlockEdit::Quote);
    assert_document(&editor, &input, "> - [x] one\n> - [ ] two");
    editor.edit(&mut input, |i| i.insert(Some(2..5), "…"));
    assert_document(&editor, &input, "> - [x] on…wo");
    editor.edit(&mut input, |i| i.undo(false));
    assert_document(&editor, &input, "> - [x] one\n> - [ ] two");
}

#[test]
fn links_code_and_rich_clipboard_round_trip() {
    let (mut editor, mut input) = visual("See also");
    let link = Rc::new(Link {
        url: "https://example.org/a(b)".to_owned(),
        title: String::new(),
        image: false,
    });
    editor.set_link(&mut input, 4..8, "also", Some(link.clone()));
    assert_document(&editor, &input, "See [also](<https://example.org/a(b)>)");
    editor.edit(&mut input, |i| i.select(5, 5));
    assert_eq!(editor.link(&input), (4..8, Some(link)));
    let paste = Document::parse(&editor.document().unwrap().clipboard(4..8));
    editor.edit(&mut input, |i| i.select_all());
    editor.paste(&mut input, &paste);
    assert_document(&editor, &input, "[also](<https://example.org/a(b)>)");
    editor.set_link(&mut input, 0..4, "a`b", None);
    editor.edit(&mut input, |i| i.select_all());
    editor.toggle(&mut input, Mark::Code);
    assert_document(&editor, &input, "``a`b``");
}

#[test]
fn editable_table_cells_preserve_alignment_and_escape_pipes() {
    let (mut editor, mut input) = visual("| A | B |\n| :--- | ---: |\n| c | **d** |");
    assert_eq!(input.value, "A\tB\nc\td");
    let doc = editor.document().unwrap();
    assert_eq!(doc.table_cell(2..3, false), 4..5);
    assert_eq!(doc.table_cell(4..5, true), 2..3);
    editor.edit(&mut input, |i| i.insert(Some(4..5), "x|y"));
    assert_document(&editor, &input, "| A | B |\n| :--- | ---: |\n| x\\|y | **d** |");
    editor.edit(&mut input, |i| i.select_all());
    editor.insert_table(&mut input);
    assert_eq!(input.selected_text(), "Column 1");
    assert_document(&editor, &input, "| Column 1 | Column 2 |\n| --- | --- |\n|  |  |");
}

#[test]
fn one_ime_composition_is_one_undo_step_with_source_preserved_across_mode_changes() {
    let original = "__A📐__ and &amp; more\r\n\r\n> **second**";
    let (mut editor, mut input) = visual(original);
    editor.edit(&mut input, |i| i.select(1, 2));
    for (continuing, value) in [(false, "n"), (true, "ni"), (true, "に"), (true, "日")] {
        let end = input.selection.1;
        editor.compose(continuing);
        editor.edit(&mut input, |i| i.insert(Some(1..end), value));
    }
    assert_document(&editor, &input, "**A日** and &amp; more\r\n\r\n> **second**");
    editor.switch(&mut input, false);
    editor.edit(&mut input, |i| i.undo(false));
    assert_eq!(input.value, original);
    assert_eq!(input.selected_text(), "📐");
    editor.switch(&mut input, true);
    editor.edit(&mut input, |i| i.undo(true));
    assert_document(&editor, &input, "**A日** and &amp; more\r\n\r\n> **second**");
}

#[test]
fn multiline_paste_balances_markers_and_keeps_fences_and_crlf() {
    let original = "a `multi\r\nline` end\r\n\r\n```js\r\nexample()\r\n```";
    let (mut editor, mut input) = visual(original);
    assert_eq!(input.value, "a multi\nline end\n\nexample()");
    editor.edit(&mut input, |i| i.insert_separate(Some(0..0), "測試\nΩ"));
    assert_document(&editor, &input, "測試\r\nΩa `multi`\r\n`line` end\r\n\r\n```js\r\nexample()\r\n```");
    editor.edit(&mut input, |i| i.undo(false));
    assert_document(&editor, &input, original);
}

#[test]
fn multiline_paste_into_a_table_keeps_one_header_and_edits_the_same_column() {
    let (mut editor, mut input) = visual("| h | n |\r\n| :- | -: |\r\n| c | d |\r\n");
    editor.edit(&mut input, |i| i.insert_separate(Some(2..2), "一\n二"));
    assert_document(&editor, &input, "| h | 一 |\r\n| :- | -: |\r\n|  | 二n |\r\n| c | d |\r\n");
    assert_eq!(input.selection, (6, 6));
    editor.edit(&mut input, |i| i.undo(false));
    assert_document(&editor, &input, "| h | n |\r\n| :- | -: |\r\n| c | d |\r\n");
}

#[test]
fn mode_switch_never_selects_a_link_destination_list_marker_or_partial_entity() {
    for (source, selection, expected) in [
        ("[go](https://example.org/path)path", (6, 2), "path"),
        ("1. 123", (0, 1), "1"),
        ("a&#97;b", (1, 2), "&#97;"),
    ] {
        let (mut editor, mut input) = visual(source);
        editor.edit(&mut input, |i| i.select(selection.0, selection.1));
        editor.switch(&mut input, false);
        assert_eq!(input.selected_text(), expected);
        assert_eq!(input.selected_range().start, source.rfind(expected).unwrap());
        editor.switch(&mut input, true);
        assert_eq!(input.selection, selection);
    }
}
