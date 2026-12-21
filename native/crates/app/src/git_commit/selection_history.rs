//! The Islands History for Selection window. Follow the file like extensions/git/src/git.ts logFile, then
//! walk the selected block back through the snapshots like IntelliJ's VcsSelectionHistoryDialog.BlockLoader.
//! All positions are zero-based, all ranges half-open. Run on the background executor only.

use std::collections::HashMap;
use std::fmt::Write;
use std::ops::Range;
use std::sync::Arc;

use files::encoding;
use futures::future::AbortHandle;

use super::{GitCommand, GitError, RepoPath, Repository, SHOWN_BYTES, refused};
use crate::git_log::Oid;

#[cfg(test)]
mod tests;

const MAX_LINES: usize = 300_000;
const TOO_LARGE: &str = "A file revision is too large to compare.";

/// Check the buffer before taking a snapshot, even when large file optimizations are disabled.
pub fn fits(lines: &[String]) -> bool {
    lines.len() <= MAX_LINES && lines.iter().map(String::len).sum::<usize>() <= SHOWN_BYTES
}

#[derive(Debug)]
pub struct Revision {
    /// None for the editor snapshot, including unsaved edits.
    pub id: Option<Oid>,
    pub time: i64,
    pub author: String,
    pub subject: String,
    pub message: String,
    pub start: usize,
    /// Empty in revisions before the block appeared.
    pub lines: Arc<[String]>,
}

/// File revisions, newest first. The filter compares the blocks, not their positions or the entire files.
pub fn load(repository: &Repository, path: &RepoPath, mut lines: Vec<String>, mut selection: Range<usize>, encoding: &str, cancel: &AbortHandle) -> Result<Vec<Revision>, GitError> {
    let path = std::str::from_utf8(&path.0).map_err(|_| refused("The file's name is not UTF-8."))?;
    if path.split('/').any(|part| matches!(part, "" | "." | "..")) || selection.is_empty() || selection.end > lines.len() {
        return Err(refused("Select lines in a file inside the repository."));
    }
    if !fits(&lines) {
        return Err(refused(TOO_LARGE));
    }
    let reader = Reader { repository, cancel };
    let (mut revisions, blobs) = reader.log(path)?;
    if revisions.is_empty() {
        return Ok(revisions);
    }
    let mut block = Arc::<[String]>::from(&lines[selection.clone()]);
    revisions.insert(0, Revision { id: None, time: 0, author: String::new(), subject: "Local Changes".into(), message: String::new(), start: selection.start, lines: block.clone() });
    let mut retained = 0;
    reader.blobs(&blobs, |index, content| {
        let older = decode(content, encoding)?;
        selection = previous_range(&older, &lines, selection.clone())?;
        let fragment = &older[selection.clone()];
        if fragment != block.as_ref() {
            retained += std::mem::size_of_val(fragment) + fragment.iter().map(String::len).sum::<usize>();
            if retained > crate::git_command::OUTPUT_LIMIT {
                return Err(refused("The selection history is too large. Select fewer lines."));
            }
            block = Arc::from(fragment);
        }
        let revision = &mut revisions[index + 1];
        revision.start = selection.start;
        revision.lines = block.clone();
        lines = older;
        Ok(!selection.is_empty())
    })?;
    Ok(revisions)
}

fn decode(content: &[u8], encoding: &str) -> Result<Vec<String>, GitError> {
    let detected = encoding::detect(content);
    if detected.seems_binary {
        return Err(refused("Binary file revisions cannot be compared."));
    }
    let text = encoding::decode(content, detected.encoding.unwrap_or(encoding));
    // Even a small blob of only newlines would allocate a String per byte.
    let mut breaks = text.match_indices(['\r', '\n']).filter(|(offset, _)| !text[*offset..].starts_with("\r\n"));
    if text.len() > SHOWN_BYTES || (text.len() >= MAX_LINES && breaks.nth(MAX_LINES - 1).is_some()) {
        return Err(refused(TOO_LARGE));
    }
    Ok(crate::editor::split_lines(&text).0)
}

struct Reader<'a> {
    repository: &'a Repository,
    cancel: &'a AbortHandle,
}

impl Reader<'_> {
    fn query(&self, arguments: &[&str]) -> GitCommand {
        let mut command = GitCommand::query(arguments.iter().copied()).env("GIT_LITERAL_PATHSPECS", "1").env("GIT_NO_LAZY_FETCH", "1").limit(SHOWN_BYTES);
        command.cancel = Some(self.cancel.clone());
        command
    }

    fn log(&self, path: &str) -> Result<(Vec<Revision>, Vec<Oid>), GitError> {
        // A normal --follow walk may omit the merge and put unrelated siblings next to each other.
        let log = self.query(&[
            "log", "--follow", "--first-parent", "--diff-merges=first-parent", "--root", "--raw", "--no-abbrev", "-z",
            "--no-color", "--no-show-signature", "--no-ext-diff", "--no-textconv", "--encoding=UTF-8", "--format=%H%x00%at%x00%an%x00%s%x00%B", "--", path,
        ]);
        match self.repository.run(&log) {
            Err(error) if error.message.contains("does not have any commits yet") => Ok((Vec::new(), Vec::new())),
            Err(error) => Err(error),
            Ok(output) => parse_log(&output, path.as_bytes()),
        }
    }

    /// One size query bounds each batch by bytes. Stop at the first empty predecessor.
    fn blobs(&self, ids: &[Oid], mut visit: impl FnMut(usize, &[u8]) -> Result<bool, GitError>) -> Result<(), GitError> {
        const HEADER: &[u8] = b"blob\n";
        // Only validated object names reach stdin. Paths with newlines need no quoting here.
        let input = |ids: &[Oid]| {
            let mut names = String::new();
            for id in ids {
                writeln!(names, "{id}").unwrap();
            }
            names
        };
        let sizes = self.repository.text(&self.query(&["cat-file", "--batch-check=%(objectsize)"]).input(input(ids)))?;
        let sizes: Vec<usize> = sizes.lines().map(|size| size.parse().map_err(|_| refused("A file revision is missing from this repository."))).collect::<Result<_, _>>()?;
        if sizes.len() != ids.len() {
            return Err(invalid_log());
        }
        let mut first = 0;
        while first < ids.len() {
            let mut end = first;
            let mut bytes = 0;
            while end < ids.len() && sizes[end] <= SHOWN_BYTES - bytes {
                bytes += sizes[end];
                end += 1;
            }
            if first == end {
                return Err(refused(TOO_LARGE));
            }
            let limit = bytes + (end - first) * (HEADER.len() + 1);
            let batch = self.query(&["cat-file", "--batch=%(objecttype)"]).input(input(&ids[first..end])).limit(limit);
            let output = self.repository.run(&batch)?;
            let mut rest = output.as_slice();
            for (index, &size) in sizes.iter().enumerate().take(end).skip(first) {
                if self.cancel.is_aborted() {
                    return Err(refused("Git history canceled."));
                }
                let (content, tail) = rest.strip_prefix(HEADER).and_then(|bytes| bytes.split_at_checked(size)).ok_or_else(invalid_log)?;
                rest = tail.strip_prefix(b"\n").ok_or_else(invalid_log)?;
                if !visit(index, content)? {
                    return Ok(());
                }
            }
            first = end;
        }
        Ok(())
    }
}

fn invalid_log() -> GitError {
    refused("Cannot read the file's revision history.")
}

/// --raw -z has one record per file revision, two path fields for a rename. Never parse a filename as a header.
fn parse_log<'a>(output: &'a [u8], mut path: &'a [u8]) -> Result<(Vec<Revision>, Vec<Oid>), GitError> {
    let mut fields = output.split(|byte| *byte == 0);
    let mut field = || fields.next().ok_or_else(invalid_log);
    let oid = |bytes: &[u8]| std::str::from_utf8(bytes).ok().and_then(Oid::parse).ok_or_else(invalid_log);
    let mut revisions = Vec::new();
    let mut blobs = Vec::new();
    loop {
        let hash = field()?;
        if hash.is_empty() {
            break;
        }
        let id = oid(hash)?;
        let time = std::str::from_utf8(field()?).ok().and_then(|s| s.parse().ok()).ok_or_else(invalid_log)?;
        let author = String::from_utf8_lossy(field()?).into_owned();
        let subject = String::from_utf8_lossy(field()?).into_owned();
        let message = String::from_utf8_lossy(field()?).trim_end_matches(['\n', '\r']).to_owned();
        let mut raw = field()?.split(|byte| *byte == b' ');
        let mode = raw.nth(1).ok_or_else(invalid_log)?;
        let blob = raw.nth(1).ok_or_else(invalid_log)?;
        let status = *raw.next().and_then(|status| status.first()).ok_or_else(invalid_log)?;
        let before = field()?;
        let after = if matches!(status, b'R' | b'C') { field()? } else { before };
        if after != path {
            return Err(invalid_log());
        }
        if status == b'D' {
            break;
        }
        if !mode.starts_with(b"100") {
            return Err(refused("Only regular text files have a selection history."));
        }
        revisions.push(Revision { id: Some(id), time, author, subject, message, start: 0, lines: Arc::default() });
        blobs.push(oid(blob)?);
        if status == b'A' {
            break;
        }
        path = before;
    }
    Ok((revisions, blobs))
}

/// Match lines ignoring whitespace for position tracking. Keep the exact text for the diff and Changes Only.
fn previous_range(older: &[String], newer: &[String], block: Range<usize>) -> Result<Range<usize>, GitError> {
    // The editor has one extra cursor position after the final newline. It cannot be a
    // previous version of a newly appended line. Earlier blank lines are real lines.
    fn file_lines(lines: &[String]) -> &[String] {
        match lines.split_last() {
            Some((last, rest)) if last.is_empty() => rest,
            _ => lines,
        }
    }
    let (older, newer) = (file_lines(older), file_lines(newer));
    if block.is_empty() || older.is_empty() {
        return Ok(0..0);
    }
    // Most commits only change lines on one side of the block.
    let prefix = older.iter().zip(newer).take_while(|(left, right)| left == right).count();
    if prefix >= block.end {
        return Ok(block);
    }
    let suffix = older[prefix..].iter().rev().zip(newer[prefix..].iter().rev()).take_while(|(left, right)| left == right).count();
    if newer.len() - suffix <= block.start {
        let start = older.len() - (newer.len() - block.start);
        return Ok(start..start + block.len());
    }
    let mut ids = HashMap::new();
    let [old, new] = [&older[prefix..older.len() - suffix], &newer[prefix..newer.len() - suffix]].map(|lines| {
        lines.iter().map(|line| {
            let id = ids.len() as u32;
            *ids.entry(line.chars().filter(|c| !c.is_whitespace()).collect::<String>()).or_insert(id)
        }).collect::<Vec<_>>()
    });
    let changes = diff::sequence_diff(&old, &new, &diff::Timeout::new(1000)).ok_or_else(|| refused("Comparing file revisions took too long."))?;
    // Keep touching deletions out. Preserve offsets inside a line-for-line rewrite, otherwise
    // include the overlapping replacement because there is no finer correspondence.
    let boundary = |line: usize, start: bool| {
        let mut mapped = line;
        for (old, new) in &changes {
            if line < prefix + new.start || (line == prefix + new.start && !start) {
                break;
            }
            if line < prefix + new.end {
                if old.len() == new.len() {
                    return old.start + (line - new.start);
                }
                return prefix + if start { old.start } else { old.end };
            }
            mapped = old.end + (line - new.end);
        }
        mapped
    };
    Ok(boundary(block.start, true)..boundary(block.end, false))
}
