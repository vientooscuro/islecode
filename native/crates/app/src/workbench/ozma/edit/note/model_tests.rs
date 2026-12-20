use super::{
    document::{BlockEdit, Document, Kind, Link, Mark},
    editor::{Editor, Structure},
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
        url: "https://example.org/a(b)".into(),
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

#[test]
fn deleting_at_fence_boundaries_keeps_both_delimiters_and_the_visible_selection() {
    for (source, caret, motion, expected) in [
        ("```rs\nx\n```\n\n**after**", 1, Motion::Right, "```rs\nx\n```\n**after**"),
        ("**before**\r\n\r\n~~~rs\r\nx\r\n~~~", 8, Motion::Left, "**before**\r\n~~~rs\r\nx\r\n~~~"),
        ("```rs\nx\ny\n```", 1, Motion::Right, "```rs\nxy\n```"),
        ("```rs\nx\n```\n**after**", 1, Motion::Right, "```rs\nx\n```\n**after**"),
        ("**before**\n```rs\nx\n```", 7, Motion::Left, "**before**\n```rs\nx\n```"),
        ("```rs\nx\n```\n~~~js\ny\n~~~", 1, Motion::Right, "```rs\nx\n```\n~~~js\ny\n~~~"),
    ] {
        let (mut editor, mut input) = visual(source);
        editor.edit(&mut input, |i| i.select(caret, caret));
        let changed = editor.edit(&mut input, |i| i.delete(motion));
        assert_eq!(changed, source != expected);
        assert_document(&editor, &input, expected);
        if changed {
            editor.edit(&mut input, |i| i.undo(false));
            assert_document(&editor, &input, source);
        }
        assert_eq!(input.selection, (caret, caret));
    }
}

#[test]
fn table_formatting_closes_each_mark_before_the_cell_boundary() {
    let source = "| A | B |\n| --- | --- |\n| c | d |";
    for (mark, delimiter) in [(Mark::Bold, "**"), (Mark::Italic, "*"), (Mark::Strike, "~~"), (Mark::Code, "`")] {
        let (mut editor, mut input) = visual(source);
        editor.edit(&mut input, |i| i.select(7, 4));
        editor.toggle(&mut input, mark);
        let edited = format!("| A | B |\n| --- | --- |\n| {delimiter}c{delimiter} | {delimiter}d{delimiter} |");
        assert_document(&editor, &input, &edited);
        for doc in [editor.document().unwrap(), &Document::parse(&edited)] {
            assert!(doc.marks(&(4..5)).has(mark));
            assert!(!doc.marks(&(5..6)).has(mark));
            assert!(doc.marks(&(6..7)).has(mark));
        }
        editor.toggle(&mut input, mark);
        assert_document(&editor, &input, source);
    }
}

#[test]
fn table_projection_uses_visible_cell_text_even_when_it_repeats_the_link_target() {
    for source in [
        "| [go](https://example.org/path)path | X |\n| --- | --- |",
        "| A | B |\n| --- | --- |\n| [go](https://example.org/path)path | X |",
    ] {
        let (mut editor, mut input) = visual(source);
        let start = input.value.find("path").unwrap();
        editor.edit(&mut input, |i| i.select(start, start + 4));
        editor.switch(&mut input, false);
        assert_eq!(input.selected_text(), "path");
        assert_eq!(input.selected_range().start, source.rfind("path").unwrap());
        editor.switch(&mut input, true);
        assert_eq!(input.selection, (start, start + 4));
    }
}

#[test]
fn deleting_spaces_beside_emphasis_changes_only_the_conflicting_underscores() {
    for (source, range, expected) in [
        ("A _word_ B and _keep_", 1..2, "A*word* B and _keep_"),
        ("A __word__ B and __keep__", 6..7, "A **word**B and __keep__"),
    ] {
        let (mut editor, mut input) = visual(source);
        editor.edit(&mut input, |i| i.insert(Some(range), ""));
        assert_document(&editor, &input, expected);
    }
}

#[test]
fn pasted_blocks_do_not_replace_table_cells_or_code_fences() {
    let source = "| A | B |\n| --- | --- |\n| x | y |";
    let (mut editor, mut input) = visual(source);
    editor.edit(&mut input, |i| i.select(4, 4));
    editor.paste(&mut input, &Document::parse("# Title"));
    assert_document(&editor, &input, "| A | B |\n| --- | --- |\n| Titlex | y |");
    editor.edit(&mut input, |i| i.undo(false));
    editor.paste(&mut input, &Document::parse("# One\nTwo"));
    assert_document(&editor, &input, "| A | B |\n| --- | --- |\n| One |  |\n| Twox | y |");

    let (mut editor, mut input) = visual("```rs\nx\n```");
    editor.paste(&mut input, &Document::parse("# Title"));
    assert_document(&editor, &input, "```rs\nTitlex\n```");
}

#[test]
fn fenced_clipboard_content_cannot_leave_a_stray_delimiter_in_a_paragraph() {
    let (mut editor, mut input) = visual("ab");
    editor.edit(&mut input, |i| i.select(1, 1));
    editor.paste(&mut input, &Document::parse("```js\ncode\n```"));
    assert_document(&editor, &input, "a\n```js\ncode\n```\nb");
    editor.edit(&mut input, |i| i.undo(false));
    assert_document(&editor, &input, "ab");
}

#[test]
fn pasted_inline_code_does_not_add_a_column_for_a_literal_pipe() {
    let (mut editor, mut input) = visual("| A | B |\n| --- | --- |\n| c | d |");
    editor.edit(&mut input, |i| i.select(4, 5));
    editor.paste(&mut input, &Document::parse("`x|y`"));
    assert_document(&editor, &input, "| A | B |\n| --- | --- |\n| `x\\|y` | d |");
}

#[test]
fn structure_code_uses_a_longer_fence_and_unwraps_the_whole_current_block() {
    let source = "before\r\n\r\n**let**\r\n\\`\\`\\`\r\n\r\n__after__";
    let (mut editor, mut input) = visual(source);
    editor.edit(&mut input, |i| i.select(15, 8));
    assert!(editor.structure(&mut input, Structure::CodeBlock));
    let wrapped = "before\r\n\r\n````\r\nlet\r\n```\r\n````\r\n\r\n__after__";
    assert_document(&editor, &input, wrapped);
    assert_eq!(input.selection, (15, 8));
    editor.edit(&mut input, |i| i.undo(false));
    assert_document(&editor, &input, source);
    assert_eq!(input.selection, (15, 8));
    editor.edit(&mut input, |i| i.undo(true));
    assert_document(&editor, &input, wrapped);
    editor.edit(&mut input, |i| i.select(13, 13));
    assert!(editor.structure(&mut input, Structure::CodeBlock));
    assert_document(&editor, &input, "before\r\n\r\nlet\r\n\\`\\`\\`\r\n\r\n__after__");
    assert_eq!(input.selection, (13, 13));
}

#[test]
fn structure_rule_splits_an_ordinary_paragraph_and_places_the_caret_after_the_rule() {
    let source = "ab\n\n__after__";
    let (mut editor, mut input) = visual(source);
    editor.edit(&mut input, |i| i.select(1, 1));
    assert!(editor.structure(&mut input, Structure::Rule));
    assert_document(&editor, &input, "a\n***\nb\n\n__after__");
    assert_eq!(input.selection, (3, 3));
    let doc = editor.document().unwrap();
    assert_eq!(doc.lines[1].block.kind, Kind::Rule);
    assert_eq!(doc.lines[doc.position(3).0].block.kind, Kind::Paragraph);
    editor.edit(&mut input, |i| i.undo(false));
    assert_document(&editor, &input, source);
    assert_eq!(input.selection, (1, 1));
}

#[test]
fn structure_clear_removes_selected_marks_and_heading_but_keeps_neighboring_style() {
    let source = "## **Hello** _there_";
    let (mut editor, mut input) = visual(source);
    editor.edit(&mut input, |i| i.select(5, 0));
    assert!(editor.structure(&mut input, Structure::Clear));
    assert_document(&editor, &input, "Hello _there_");
    assert_eq!(input.selection, (5, 0));
    assert!(!editor.structure(&mut input, Structure::Clear));
    editor.edit(&mut input, |i| i.undo(false));
    assert_document(&editor, &input, source);
    let (mut editor, mut input) = visual("| A | B |\n| --- | --- |\n| **c** | _d_ |");
    editor.edit(&mut input, |i| i.select(4, 4));
    assert!(editor.structure(&mut input, Structure::Clear));
    assert_document(&editor, &input, "| A | B |\n| --- | --- |\n| c | _d_ |");
}

#[test]
fn structure_table_rows_preserve_header_alignment_and_tab_destination() {
    let source = "| A | B |\n| :--- | ---: |\n| c | d |";
    let (mut editor, mut input) = visual(source);
    editor.edit(&mut input, |i| i.select(7, 6));
    assert!(editor.document().unwrap().last_table_cell(&input.selected_range()));
    assert!(editor.structure(&mut input, Structure::RowBelow));
    assert_document(&editor, &input, "| A | B |\n| :--- | ---: |\n| c | d |\n|  |  |");
    assert_eq!(input.selection, (8, 8));
    assert!(!editor.document().unwrap().last_table_cell(&input.selected_range()));
    editor.edit(&mut input, |i| i.undo(false));
    assert_document(&editor, &input, source);
    assert_eq!(input.selection, (7, 6));
    editor.edit(&mut input, |i| i.select(0, 0));
    assert!(editor.structure(&mut input, Structure::RowAbove));
    assert_document(&editor, &input, "|  |  |\n| :--- | ---: |\n| A | B |\n| c | d |");
    assert!(editor.structure(&mut input, Structure::DeleteRow));
    assert_document(&editor, &input, source);
    assert!(editor.structure(&mut input, Structure::DeleteRow));
    assert_document(&editor, &input, "| c | d |\n| :--- | ---: |");
    assert!(!editor.structure(&mut input, Structure::DeleteRow));
    editor.edit(&mut input, |i| i.undo(false));
    assert_document(&editor, &input, source);
}

#[test]
fn structure_table_columns_keep_neighbors_and_alignment_in_one_undo_step() {
    let source = "before\r\n\r\n| A | B |\r\n| :--- | ---: |\r\n| **α** | [β](https://example.org) |\r\n\r\n_after_";
    let (mut editor, mut input) = visual(source);
    for (command, caret) in [(Structure::ColumnBefore, 14), (Structure::ColumnAfter, 12)] {
        editor.edit(&mut input, |i| i.select(caret, caret));
        assert!(editor.structure(&mut input, command));
        assert_document(
            &editor,
            &input,
            "before\r\n\r\n| A |  | B |\r\n| :--- | --- | ---: |\r\n| **α** |  | [β](https://example.org) |\r\n\r\n_after_",
        );
        assert_eq!(input.selection, (15, 15));
        editor.edit(&mut input, |i| i.undo(false));
        assert_document(&editor, &input, source);
        assert_eq!(input.selection, (caret, caret));
    }
    editor.edit(&mut input, |i| i.select(14, 14));
    assert!(editor.structure(&mut input, Structure::DeleteColumn));
    assert_document(&editor, &input, "before\r\n\r\n| A |\r\n| :--- |\r\n| **α** |\r\n\r\n_after_");
    assert!(!editor.structure(&mut input, Structure::DeleteColumn));
    assert!(editor.structure(&mut input, Structure::DeleteTable));
    assert_document(&editor, &input, "before\r\n\r\n_after_");
    editor.edit(&mut input, |i| i.undo(false));
    editor.edit(&mut input, |i| i.undo(false));
    assert_document(&editor, &input, source);
}

#[test]
fn structure_rejects_ambiguous_changes_without_consuming_undo_or_redo() {
    let source = "| A | B |\n| --- | --- |\n| c | d |";
    let (mut editor, mut input) = visual(source);
    editor.edit(&mut input, |i| i.select(4, 7));
    assert!(!editor.structure(&mut input, Structure::DeleteColumn));
    assert!(!editor.structure(&mut input, Structure::CodeBlock));
    assert!(!editor.structure(&mut input, Structure::Rule));
    assert!(editor.structure(&mut input, Structure::DeleteTable));
    assert_document(&editor, &input, "");
    assert!(!editor.structure(&mut input, Structure::DeleteTable));
    editor.edit(&mut input, |i| i.undo(false));
    assert_document(&editor, &input, source);
    assert_eq!(input.selection, (4, 7));
    editor.switch(&mut input, false);
    assert!(!editor.structure(&mut input, Structure::DeleteTable));
    editor.edit(&mut input, |i| i.undo(true));
    assert_eq!(input.value, "");
}

#[test]
fn inserted_closing_fence_widens_the_pair_without_losing_language_or_later_paragraphs() {
    let original = "~~~rs\r\nx\r\n~~~\r\n\r\n**after**";
    let (mut editor, mut input) = visual(original);
    editor.edit(&mut input, |i| i.insert_separate(Some(1..1), "\n~~~\ny"));
    assert_document(&editor, &input, "~~~~rs\r\nx\r\n~~~\r\ny\r\n~~~~\r\n\r\n**after**");
    editor.edit(&mut input, |i| i.undo(false));
    assert_document(&editor, &input, original);
    let (mut editor, mut input) = visual("");
    assert!(editor.structure(&mut input, Structure::CodeBlock));
    for _ in 0..3 {
        editor.edit(&mut input, |i| i.insert(None, "`"));
    }
    assert_document(&editor, &input, "````\n```\n````");
}

#[test]
fn clearing_code_keeps_visible_indentation_without_reopening_as_indented_code() {
    let (mut editor, mut input) = visual("```\n    first\n\tsecond\n```");
    assert!(editor.structure(&mut input, Structure::Clear));
    assert_eq!(input.value, "    first\n\tsecond");
    let parsed = Document::parse(editor.markdown());
    assert_eq!(parsed.text(), input.value);
    assert!(parsed.lines.iter().all(|l| l.block.kind == Kind::Paragraph));
}

#[test]
fn removing_a_table_reuses_the_paragraph_already_between_blocks() {
    for (source, expected) in [
        ("a\n\n| A |\n| --- |\n| x |\n\nb", "a\n\nb"),
        ("a\n\n| A |\n| --- |\n| x |", "a\n"),
        ("a\n| A |\n| --- |\n| x |\n\nb", "a\n\nb"),
    ] {
        let (mut editor, mut input) = visual(source);
        let cell = input.value.find('x').unwrap();
        editor.edit(&mut input, |i| i.select(cell, cell));
        assert!(editor.structure(&mut input, Structure::DeleteTable));
        assert_document(&editor, &input, expected);
        assert_eq!(input.selection, (2, 2));
        editor.edit(&mut input, |i| i.undo(false));
        assert_document(&editor, &input, source);
    }
}

#[test]
fn rule_after_line_selection_cannot_strip_the_next_heading() {
    let (mut editor, mut input) = visual("a\n# Keep");
    editor.edit(&mut input, |i| i.select(0, 2));
    assert!(editor.structure(&mut input, Structure::Rule));
    assert_document(&editor, &input, "a\n***\n\n# Keep");
    assert_eq!(input.selection, (3, 3));
    assert_eq!(editor.document().unwrap().position(input.selection.1), (2, 0));
}

#[test]
fn unwrapping_code_keeps_table_examples_as_literal_paragraphs() {
    let (mut editor, mut input) = visual("```md\n| A | B |\n| --- | --- |\n| c | d |\n```");
    assert!(editor.structure(&mut input, Structure::CodeBlock));
    let reopened = Document::parse(editor.markdown());
    assert_eq!(reopened.text(), input.value);
    assert!(reopened.lines.iter().all(|line| line.block.kind == Kind::Paragraph));
}

#[test]
fn empty_image_caption_and_stale_async_paste_keep_the_markdown_intact() {
    let (mut editor, mut input) = visual("![](https://example.org/plan.png)\n\nNext");
    assert_eq!(input.value, "Image\n\nNext");
    input.select(0, 0);
    let at_start = editor.paste_target(&input);
    input.select(7, 7);
    assert!(!at_start(&editor, &input));
    let before = editor.paste_target(&input);
    editor.edit(&mut input, |i| i.insert(None, "The "));
    input.select(7, 7);
    assert!(!before(&editor, &input));
    assert_document(&editor, &input, "![](https://example.org/plan.png)\n\nThe Next");
}

#[test]
fn large_notes_track_dirty_and_undo_without_serializing_untouched_images() {
    let original = format!("![Photo](data:image/png;base64,{})\n\nPlan", "a".repeat(50000));
    let (mut editor, mut input) = visual(&original);
    assert!(!editor.differs_from_initial(&original));
    editor.edit(&mut input, |i| i.select(i.len(), i.len()));
    editor.edit(&mut input, |i| i.insert(None, "s"));
    assert!(editor.differs_from_initial(&original));
    assert_eq!(editor.markdown(), format!("{original}s"));
    editor.edit(&mut input, |i| i.undo(false));
    assert!(!editor.differs_from_initial(&original));
    assert_eq!(editor.markdown(), original);
    let at = input.len();
    editor.edit(&mut input, |i| i.insert_separate(Some(at - 1..at), "y"));
    assert!(editor.differs_from_initial(&original));
    editor.switch(&mut input, false);
    assert_eq!(input.value, format!("{}y", &original[..original.len() - 1]));
}
