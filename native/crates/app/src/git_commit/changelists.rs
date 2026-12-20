//! IntelliJ's changelists: named groups of the changed files of one repository. git knows nothing of them, so the
//! workspace storage keeps them. New changes go to the active list.

use std::collections::HashMap;

use serde_json::{Value, json};

use super::{Change, RepoPath};

pub const DEFAULT_CHANGELIST: &str = "Changes";

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Changelist {
    pub name: String,
    /// What the commit message of the list starts with.
    pub comment: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Changelists {
    /// Never empty.
    lists: Vec<Changelist>,
    active: usize,
    files: HashMap<RepoPath, usize>,
}

impl Default for Changelists {
    fn default() -> Self {
        Changelists { lists: vec![Changelist { name: DEFAULT_CHANGELIST.to_owned(), comment: String::new() }], active: 0, files: HashMap::new() }
    }
}

impl Changelists {
    pub fn lists(&self) -> &[Changelist] {
        &self.lists
    }

    pub fn active(&self) -> usize {
        self.active
    }

    pub fn list_of(&self, path: &RepoPath) -> usize {
        self.files.get(path).copied().unwrap_or(self.active)
    }

    /// The files that changed since the last status join the active list, a renamed one stays in its own, and the ones
    /// without a change leave.
    pub fn follow(&mut self, changes: &[Change]) {
        let active = self.active;
        let before = std::mem::take(&mut self.files);
        let list = |path: &RepoPath| before.get(path).copied();
        self.files = changes.iter().filter(|change| change.kind.tracked()).map(|change| (change.path.clone(), list(&change.path).or_else(|| list(change.original.as_ref()?)).unwrap_or(active))).collect();
    }

    /// The list of a trimmed name that is not empty and not taken; gives its index.
    pub fn create(&mut self, name: &str, comment: &str) -> Option<usize> {
        let name = self.free_name(name, None)?;
        self.lists.push(Changelist { name, comment: comment.to_owned() });
        Some(self.lists.len() - 1)
    }

    pub fn edit(&mut self, index: usize, name: &str, comment: &str) -> bool {
        let Some(name) = self.free_name(name, Some(index)).filter(|_| index < self.lists.len()) else { return false };
        self.lists[index] = Changelist { name, comment: comment.to_owned() };
        true
    }

    fn free_name(&self, name: &str, own: Option<usize>) -> Option<String> {
        let name = name.trim();
        let taken = self.lists.iter().enumerate().any(|(index, list)| Some(index) != own && list.name == name);
        (!name.is_empty() && !taken).then(|| name.to_owned())
    }

    /// Its files go to the active list, or to the first one left when it was the active one. The last list stays.
    pub fn delete(&mut self, index: usize) -> bool {
        if self.lists.len() < 2 || index >= self.lists.len() {
            return false;
        }
        self.lists.remove(index);
        let shifted = |list: usize| if list > index { list - 1 } else { list };
        self.active = if self.active == index { 0 } else { shifted(self.active) };
        let active = self.active;
        for list in self.files.values_mut() {
            *list = if *list == index { active } else { shifted(*list) };
        }
        true
    }

    pub fn set_active(&mut self, index: usize) {
        if index < self.lists.len() {
            self.active = index;
        }
    }

    pub fn move_files<'a>(&mut self, paths: impl IntoIterator<Item = &'a RepoPath>, index: usize) {
        if index < self.lists.len() {
            self.files.extend(paths.into_iter().map(|path| (path.clone(), index)));
        }
    }

    pub fn to_value(&self) -> Value {
        let mut files: Vec<Vec<&str>> = vec![Vec::new(); self.lists.len()];
        for (path, list) in &self.files {
            files[*list].extend(std::str::from_utf8(&path.0));
        }
        files.iter_mut().for_each(|files| files.sort_unstable());
        let lists: Vec<Value> = self.lists.iter().zip(files).map(|(list, files)| json!({ "name": list.name, "comment": list.comment, "files": files })).collect();
        json!({ "active": self.active, "lists": lists })
    }

    /// The default list alone when the value is not one of `to_value`.
    pub fn from_value(value: &Value) -> Self {
        let Some(stored) = value["lists"].as_array().filter(|lists| !lists.is_empty()) else { return Self::default() };
        let mut lists = Vec::new();
        let mut files = HashMap::new();
        for (index, list) in stored.iter().enumerate() {
            let Some(name) = list["name"].as_str() else { return Self::default() };
            lists.push(Changelist { name: name.to_owned(), comment: list["comment"].as_str().unwrap_or_default().to_owned() });
            files.extend(list["files"].as_array().into_iter().flatten().filter_map(|path| Some((RepoPath::new(path.as_str()?), index))));
        }
        let active = value["active"].as_u64().map_or(0, |active| active as usize).min(lists.len() - 1);
        Changelists { lists, active, files }
    }
}
