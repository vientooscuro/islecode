use super::*;
use crate::git_log::tests::TestRepository;

fn history(test: &TestRepository, path: &str, text: &str, selection: Range<usize>) -> Result<Vec<Revision>, GitError> {
    load(&Repository::new(test.runner()), &RepoPath::new(path), crate::editor::split_lines(text).0, selection, "utf8", &AbortHandle::new_pair().0)
}

#[test]
fn follow_a_literal_path_through_renames_offsets_and_unsaved_edits() {
    let test = TestRepository::new("block-renamed");
    let path = "src/[x] file";
    let original = test.commit("src/old", "head\r\none\r\ntwo\r\ntail\r\n", "Initial");
    test.git(&["mv", "--", "src/old", path]);
    let rename = test.commit_staged("Move the file");
    let shifted = test.commit(path, "prefix\nhead\none\ntwo\nother\n", "Outside");
    let changed = test.commit(path, "prefix\nhead\none!\nmore\ntwo\nother\n", "Change\n\nBody");
    test.commit("src/x file", "unrelated\n", "Different file");
    let rows = history(&test, path, "local\nprefix\nhead\nunsaved\nmore\ntwo\nother\n", 3..6).unwrap();
    assert_eq!(rows.iter().map(|row| row.id).collect::<Vec<_>>(), [None, Some(changed), Some(shifted), Some(rename), Some(original)]);
    assert_eq!(rows.iter().map(|row| row.start).collect::<Vec<_>>(), [3, 2, 2, 1, 1]);
    assert_eq!(&*rows[0].lines, ["unsaved", "more", "two"]);
    assert_eq!(&*rows[1].lines, ["one!", "more", "two"]);
    assert_eq!(&*rows[2].lines, ["one", "two"]);
    assert!(Arc::ptr_eq(&rows[2].lines, &rows[3].lines));
    assert!(Arc::ptr_eq(&rows[3].lines, &rows[4].lines));
    assert_eq!(rows[1].subject, "Change");
    assert_eq!(rows[1].message, "Change\n\nBody");
    assert_eq!(rows[1].author, "Ann Author");
    assert!(rows[1].time > rows[2].time);
}

#[test]
fn an_inserted_block_has_no_predecessor_even_if_an_older_version_contains_the_same_text() {
    let test = TestRepository::new("block-added");
    test.commit("file", "a\nblock\nb\n", "Original");
    test.commit("file", "a\nb\n", "Remove");
    test.commit("file", "a\nblock\nb\n", "Insert");
    let rows = history(&test, "file", "a\nblock\nb\n", 1..2).unwrap();
    assert_eq!(rows.len(), 4);
    assert_eq!(&*rows[1].lines, ["block"]);
    assert!(rows[2].lines.is_empty() && rows[3].lines.is_empty());
    assert!(history(&test, "untracked", "a\n", 0..1).unwrap().is_empty());
}

#[test]
fn merges_compare_to_the_first_parent_without_interleaving_sibling_versions() {
    let test = TestRepository::new("block-merge");
    let initial = test.commit("file", "header\none\ntwo\nthree\nfour\nfive\ntail\n", "Initial");
    test.git(&["checkout", "-q", "-b", "topic"]);
    test.commit("file", "header\nchanged\ntwo\nthree\nfour\nfive\ntail\n", "Topic");
    test.git(&["checkout", "-q", "main"]);
    let main = test.commit("file", "header\none\ntwo\nthree\nfour\nfive\nlast\n", "Main");
    test.git(&["merge", "--no-ff", "-m", "Merge", "topic"]);
    let rows = history(&test, "file", &test.read("file"), 1..2).unwrap();
    assert_eq!(rows.iter().map(|row| row.id).collect::<Vec<_>>(), [None, Some(test.head()), Some(main), Some(initial)]);
    assert_eq!(&*rows[1].lines, ["changed"]);
    assert_eq!(&*rows[2].lines, ["one"]);
}

#[test]
fn touching_deletions_are_outside_the_block_but_internal_deletions_are_included() {
    let old = crate::editor::split_lines("head\nbefore\nfirst\nmiddle\nsecond\nafter\ntail").0;
    let new = crate::editor::split_lines("head\n  first\nsec ond\ntail").0;
    assert_eq!(previous_range(&old, &new, 1..3).unwrap(), 2..5);
    assert_eq!(previous_range(&old, &new, 1..2).unwrap(), 2..3);
    assert_eq!(previous_range(&old, &new, 2..3).unwrap(), 4..5);
}

#[test]
fn a_final_cursor_line_is_not_a_predecessor_but_an_empty_line_is() {
    let lines = |text| crate::editor::split_lines(text).0;
    for newer in ["a\nb", "a\n\n"] {
        assert!(previous_range(&lines("a\n"), &lines(newer), 1..2).unwrap().is_empty());
    }
    assert_eq!(previous_range(&lines("a\n\n"), &lines("a\nb"), 1..2).unwrap(), 1..2);
}

#[test]
fn an_adjacent_line_rewritten_in_the_same_commit_stays_outside_the_selection() {
    let old = crate::editor::split_lines("head\nleft=1\nright=1\n").0;
    let new = crate::editor::split_lines("head\nleft=2\nright=2\n").0;
    assert_eq!(previous_range(&old, &new, 2..3).unwrap(), 2..3);
    assert_eq!(previous_range(&old, &new, 1..2).unwrap(), 1..2);
}

#[test]
fn reject_oversized_line_counts_before_allocating_one_string_per_line() {
    assert_eq!(decode(&vec![b'\n'; MAX_LINES], "utf8").unwrap_err().message, TOO_LARGE);
}

#[test]
fn cancellation_precedes_spawning_git() {
    let repository = Repository::new(crate::git_command::GitRunner::new("nonexistent", "", Arc::default()));
    let cancel = AbortHandle::new_pair().0;
    cancel.abort();
    let error = load(&repository, &RepoPath::new("file"), vec!["line".into()], 0..1, "utf8", &cancel).unwrap_err();
    assert_eq!(error.message, "git canceled.");
}
