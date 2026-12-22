//! What a restore does to each file of a turn. The turn's end says what the agent left, the present snapshot what
//! happened since: an untouched file goes back, later edits are merged or keep the file as it is.
use super::store::{Change, Entry, Snapshot, Store, Turn, changed};
use crate::{
    editor::{split_lines, uri_value},
    workbench::{editor_view::diff_gutter::block_edit, rename::range_value},
};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    fs,
    path::{Path, PathBuf},
};

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub(super) enum State {
    /// The file is as the turn left it.
    Unchanged,
    /// Changed since, in other lines.
    Merges,
    /// Gone since: the restore would bring it back.
    Gone,
    /// Changed since in a way that a restore would lose.
    Changed,
    /// Something else is in the way.
    Blocked(&'static str),
}

impl State {
    pub fn restores(self) -> bool {
        matches!(self, State::Unchanged | State::Merges | State::Gone)
    }
}

/// The file after the restore; `text` is None where the file goes.
#[derive(Clone, Debug)]
pub(super) struct Target {
    pub path: String,
    pub state: State,
    pub now: Option<Entry>,
    pub before: Option<Entry>,
    /// The bytes on the disk now and after the restore.
    pub old: Option<Vec<u8>>,
    pub new: Option<Vec<u8>>,
    pub executable: bool,
}

impl Target {
    fn link(&self) -> bool {
        [&self.now, &self.before].into_iter().flatten().any(Entry::link)
    }

    /// What the restore does, for the list.
    pub fn label(&self) -> &'static str {
        match (self.state, &self.now, &self.before) {
            (State::Blocked(reason), ..) => reason,
            (State::Changed, Some(_), None) => "Created by the Turn, Edited Since",
            (State::Changed, Some(_), Some(_)) => "Edited Since in the Same Place",
            (State::Changed, None, _) => "Deleted Since",
            (State::Merges, ..) => "Edited Since, Later Edits Stay",
            (State::Gone, ..) => "Deleted Since, Will Be Created Again",
            (State::Unchanged, _, None) => "Created by the Turn, Will Be Deleted",
            (State::Unchanged, None, Some(_)) => "Deleted by the Turn, Will Be Created Again",
            (State::Unchanged, ..) => "Will Go Back",
        }
    }
}

#[derive(Clone, Debug)]
pub(super) struct Plan {
    pub root: PathBuf,
    pub now: Snapshot,
    pub targets: Vec<Target>,
    /// Files that are as before the turn already.
    pub done: usize,
}

/// Why `path` cannot be written, if so. A folder on the way must be one: a link could lead out of the working tree.
fn blocked(root: &Path, path: &str) -> Option<&'static str> {
    let relative = Path::new(path);
    let plain = relative.components().all(|part| matches!(part, std::path::Component::Normal(name) if !name.eq_ignore_ascii_case(".git")));
    if !plain {
        return Some("Not a Path Inside the Folder");
    }
    let mut folder = root.to_owned();
    for part in relative.parent().into_iter().flat_map(Path::iter) {
        folder.push(part);
        match folder.symlink_metadata() {
            Ok(meta) if meta.is_dir() => {}
            Ok(_) => return Some("Its Folder Is a File or a Link Now"),
            Err(_) => break,
        }
    }
    root.join(relative).symlink_metadata().is_ok_and(|meta| meta.is_dir()).then_some("A Folder Took Its Place")
}

/// Text that an editor gives back byte for byte.
pub(super) fn editable(bytes: &[u8]) -> Option<&str> {
    let text = std::str::from_utf8(bytes).ok().filter(|text| !text.contains('\0') && !text.starts_with('\u{feff}'))?;
    let (lines, eol) = split_lines(text);
    (lines.join(eol.unwrap_or("\n")) == text).then_some(text)
}

pub(super) fn plan(store: &Store, turn: &Turn, now: &Snapshot) -> Result<Plan, String> {
    let after = turn.after.as_ref().unwrap_or(now);
    let changes = changed(store.changes(&turn.before.tree, &after.tree, false)?, &[&turn.before, after, now]);
    let later: HashMap<String, Change> = store.changes(&after.tree, &now.tree, false)?.into_iter().map(|change| (change.path.clone(), change)).collect();
    let mut done = 0;
    let mut targets = Vec::new();
    let mut wanted: Vec<(Entry, String)> = Vec::new();
    let mut bases = HashMap::new();
    for change in changes {
        let present = later.get(&change.path).map_or(&change.after, |later| &later.after).clone();
        if present == change.before {
            done += 1;
            continue;
        }
        let state = match (blocked(&store.root, &change.path), &present) {
            (Some(reason), _) => State::Blocked(reason),
            (None, present) if *present == change.after => State::Unchanged,
            (None, None) => State::Gone,
            // Whether the edits merge shows once the contents are read.
            (None, Some(_)) if change.before.is_some() && change.after.is_some() => State::Merges,
            (None, Some(_)) => State::Changed,
        };
        // A mode changed since stays.
        let mode = present.as_ref().filter(|present| change.after.as_ref().is_some_and(|after| after.mode != present.mode)).or(change.before.as_ref());
        let executable = mode.is_some_and(Entry::executable);
        wanted.extend([&change.before, &present].into_iter().flatten().map(|entry| (entry.clone(), change.path.clone())));
        if state == State::Merges && let Some(base) = change.after {
            wanted.push((base.clone(), change.path.clone()));
            bases.insert(change.path.clone(), base);
        }
        targets.push(Target { path: change.path, state, now: present, before: change.before, old: None, new: None, executable });
    }
    let entries: Vec<(&Entry, &str)> = wanted.iter().map(|(entry, path)| (entry, path.as_str())).collect();
    let contents = if entries.is_empty() { HashMap::new() } else { store.contents(&entries, true)? };
    for target in &mut targets {
        let read = |entry: &Entry| contents.get(&(entry.id.clone(), target.path.clone())).cloned();
        (target.old, target.new) = (target.now.as_ref().and_then(read), target.before.as_ref().and_then(read));
        let missing = (target.now.is_some() && target.old.is_none()) || (target.before.is_some() && target.new.is_none());
        if missing && target.state.restores() {
            target.state = State::Blocked("Too Large to Restore Here");
        }
        if target.state == State::Merges {
            let base = bases.get(&target.path).and_then(read);
            let text = |bytes: &Option<Vec<u8>>| bytes.as_deref().is_some_and(|bytes| editable(bytes).is_some());
            let merged = match (&target.old, &base, &target.new) {
                (Some(ours), Some(base), Some(theirs)) if !target.link() && text(&target.old) && text(&target.new) => store.merge(ours, base, theirs)?,
                _ => None,
            };
            match merged {
                Some(merged) => target.new = Some(merged),
                None => target.state = State::Changed,
            }
        }
    }
    targets.sort_by(|a, b| a.state.cmp(&b.state).then_with(|| a.path.cmp(&b.path)));
    Ok(Plan { root: store.root.clone(), now: now.clone(), targets, done })
}

/// How a file is written. The first three go through the workspace edit service.
#[derive(Clone, Debug, PartialEq)]
pub(super) enum Step {
    Delete,
    Create,
    Edit,
    /// A binary file, a link, or text that an editor would change: straight to the disk.
    Direct,
}

pub(super) fn step(target: &Target) -> Step {
    let text = |bytes: &Option<Vec<u8>>| bytes.as_deref().is_some_and(|bytes| editable(bytes).is_some());
    match (&target.old, &target.new) {
        _ if target.link() => Step::Direct,
        (_, None) => Step::Delete,
        (None, Some(_)) => Step::Create,
        _ if text(&target.old) && text(&target.new) => Step::Edit,
        _ => Step::Direct,
    }
}

/// The text edits that turn `old` into `new`, hunk by hunk, so that marks and folds outside of them stay.
pub(super) fn text_edits(path: &Path, version: u32, old: &str, new: &str) -> Vec<Value> {
    let ((lines, old_eol), (new_lines, new_eol)) = (split_lines(old), split_lines(new));
    let eol = new_eol.or(old_eol).unwrap_or("\n");
    let diff = diff::compute_diff(&lines, &new_lines, diff::DiffOptions { max_computation_time_ms: 1000, ..Default::default() });
    let resource = uri_value("file", path);
    let edit = |range: Value, text: String| json!({ "resource": resource, "versionId": version, "textEdit": { "range": range, "text": text, "eol": u8::from(eol == "\r\n") } });
    let mut edits: Vec<Value> = diff
        .changes
        .into_iter()
        .map(|change| {
            let (start, end, text) = block_edit(&lines, change.original, &new_lines[change.modified.start - 1..change.modified.end - 1], eol);
            edit(range_value(&lines, start, end), text)
        })
        .collect();
    if edits.is_empty() {
        // Only the line ends differ.
        edits.push(edit(json!({ "startLineNumber": 1, "startColumn": 1, "endLineNumber": 1, "endColumn": 1 }), String::new()));
    }
    edits
}

fn set_executable(path: &Path, executable: bool) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = path.symlink_metadata()?.permissions().mode();
        // Whoever reads the file may run it, as git does.
        let wanted = if executable { mode | ((mode & 0o444) >> 2) } else { mode & !0o111 };
        if wanted != mode {
            fs::set_permissions(path, fs::Permissions::from_mode(wanted))?;
        }
    }
    #[cfg(not(unix))]
    let _ = (path, executable);
    Ok(())
}

/// Writes what the edit service cannot, and the executable bits of all.
pub(super) fn finish(root: &Path, targets: &[Target], direct: &[bool]) -> Result<(), String> {
    for (target, direct) in targets.iter().zip(direct) {
        let path = root.join(&target.path);
        let failed = |error: std::io::Error| format!("{}: {error}", target.path);
        if *direct {
            if let Some(reason) = blocked(root, &target.path) {
                return Err(format!("{}: {reason}", target.path));
            }
            write(&path, target).map_err(failed)?;
        }
        if target.new.is_some() && !target.before.as_ref().is_some_and(Entry::link) {
            set_executable(&path, target.executable).map_err(failed)?;
        }
    }
    Ok(())
}

/// Beside the file and over it in one step, so that no reader sees a half and a link is replaced, not followed.
fn write(path: &Path, target: &Target) -> std::io::Result<()> {
    let Some(bytes) = &target.new else { return fs::remove_file(path) };
    let folder = path.parent().unwrap_or(path);
    fs::create_dir_all(folder)?;
    let temporary = folder.join(format!(".islecode-{}", super::store::nonce()));
    let written = (|| {
        if target.before.as_ref().is_some_and(Entry::link) {
            #[cfg(unix)]
            std::os::unix::fs::symlink(<std::ffi::OsStr as std::os::unix::ffi::OsStrExt>::from_bytes(bytes), &temporary)?;
            #[cfg(not(unix))]
            return Err(std::io::Error::other("links are not restored on this platform"));
        } else {
            fs::write(&temporary, bytes)?;
            if let Ok(meta) = path.symlink_metadata() && meta.is_file() {
                fs::set_permissions(&temporary, meta.permissions())?;
            }
        }
        fs::rename(&temporary, path)
    })();
    if written.is_err() {
        let _ = fs::remove_file(&temporary);
    }
    written
}
