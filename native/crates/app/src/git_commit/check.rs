//! What a check before a commit or a push has to cover: the lines a tree adds to its parents, the commits that leave.

use std::io::Read;
use std::path::Path;

use super::{CommitRequest, GitCommand, GitError, Operation, PushRequest, PushTags, RepoPath, Repository, SHOWN_BYTES, Status, io_error};

/// More commits than this are not checked, and the caller says so.
pub const CHECKED_COMMITS: usize = 2000;

impl Repository {
    /// The parents the commit will have, or the empty tree: an amended commit replaces HEAD, so what HEAD adds counts too.
    pub(super) fn bases(&self, request: &CommitRequest, status: &Status, git_dir: &Path, base: String) -> Result<Vec<String>, GitError> {
        if request.amend {
            let parents = self.text(&GitCommand::query(["rev-parse", "HEAD^@"]))?;
            if parents.is_empty() {
                return Ok(vec![self.text(&GitCommand::query(["hash-object", "-w", "-t", "tree", "--stdin"]))?]);
            }
            return Ok(parents.lines().map(str::to_owned).collect());
        }
        let mut bases = vec![base];
        if status.operation == Some(Operation::Merge) {
            let merged = std::fs::read_to_string(git_dir.join("MERGE_HEAD")).map_err(io_error("The merged commit cannot be read"))?;
            bases.extend(merged.lines().map(str::to_owned));
        }
        Ok(bases)
    }

    /// The commits a push sends, newest first, and whether there are more than `CHECKED_COMMITS`.
    pub fn leaving(&self, request: &PushRequest) -> Result<(Vec<String>, bool), GitError> {
        let remote = format!("--remotes={}", request.target.remote);
        let known = request.target.known.map(|known| known.to_string());
        let list = |arguments: &[&str]| self.text(&GitCommand::query(["rev-list", &format!("--max-count={}", CHECKED_COMMITS + 1)].iter().chain(arguments).copied()));
        let mut commits = list(&[&request.head, "--not", known.as_ref().unwrap_or(&remote)])?;
        if request.tags == PushTags::All {
            let mut tagged = vec!["--tags", "--not", &request.head, &remote];
            tagged.extend(known.as_deref());
            commits = format!("{commits}\n{}", list(&tagged)?);
        }
        let mut commits: Vec<String> = commits.lines().filter(|line| !line.is_empty()).map(str::to_owned).collect();
        let more = commits.len() > CHECKED_COMMITS;
        commits.truncate(CHECKED_COMMITS);
        Ok((commits, more))
    }

    /// Where line `line` (from 1) of `path` in the tree or commit `object` is on disk: the nearest line with the same
    /// text, as the file can have changes that are not in the commit. `None` when it is gone.
    pub fn line_on_disk(&self, object: &str, path: &RepoPath, line: usize) -> Option<usize> {
        let object = format!("{object}:{}", std::str::from_utf8(&path.0).ok()?);
        let committed = self.run(&GitCommand::query(["cat-file", "blob", &object]).limit(SHOWN_BYTES)).ok()?;
        let file = path.on_disk(self.root());
        if !std::fs::symlink_metadata(&file).ok()?.is_file() {
            return None;
        }
        let mut disk = Vec::new();
        std::fs::File::open(file).ok()?.take(SHOWN_BYTES as u64).read_to_end(&mut disk).ok()?;
        let wanted = committed.split(|byte| *byte == b'\n').nth(line.checked_sub(1)?)?.trim_ascii_end();
        let found = disk.split(|byte| *byte == b'\n').enumerate().filter(|(_, text)| text.trim_ascii_end() == wanted);
        found.map(|(at, _)| at + 1).min_by_key(|at| at.abs_diff(line))
    }
}
