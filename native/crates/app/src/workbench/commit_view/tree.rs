//! The rows of the Commit window's tree: repositories (when there are several), their conflicts, changelists and
//! unversioned files, and the files flat or by folder, each with a three-state checkbox.

use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::Arc;

use crate::git_commit::{Change, Changelists, Kind, LineChange, Part, RepoPath, Repository, Status, one_line};

/// A file of the tree. A path can be there twice: deleted from the index and unversioned on disk.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub(super) struct FileKey {
    pub root: Arc<Path>,
    pub path: RepoPath,
    pub tracked: bool,
}

pub(super) struct RepositoryState {
    pub repository: Repository,
    pub root: Arc<Path>,
    pub status: Status,
    pub lists: Changelists,
}

impl RepositoryState {
    pub fn name(&self) -> String {
        self.root.file_name().unwrap_or_default().to_string_lossy().into_owned()
    }

    pub fn key(&self, change: &Change) -> FileKey {
        FileKey { root: self.root.clone(), path: change.path.clone(), tracked: change.kind.tracked() }
    }

    pub fn change(&self, key: &FileKey) -> Option<&Change> {
        self.status.changes.iter().find(|change| change.path == key.path && change.kind.tracked() == key.tracked)
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub(super) enum Group {
    Conflicts,
    List(String),
    Unversioned,
    Ignored,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub(super) enum RowId {
    Repository(Arc<Path>),
    Group(Arc<Path>, Group),
    Folder(Arc<Path>, Group, String),
    File(FileKey),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Check {
    Off,
    Mixed,
    On,
}

impl Check {
    /// Of several checkboxes as one, `None` without any.
    fn join(checks: impl Iterator<Item = Check>) -> Option<Check> {
        checks.reduce(|all, check| if all == check { all } else { Check::Mixed })
    }
}

pub(super) struct Row {
    pub id: RowId,
    pub depth: usize,
    pub label: String,
    /// Dimmed after the label: the folder of a file, the count of a group.
    pub detail: String,
    pub kind: Option<Kind>,
    /// The active changelist, which new changes join.
    pub active: bool,
    /// `None` for what cannot be committed.
    pub check: Option<Check>,
    /// `None` for a file.
    pub expanded: Option<bool>,
    /// The repository and the changes under the row, or the file's own.
    pub files: (usize, Vec<usize>),
}

/// What the user checked by hand. A change without an entry is checked when it is in the active changelist.
#[derive(Default)]
pub(super) struct Checks {
    files: HashMap<FileKey, bool>,
    pub parts: HashMap<FileKey, Part>,
}

impl Checks {
    pub fn of(&self, repository: &RepositoryState, change: &Change) -> Option<Check> {
        if matches!(change.kind, Kind::Conflict | Kind::Ignored) {
            return None;
        }
        let key = repository.key(change);
        let checked = self.files.get(&key).copied().unwrap_or_else(|| change.kind.tracked() && repository.lists.list_of(&change.path) == repository.lists.active());
        if !checked {
            return Some(Check::Off);
        }
        let part = self.parts.get(&key).and_then(|part| Check::join(part.changes.iter().map(|change| if change.checked { Check::On } else { Check::Off })));
        Some(part.unwrap_or(Check::On))
    }

    /// The whole file, whatever was chosen in it.
    pub fn set(&mut self, key: FileKey, checked: bool) {
        self.parts.remove(&key);
        self.files.insert(key, checked);
    }

    /// One change of a file; the last one off takes the file's check with it, the last one on makes it whole.
    pub fn set_part(&mut self, key: FileKey, part: Part) {
        let checked = part.changes.iter().filter(|change| change.checked).count();
        match checked {
            0 => self.set(key, false),
            all if all == part.changes.len() => self.set(key, true),
            _ => {
                self.files.insert(key.clone(), true);
                self.parts.insert(key, part);
            }
        }
    }

    /// Forgets the files that have no change now.
    pub fn retain(&mut self, keep: impl Fn(&FileKey) -> bool) {
        self.files.retain(|key, _| keep(key));
        self.parts.retain(|key, _| keep(key));
    }
}

/// Carries the checks of a file's changes over to its `new` changes after an edit: what touches an unchecked change
/// stays out, so an edit never puts in what was taken out.
pub(super) fn transfer_checks(old: &[LineChange], new: &mut [LineChange]) {
    let touches = |a: &std::ops::Range<usize>, b: &std::ops::Range<usize>| a.start <= b.end && b.start <= a.end;
    for change in new {
        change.checked = !old.iter().any(|old| !old.checked && touches(&old.original, &change.original));
    }
}

pub(super) struct TreeOptions<'a> {
    pub by_folder: bool,
    pub show_ignored: bool,
    pub collapsed: &'a HashSet<RowId>,
}

pub(super) fn build_rows(repositories: &[RepositoryState], checks: &Checks, options: &TreeOptions) -> Vec<Row> {
    let mut rows = Vec::new();
    for (index, repository) in repositories.iter().enumerate() {
        let mut depth = 0;
        if repositories.len() > 1 {
            let id = RowId::Repository(repository.root.clone());
            let expanded = !options.collapsed.contains(&id);
            let files: Vec<usize> = (0..repository.status.changes.len()).filter(|change| repository.status.changes[*change].kind != Kind::Ignored).collect();
            let detail = repository.status.branch.clone().unwrap_or_else(|| "detached".to_owned());
            rows.push(Row { check: joined(repository, checks, &files), id, depth, label: repository.name(), detail, kind: None, active: false, expanded: Some(expanded), files: (index, files) });
            if !expanded {
                continue;
            }
            depth = 1;
        }
        let mut lists: Vec<Vec<usize>> = vec![Vec::new(); repository.lists.lists().len()];
        let (mut conflicts, mut unversioned, mut ignored) = (Vec::new(), Vec::new(), Vec::new());
        for (at, change) in repository.status.changes.iter().enumerate() {
            match change.kind {
                Kind::Conflict => conflicts.push(at),
                Kind::Unversioned => unversioned.push(at),
                Kind::Ignored => ignored.push(at),
                _ => lists[repository.lists.list_of(&change.path)].push(at),
            }
        }
        let mut group = |group: Group, label: &str, active: bool, files: Vec<usize>| {
            let id = RowId::Group(repository.root.clone(), group.clone());
            let expanded = !options.collapsed.contains(&id);
            let detail = if files.len() == 1 { "1 file".to_owned() } else { format!("{} files", files.len()) };
            let check = joined(repository, checks, &files);
            rows.push(Row { check, id, depth, label: label.to_owned(), detail, kind: None, active, expanded: Some(expanded), files: (index, files.clone()) });
            if expanded {
                let mut folder = FolderRows { repository, index, checks, options, group: &group, rows: &mut rows };
                match options.by_folder {
                    true => folder.push(&files, 0, depth + 1),
                    false => files.iter().for_each(|file| folder.push_file(*file, depth + 1)),
                }
            }
        };
        if !conflicts.is_empty() {
            group(Group::Conflicts, "Merge Conflicts", false, conflicts);
        }
        let several = lists.len() > 1;
        for (at, files) in lists.into_iter().enumerate() {
            if several || !files.is_empty() {
                let name = &repository.lists.lists()[at].name;
                group(Group::List(name.clone()), name, at == repository.lists.active(), files);
            }
        }
        if !unversioned.is_empty() {
            group(Group::Unversioned, "Unversioned Files", false, unversioned);
        }
        if options.show_ignored && !ignored.is_empty() {
            group(Group::Ignored, "Ignored Files", false, ignored);
        }
    }
    rows
}

fn joined(repository: &RepositoryState, checks: &Checks, files: &[usize]) -> Option<Check> {
    Check::join(files.iter().filter_map(|file| checks.of(repository, &repository.status.changes[*file])))
}

struct FolderRows<'a> {
    repository: &'a RepositoryState,
    index: usize,
    checks: &'a Checks,
    options: &'a TreeOptions<'a>,
    group: &'a Group,
    rows: &'a mut Vec<Row>,
}

impl FolderRows<'_> {
    fn push_file(&mut self, file: usize, depth: usize) {
        let change = &self.repository.status.changes[file];
        let detail = match (&change.original, self.options.by_folder) {
            (Some(original), _) => format!("\u{2190} {}", one_line(&original.label())),
            (None, true) => String::new(),
            (None, false) => one_line(&change.path.folder()).into_owned(),
        };
        let id = RowId::File(self.repository.key(change));
        self.rows.push(Row { id, depth, label: one_line(&change.path.name()).into_owned(), detail, kind: Some(change.kind), active: false, check: self.checks.of(self.repository, change), expanded: None, files: (self.index, vec![file]) });
    }

    /// `files`, sorted by path and all under the first `prefix` bytes of their folders: the folders first, one that
    /// only holds another folder joined with it.
    fn push(&mut self, files: &[usize], prefix: usize, depth: usize) {
        let repository = self.repository;
        let folder_of = |file: usize| repository.status.changes[file].path.folder();
        let mut start = 0;
        while start < files.len() {
            let folder = folder_of(files[start]);
            if folder.len() <= prefix {
                start += 1;
                continue;
            }
            let end_of = |from: usize| folder[from..].find('/').map_or(folder.len(), |slash| from + slash);
            let inside = |end: usize| files[start..].iter().take_while(|file| {
                let other = folder_of(**file);
                other.len() >= end && other.as_bytes()[..end] == folder.as_bytes()[..end] && other.as_bytes().get(end).is_none_or(|next| *next == b'/')
            }).count();
            let mut end = end_of(prefix);
            let count = inside(end);
            while end < folder.len() && inside(end_of(end + 1)) == count {
                end = end_of(end + 1);
            }
            let under = &files[start..start + count];
            let id = RowId::Folder(repository.root.clone(), self.group.clone(), folder[..end].to_owned());
            let expanded = !self.options.collapsed.contains(&id);
            let detail = if count == 1 { "1 file".to_owned() } else { format!("{count} files") };
            self.rows.push(Row { check: joined(repository, self.checks, under), id, depth, label: one_line(&folder[prefix..end]).into_owned(), detail, kind: None, active: false, expanded: Some(expanded), files: (self.index, under.to_vec()) });
            if expanded {
                self.push(under, end + 1, depth + 1);
            }
            start += count;
        }
        for file in files.iter().filter(|file| folder_of(**file).len() < prefix.max(1)) {
            self.push_file(*file, depth);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git_command::GitRunner;

    fn repository(changes: &[(&str, Kind)]) -> RepositoryState {
        let mut changes: Vec<Change> = changes.iter().map(|(path, kind)| Change::of_kind(path, *kind)).collect();
        changes.sort_by(|a, b| a.path.cmp(&b.path));
        let mut lists = Changelists::default();
        lists.follow(&changes);
        RepositoryState { repository: Repository::new(GitRunner::new("git", "/w", Arc::default())), root: Path::new("/w").into(), status: Status { changes, ..Status::default() }, lists }
    }

    fn shown(repositories: &[RepositoryState], checks: &Checks, by_folder: bool) -> Vec<String> {
        let collapsed = HashSet::new();
        let rows = build_rows(repositories, checks, &TreeOptions { by_folder, show_ignored: false, collapsed: &collapsed });
        rows.iter().map(|row| format!("{}{}{}", "  ".repeat(row.depth), match row.check { None => "- ", Some(Check::Off) => "o ", Some(Check::Mixed) => "~ ", Some(Check::On) => "x " }, row.label)).collect()
    }

    #[test]
    fn groups_with_their_checks() {
        let repository = repository(&[("b", Kind::Modified), ("a", Kind::Conflict), ("new", Kind::Unversioned), ("out", Kind::Ignored)]);
        let mut checks = Checks::default();
        let all = std::slice::from_ref(&repository);
        assert_eq!(shown(all, &checks, false), ["- Merge Conflicts", "  - a", "x Changes", "  x b", "o Unversioned Files", "  o new"]);
        checks.set(repository.key(&repository.status.changes[1]), false);
        checks.set(repository.key(&repository.status.changes[2]), true);
        assert_eq!(shown(all, &checks, false)[2..], ["o Changes", "  o b", "x Unversioned Files", "  x new"]);
    }

    #[test]
    fn only_the_active_changelist_is_checked() {
        let mut repository = repository(&[("a", Kind::Modified), ("b", Kind::Modified)]);
        let second = repository.lists.create("Second", "").unwrap();
        repository.lists.move_files([&RepoPath::new("b")], second);
        assert_eq!(shown(std::slice::from_ref(&repository), &Checks::default(), false), ["x Changes", "  x a", "o Second", "  o b"]);
    }

    #[test]
    fn folders_come_first_and_join_lone_ones() {
        let repository = repository(&[("src/app/ui/a", Kind::Modified), ("src/app/ui/b", Kind::Modified), ("src/app-x/c", Kind::Modified), ("top", Kind::Modified), ("docs/deep/er/d", Kind::Modified)]);
        let mut checks = Checks::default();
        checks.set(repository.key(repository.status.changes.iter().find(|change| change.path == RepoPath::new("src/app/ui/b")).unwrap()), false);
        assert_eq!(
            shown(std::slice::from_ref(&repository), &checks, true),
            ["~ Changes", "  x docs/deep/er", "    x d", "  ~ src", "    x app-x", "      x c", "    ~ app/ui", "      x a", "      o b", "  x top"]
        );
    }

    #[test]
    fn checks_of_changes() {
        let repository = repository(&[("a", Kind::Modified)]);
        let key = repository.key(&repository.status.changes[0]);
        let part = |checked: [bool; 2]| Part {
            original: Arc::default(),
            modified: Arc::default(),
            changes: vec![LineChange { original: 0..1, modified: 0..1, checked: checked[0] }, LineChange { original: 5..5, modified: 5..6, checked: checked[1] }],
        };
        let mut checks = Checks::default();
        let check = |checks: &Checks| checks.of(&repository, &repository.status.changes[0]);
        checks.set_part(key.clone(), part([true, false]));
        assert_eq!((check(&checks), checks.parts.len()), (Some(Check::Mixed), 1));
        checks.set_part(key.clone(), part([false, false]));
        assert_eq!((check(&checks), checks.parts.len()), (Some(Check::Off), 0));
        checks.set_part(key, part([true, true]));
        assert_eq!((check(&checks), checks.parts.len()), (Some(Check::On), 0));
    }

    #[test]
    fn an_edit_keeps_what_is_taken_out() {
        let change = |original: std::ops::Range<usize>, checked| LineChange { modified: original.clone(), original, checked };
        let old = [change(2..3, false), change(8..8, true)];
        let mut new = [change(0..1, true), change(2..4, true), change(8..9, true), change(12..13, true)];
        transfer_checks(&old, &mut new);
        assert_eq!(new.map(|change| change.checked), [true, false, true, true]);
    }
}
