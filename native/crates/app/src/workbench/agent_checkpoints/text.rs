//! What a turn changed as one bounded patch, for another agent to read.
use super::{DiffFile, TurnRef, turn_diff};
use crate::{secret_text::mask, workbench::agent_tree::{FILE_LIMIT, private_path}};
use diff::{DiffAlgorithm, DiffOptions, LineRange, LineRangeMapping, compute_diff};
use std::path::{Path, PathBuf};

/// The lines around a change, as many as `git diff` shows.
const CONTEXT: usize = 3;
/// A longer line, as minified files have, is cut.
const LINE: usize = 400;
/// The names of files that did not fit.
const NAMES: usize = 20;
/// The least room a file gets while there is any, so a large one before it does not hide it.
const SHARE: usize = 2048;
const OPTIONS: DiffOptions = DiffOptions {
    algorithm: DiffAlgorithm::Advanced,
    ignore_trim_whitespace: false,
    max_computation_time_ms: 300,
    compute_moves: false,
    extend_to_subwords: false,
};

/// The changes of `turn` in about `limit` bytes, without private files and secrets of a known form. It says what it
/// leaves out. Runs Git, so never on the main thread.
pub(in crate::workbench) fn turn_text(program: &str, turn: &TurnRef, limit: usize) -> Result<String, String> {
    // An empty root keeps the paths relative.
    let (_, files, count) = turn_diff(program, turn, Path::new(""))?;
    Ok(patch(files, count, limit))
}

struct Patch {
    text: String,
    /// Where the present file has to end.
    until: usize,
    full: bool,
}

impl Patch {
    fn line(&mut self, sign: &str, line: &str) {
        let cut = line.floor_char_boundary(LINE.min(line.len()));
        if self.full || self.text.len() + sign.len() + cut + 4 > self.until {
            self.full = true;
            return;
        }
        self.text.push_str(sign);
        self.text.push_str(&line[..cut]);
        if cut < line.len() {
            self.text.push('…');
        }
        self.text.push('\n');
    }

    fn hunks(&mut self, old: &[String], new: &[String]) -> bool {
        let changes = if old.is_empty() || new.is_empty() {
            vec![LineRangeMapping::new(LineRange::new(1, old.len() + 1), LineRange::new(1, new.len() + 1))]
        } else {
            compute_diff(old, new, OPTIONS).changes
        };
        for group in changes.chunk_by(|a, b| b.original.start.saturating_sub(a.original.end) <= 2 * CONTEXT) {
            let (first, last) = (&group[0], &group[group.len() - 1]);
            let before = CONTEXT.min(first.original.start - 1).min(first.modified.start - 1);
            let after = CONTEXT.min((old.len() + 1).saturating_sub(last.original.end));
            let (from, to) = (first.original.start - before, last.original.end + after);
            let (new_from, new_to) = (first.modified.start - before, last.modified.end + after);
            self.line(&format!("@@ -{from},{} +{new_from},{} @@", to - from, new_to - new_from), "");
            let mut at = from;
            for change in group {
                lines(old, at, change.original.start).for_each(|line| self.line(" ", line));
                lines(old, change.original.start, change.original.end).for_each(|line| self.line("-", line));
                lines(new, change.modified.start, change.modified.end).for_each(|line| self.line("+", line));
                at = change.original.end;
            }
            lines(old, at, to).for_each(|line| self.line(" ", line));
            if self.full {
                break;
            }
        }
        !changes.is_empty()
    }
}

/// The lines `[from, to)`, counted from one.
fn lines(all: &[String], from: usize, to: usize) -> impl Iterator<Item = &String> {
    all.get(from - 1..(to - 1).min(all.len())).unwrap_or_default().iter()
}

fn patch(files: Vec<DiffFile>, count: usize, limit: usize) -> String {
    let mut patch = Patch { text: String::new(), until: 0, full: false };
    let mut unread = count.saturating_sub(files.len());
    let (mut private, mut names) = (0, Vec::new());
    let mut remaining = files.len();
    for file in files {
        let share = limit.saturating_sub(patch.text.len()) / remaining;
        remaining -= 1;
        let path = |side: &Option<(PathBuf, String, Option<String>)>| side.as_ref().map(|(path, ..)| path.clone());
        let (old, new) = (path(&file.old), path(&file.new));
        let Some(name) = new.as_ref().or(old.as_ref()).map(|path| path.display().to_string()) else { continue };
        if old.iter().chain(&new).any(|path| private_path(path)) {
            private += 1;
            continue;
        }
        patch.until = (patch.text.len() + share.max(SHARE)).min(limit);
        // A name and one line of the change.
        if patch.until < patch.text.len() + 2 * name.len() + 64 {
            if names.len() < NAMES { names.push(name) } else { unread += 1 }
            continue;
        }
        patch.full = false;
        let side = |path: &Option<PathBuf>, prefix: &str| path.as_ref().map_or_else(|| "/dev/null".into(), |path| format!("{prefix}/{}", path.display()));
        patch.text.push_str(&format!("--- {}\n+++ {}\n", side(&old, "a"), side(&new, "b")));
        let binary = [&file.old, &file.new].into_iter().flatten().any(|(.., content)| content.is_none());
        let text = |side: Option<(PathBuf, String, Option<String>)>| side.and_then(|(.., content)| content).unwrap_or_default();
        let (before, after) = (text(file.old), text(file.new));
        if binary {
            patch.text.push_str("[A binary file]\n");
        } else if before.len().max(after.len()) > FILE_LIMIT {
            patch.text.push_str("[Too large to compare]\n");
        } else {
            // Masked before it is cut into lines: a key takes several, and a part of a secret has no known form.
            let split = |text: &str| mask(text).lines().map(str::to_owned).collect::<Vec<_>>();
            let (old_lines, new_lines) = (split(&before), split(&after));
            let changed = !(old_lines.is_empty() && new_lines.is_empty()) && patch.hunks(&old_lines, &new_lines);
            if !changed && before != after {
                patch.text.push_str("[Only line ends or masked secrets differ]\n");
            } else if patch.full {
                patch.text.push_str(&format!("[The rest of {name} is left out]\n"));
            }
        }
    }
    let plural = |count: usize| if count == 1 { "" } else { "s" };
    if private > 0 {
        patch.text.push_str(&format!("[{private} hidden or private file{} left out]\n", plural(private)));
    }
    if !names.is_empty() {
        patch.text.push_str(&format!("[Changed too, left out for their size: {}]\n", names.join(", ")));
    }
    if unread > 0 {
        patch.text.push_str(&format!("[{unread} more changed file{} left out]\n", plural(unread)));
    }
    patch.text
}

#[cfg(test)]
mod tests {
    use super::*;

    type Side<'a> = Option<(&'a str, Option<&'a str>)>;

    fn file(old: Side, new: Side) -> DiffFile {
        let side = |side: Side| side.map(|(path, content)| (PathBuf::from(path), "id".to_owned(), content.map(str::to_owned)));
        DiffFile { old: side(old), new: side(new) }
    }

    fn numbered(range: std::ops::Range<usize>, changed: &[usize]) -> String {
        range.map(|n| if changed.contains(&n) { format!("new {n}\n") } else { format!("line {n}\n") }).collect()
    }

    #[test]
    fn an_edit_shows_with_the_lines_around_it() {
        let (old, new) = (numbered(1..40, &[]), numbered(1..40, &[2, 8, 30]));
        let text = patch(vec![file(Some(("a.rs", Some(&old))), Some(("b.rs", Some(&new))))], 1, 10_000);
        assert!(text.starts_with("--- a/a.rs\n+++ b/b.rs\n@@ -1,11 +1,11 @@\n line 1\n-line 2\n+new 2\n line 3\n"), "{text}");
        assert!(text.contains("\n@@ -27,7 +27,7 @@\n line 27\n line 28\n line 29\n-line 30\n+new 30\n line 31\n"), "{text}");
        assert!(text.ends_with(" line 33\n") && !text.contains("line 15"));
    }

    #[test]
    fn new_deleted_binary_and_rewritten_files_say_what_they_are() {
        let files = vec![
            file(None, Some(("new.rs", Some("a\n```\nb\n")))),
            file(Some(("old.rs", Some("gone\n"))), None),
            file(None, Some(("empty.rs", Some("")))),
            file(Some(("a.png", None)), Some(("a.png", None))),
            file(Some(("ends.rs", Some("a\r\nb\r\n"))), Some(("ends.rs", Some("a\nb\n")))),
            file(Some(("crlf.rs", Some("a\r\nb\r\n"))), Some(("crlf.rs", Some("a\r\nc\r\n")))),
        ];
        assert_eq!(
            patch(files, 6, 10_000),
            "--- /dev/null\n+++ b/new.rs\n@@ -1,0 +1,3 @@\n+a\n+```\n+b\n--- a/old.rs\n+++ /dev/null\n@@ -1,1 +1,0 @@\n-gone\n--- /dev/null\n+++ b/empty.rs\n--- a/a.png\n+++ b/a.png\n[A binary file]\n--- a/ends.rs\n+++ b/ends.rs\n[Only line ends or masked secrets differ]\n--- a/crlf.rs\n+++ b/crlf.rs\n@@ -1,2 +1,2 @@\n a\n-b\n+c\n"
        );
    }

    #[test]
    fn private_files_and_secrets_stay_out() {
        let hidden = "0123456789abcdefghij";
        let (old, new) = ("let a = 1;\n".to_owned(), format!("let a = 2;\nlet token = \"{hidden}\";\n-----BEGIN PRIVATE KEY-----\n{hidden}\n-----END PRIVATE KEY-----\n"));
        let files = vec![file(None, Some(("app/.env", Some("A=1")))), file(None, Some(("keys/server.pem", Some("x")))), file(Some(("a.rs", Some(&old))), Some(("a.rs", Some(&new))))];
        let text = patch(files, 3, 10_000);
        assert!(text.contains("+let a = 2;") && text.contains("[2 hidden or private files left out]"), "{text}");
        assert!(!text.contains(hidden) && !text.contains(".env") && !text.contains("server.pem"), "{text}");
    }

    #[test]
    fn large_changes_are_cut_and_named() {
        let (large, long) = ("я".repeat(30) + "\n", "ж".repeat(5000));
        let mut files = vec![file(None, Some(("large.rs", Some(&large.repeat(4000))))), file(None, Some(("small.rs", Some("tiny\n"))))];
        files.push(file(None, Some(("minified.js", Some(&long)))));
        files.push(file(None, Some(("huge.txt", Some(&"a\n".repeat(FILE_LIMIT))))));
        let text = patch(files, 9, 12_000);
        assert!(text.len() < 12_500, "{}", text.len());
        for part in ["[The rest of large.rs is left out]", "+tiny\n", "ж…\n", "+++ b/huge.txt\n[Too large to compare]", "[5 more changed files left out]"] {
            assert!(text.contains(part), "{part}: {text}");
        }
        let many: Vec<_> = (0..90).map(|n| format!("dir/file {n}.rs")).collect();
        let text = patch(many.iter().map(|name| file(None, Some((name, Some(&large.repeat(100)))))).collect(), 90, 6000);
        assert!(text.len() < 8000 && text.contains("[Changed too, left out for their size: dir/file ") && text.contains("more changed files left out]"), "{text}");
    }
}
