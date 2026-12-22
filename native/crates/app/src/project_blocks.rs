//! The Islands project tree's blocks below the project, after IntelliJ IDEA's Project view: External Libraries and
//! Scratches and Consoles. Their files are outside the workspace, so they are kept apart from `explorer::FileTree`; a
//! folder is listed on the background executor when it first opens, and the rows are flattened only after a change.

use std::cmp::Ordering;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::rc::Rc;

use crate::external_libraries::Library;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Block {
    Libraries,
    Scratches,
}

/// A row: a block with an empty path, else a file or folder under it.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct Key {
    pub block: Block,
    pub path: PathBuf,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    Block,
    Library,
    Folder,
    File,
    /// "No Libraries Found" and "No Scratch Files": no target of a click or of the focus.
    Note,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Row {
    pub key: Key,
    pub name: String,
    pub depth: usize,
    pub kind: Kind,
    pub expanded: bool,
}

impl Row {
    pub fn expandable(&self) -> bool {
        matches!(self.kind, Kind::Block | Kind::Library | Kind::Folder)
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct Entry {
    pub path: PathBuf,
    pub name: String,
    pub is_dir: bool,
}

/// What a row that opens still needs from the disk.
#[derive(Debug, PartialEq)]
pub enum Need {
    Libraries,
    Folder(PathBuf),
}

pub struct ProjectBlocks {
    libraries: Option<Vec<Library>>,
    /// Where the scratch files are kept.
    pub scratches: PathBuf,
    expanded: HashSet<Key>,
    listings: HashMap<PathBuf, Vec<Entry>>,
    focused: Option<Key>,
    rows: Rc<[Row]>,
}

impl ProjectBlocks {
    pub fn new(scratches: PathBuf) -> Self {
        let mut blocks = ProjectBlocks { libraries: None, scratches, expanded: HashSet::new(), listings: HashMap::new(), focused: None, rows: Rc::new([]) };
        blocks.flatten();
        blocks
    }

    pub fn rows(&self) -> &Rc<[Row]> {
        &self.rows
    }

    pub fn focused_index(&self) -> Option<usize> {
        let focused = self.focused.as_ref()?;
        self.rows.iter().position(|row| row.key == *focused && row.kind != Kind::Note)
    }

    pub fn focus(&mut self, key: Option<Key>) {
        self.focused = key;
    }

    /// Opens or closes a row; what an opening one must read. A folder is read again each time it opens, its last
    /// listing shown until then.
    pub fn set_expanded(&mut self, key: &Key, expanded: bool) -> Option<Need> {
        let changed = if expanded { self.expanded.insert(key.clone()) } else { self.expanded.remove(key) };
        if !changed {
            return None;
        }
        self.flatten();
        expanded.then(|| match (key.block, key.path.as_os_str().is_empty()) {
            (Block::Libraries, true) => Need::Libraries,
            (Block::Scratches, true) => Need::Folder(self.scratches.clone()),
            _ => Need::Folder(key.path.clone()),
        })
    }

    /// The folders from the library or the scratches down to the parent of `path`; none when no known block holds it.
    pub fn trail(&self, path: &Path) -> Option<(Block, Vec<PathBuf>)> {
        let library = self.libraries.iter().flatten().map(|library| library.root.as_path()).filter(|root| path.starts_with(root)).max_by_key(|root| root.components().count());
        let (block, root) = match library {
            Some(root) => (Block::Libraries, root),
            None => (Block::Scratches, Some(self.scratches.as_path()).filter(|root| path.starts_with(root))?),
        };
        let mut trail: Vec<PathBuf> = path.parent()?.ancestors().take_while(|folder| folder.starts_with(root)).map(Path::to_path_buf).collect();
        trail.reverse();
        Some((block, trail))
    }

    pub fn has_libraries(&self) -> bool {
        self.libraries.is_some()
    }

    pub fn collapse_all(&mut self) {
        self.expanded.clear();
        if let Some(focused) = &mut self.focused {
            focused.path = PathBuf::new();
        }
        self.flatten();
    }

    pub fn set_libraries(&mut self, libraries: Vec<Library>) {
        self.libraries = Some(libraries);
        self.flatten();
    }

    pub fn set_listing(&mut self, folder: PathBuf, entries: Vec<Entry>) {
        self.listings.insert(folder, entries);
        self.flatten();
    }

    /// The workspace changed: its libraries are looked for again when the block next opens.
    pub fn forget_libraries(&mut self) {
        self.libraries = None;
        self.expanded.retain(|key| key.block != Block::Libraries);
        self.flatten();
    }

    fn flatten(&mut self) {
        let mut rows = Vec::with_capacity(self.rows.len().max(2));
        let block = |block, name: &str, rows: &mut Vec<Row>| {
            let key = Key { block, path: PathBuf::new() };
            let expanded = self.expanded.contains(&key);
            rows.push(Row { key, name: name.into(), depth: 1, kind: Kind::Block, expanded });
            expanded
        };
        let note = |block, name: &str| Row { key: Key { block, path: PathBuf::new() }, name: name.into(), depth: 2, kind: Kind::Note, expanded: false };
        if block(Block::Libraries, "External Libraries", &mut rows)
            && let Some(libraries) = &self.libraries
        {
            if libraries.is_empty() {
                rows.push(note(Block::Libraries, "No Libraries Found"));
            }
            for library in libraries {
                let key = Key { block: Block::Libraries, path: library.root.clone() };
                let expanded = self.expanded.contains(&key);
                rows.push(Row { key, name: library.name.clone(), depth: 2, kind: Kind::Library, expanded });
                if expanded {
                    self.push_folder(Block::Libraries, &library.root, 3, &mut rows);
                }
            }
        }
        if block(Block::Scratches, "Scratches and Consoles", &mut rows) {
            self.push_folder(Block::Scratches, &self.scratches, 2, &mut rows);
            if self.listings.get(&self.scratches).is_some_and(Vec::is_empty) {
                rows.push(note(Block::Scratches, "No Scratch Files"));
            }
        }
        self.rows = rows.into();
    }

    fn push_folder(&self, block: Block, folder: &Path, depth: usize, rows: &mut Vec<Row>) {
        for entry in self.listings.get(folder).into_iter().flatten() {
            let key = Key { block, path: entry.path.clone() };
            let expanded = entry.is_dir && self.expanded.contains(&key);
            rows.push(Row { key, name: entry.name.clone(), depth, kind: if entry.is_dir { Kind::Folder } else { Kind::File }, expanded });
            if expanded {
                self.push_folder(block, &entry.path, depth + 1, rows);
            }
        }
    }
}

/// The items of `folder`, folders first; a missing folder is empty. Bytecode caches and Finder's files are left out.
pub fn read_folder(folder: &Path) -> Vec<Entry> {
    let mut entries: Vec<Entry> = std::fs::read_dir(folder)
        .into_iter()
        .flatten()
        .flatten()
        .map(|entry| Entry { is_dir: entry.path().is_dir(), name: entry.file_name().to_string_lossy().into_owned(), path: entry.path() })
        .filter(|entry| !matches!(entry.name.as_str(), "__pycache__" | ".DS_Store"))
        .collect();
    entries.sort_by(|one, other| match other.is_dir.cmp(&one.is_dir) {
        Ordering::Equal => crate::explorer::compare_file_names(&one.name, &other.name),
        order => order,
    });
    entries
}

/// Creates the first free of `scratch.ext`, `scratch_1.ext`, ... as IDEA names them; never replaces a file.
pub fn create_scratch(folder: &Path, extension: &str) -> std::io::Result<PathBuf> {
    std::fs::create_dir_all(folder)?;
    let mut number = 0;
    loop {
        let stem = if number == 0 { "scratch".to_owned() } else { format!("scratch_{number}") };
        let path = folder.join(format!("{stem}{extension}"));
        match std::fs::OpenOptions::new().write(true).create_new(true).open(&path) {
            Ok(_) => return Ok(path),
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => number += 1,
            Err(error) => return Err(error),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn names(blocks: &ProjectBlocks) -> Vec<(usize, &str)> {
        blocks.rows().iter().map(|row| (row.depth, row.name.as_str())).collect()
    }

    fn block(block: Block) -> Key {
        Key { block, path: PathBuf::new() }
    }

    #[test]
    fn the_blocks_open_level_by_level_and_ask_for_what_they_lack() {
        let mut blocks = ProjectBlocks::new("/s".into());
        assert_eq!(names(&blocks), [(1, "External Libraries"), (1, "Scratches and Consoles")]);
        assert_eq!(blocks.set_expanded(&block(Block::Libraries), true), Some(Need::Libraries));
        assert_eq!(blocks.set_expanded(&block(Block::Libraries), true), None, "it is open already");
        blocks.set_libraries(vec![Library { name: "Python 3.12".into(), root: "/lib".into() }]);
        let library = Key { block: Block::Libraries, path: "/lib".into() };
        assert_eq!(blocks.set_expanded(&library, true), Some(Need::Folder("/lib".into())));
        blocks.set_listing("/lib".into(), vec![Entry { path: "/lib/os.py".into(), name: "os.py".into(), is_dir: false }]);
        assert_eq!(names(&blocks), [(1, "External Libraries"), (2, "Python 3.12"), (3, "os.py"), (1, "Scratches and Consoles")]);
        blocks.focus(Some(Key { block: Block::Libraries, path: "/lib/os.py".into() }));
        assert_eq!(blocks.focused_index(), Some(2));
        blocks.collapse_all();
        assert_eq!((blocks.rows().len(), blocks.focused_index()), (2, Some(0)));
    }

    #[test]
    fn a_file_is_found_through_the_deepest_library_that_holds_it() {
        let mut blocks = ProjectBlocks::new("/s".into());
        assert_eq!(blocks.trail(Path::new("/lib/a.py")), None);
        blocks.set_libraries(vec![Library { name: "Python".into(), root: "/lib".into() }, Library { name: "site-packages".into(), root: "/lib/site".into() }]);
        assert_eq!(blocks.trail(Path::new("/lib/site/req/api.py")), Some((Block::Libraries, vec!["/lib/site".into(), "/lib/site/req".into()])));
        assert_eq!(blocks.trail(Path::new("/s/scratch.txt")), Some((Block::Scratches, vec!["/s".into()])));
        assert_eq!(blocks.trail(Path::new("/elsewhere/a.py")), None);
    }

    #[test]
    fn an_empty_block_says_so() {
        let mut blocks = ProjectBlocks::new("/s".into());
        blocks.set_expanded(&block(Block::Libraries), true);
        blocks.set_libraries(Vec::new());
        blocks.set_expanded(&block(Block::Scratches), true);
        blocks.set_listing("/s".into(), Vec::new());
        assert_eq!(names(&blocks), [(1, "External Libraries"), (2, "No Libraries Found"), (1, "Scratches and Consoles"), (2, "No Scratch Files")]);
    }

    #[test]
    fn a_scratch_takes_the_first_free_name_and_folders_list_first() {
        let dir = std::env::temp_dir().join(format!("rscode-scratches-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let name = |path: PathBuf| path.file_name().unwrap().to_string_lossy().into_owned();
        assert_eq!(name(create_scratch(&dir, ".py").unwrap()), "scratch.py");
        assert_eq!(name(create_scratch(&dir, ".py").unwrap()), "scratch_1.py");
        std::fs::create_dir(dir.join("sql")).unwrap();
        std::fs::create_dir(dir.join("__pycache__")).unwrap();
        let listed: Vec<String> = read_folder(&dir).into_iter().map(|entry| entry.name).collect();
        assert_eq!((listed.len(), listed[0].as_str()), (3, "sql"));
        assert_eq!(read_folder(&dir.join("missing")), []);
        std::fs::remove_dir_all(dir).unwrap();
    }
}
