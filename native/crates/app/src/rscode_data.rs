//! The first start of the macOS app beside an RSCode: the user's settings, keybindings, snippets, profiles and
//! extensions are copied once out of RSCode's data folder, which is only read. Machine state (storage, caches, logs,
//! backups, sockets) and secrets stay there.

use std::ffi::OsStr;
use std::fs::{self, File};
use std::io::ErrorKind;
use std::path::{Component, Path, PathBuf};
use std::sync::Mutex;

use anyhow::Context as _;
use serde_json::{Value, json};
use storage::state::FileStorage;

/// What a profile keeps in files the user writes. `mcp.json` may hold tokens, and `globalStorage` is machine state.
const PROFILE_FILES: [&str; 3] = ["settings.json", "keybindings.json", "tasks.json"];
const COPY_THREADS: usize = 8;

/// Copies `source` to `target` unless `target` exists or there is no `source`; answers whether it did. The copy is
/// made in a folder beside `target` and renamed, so a start that dies halfway leaves nothing that counts as done.
pub fn copy_once(source: &Path, target: &Path) -> anyhow::Result<bool> {
    #[cfg(test)]
    for path in [source, target] {
        assert!(path.starts_with(std::env::temp_dir()), "a test must not touch {}", path.display());
    }
    if target.symlink_metadata().is_ok() || !source.is_dir() {
        return Ok(false);
    }
    let mut name = target.file_name().context("a data folder has a name")?.to_owned();
    name.push(".copying");
    let partial = target.with_file_name(name);
    fs::create_dir_all(&partial)?;
    // Two starts at once (the app and its shell command): the second waits here and finds the first one's copy.
    let lock = File::open(&partial)?;
    lock.lock()?;
    if target.symlink_metadata().is_ok() {
        let _ = fs::remove_dir(&partial);
        return Ok(false);
    }
    let copied = clear(&partial).and_then(|()| Copy::new(source, &partial, target).run()).and_then(|()| Ok(fs::rename(&partial, target)?));
    if copied.is_err() {
        let _ = fs::remove_dir_all(&partial);
    }
    copied.with_context(|| format!("copying {} to {}", source.display(), target.display())).map(|()| true)
}

/// What a start that died halfway left behind.
fn clear(folder: &Path) -> std::io::Result<()> {
    for entry in fs::read_dir(folder)? {
        let entry = entry?;
        if entry.file_type()?.is_dir() { fs::remove_dir_all(entry.path())? } else { fs::remove_file(entry.path())? }
    }
    Ok(())
}

struct Copy<'a> {
    source: &'a Path,
    /// `source` with its links resolved, which stored paths may name instead.
    real_source: PathBuf,
    partial: &'a Path,
    target: &'a Path,
}

impl<'a> Copy<'a> {
    fn new(source: &'a Path, partial: &'a Path, target: &'a Path) -> Self {
        Copy { source, real_source: source.canonicalize().unwrap_or_else(|_| source.to_owned()), partial, target }
    }

    fn run(&self) -> std::io::Result<()> {
        fs::set_permissions(self.partial, fs::metadata(self.source)?.permissions())?;
        self.copy_profile(Path::new("User"))?;
        self.copy_profiles()?;
        self.copy_extensions()
    }

    /// Where `path` of the source folder is in the copy; `None` for a path outside the source folder.
    fn moved(&self, path: &Path) -> Option<PathBuf> {
        self.relative(path).map(|relative| self.target.join(relative))
    }

    fn relative<'p>(&self, path: &'p Path) -> Option<&'p Path> {
        let relative = path.strip_prefix(self.source).or_else(|_| path.strip_prefix(&self.real_source)).ok()?;
        relative.components().all(|part| matches!(part, Component::Normal(_))).then_some(relative)
    }

    fn copy_profile(&self, profile: &Path) -> std::io::Result<()> {
        let (from, to) = (self.source.join(profile), self.partial.join(profile));
        for name in PROFILE_FILES {
            copy_file(&from.join(name), &to.join(name))?;
        }
        for entry in read_dir(&from.join("snippets"))? {
            let entry = entry?;
            if fs::metadata(entry.path()).is_ok_and(|metadata| metadata.is_file()) {
                copy_file(&entry.path(), &to.join("snippets").join(entry.file_name()))?;
            }
        }
        Ok(())
    }

    /// The profiles `storage.json` lists with the folders they open in; its other keys belong to the machine.
    fn copy_profiles(&self) -> std::io::Result<()> {
        const STATE: &str = "User/globalStorage/storage.json";
        let state = FileStorage::open(&self.source.join(STATE));
        let Some(Value::Array(profiles)) = state.get_item("userDataProfiles") else { return Ok(()) };
        let mut profiles = profiles.clone();
        for profile in &mut profiles {
            let folder = match &profile["location"] {
                Value::String(location) => self.source.join("User/profiles").join(location),
                location => PathBuf::from(config::uri::json_fs_path(location)),
            };
            let Some(relative) = self.relative(&folder) else { continue };
            self.copy_profile(relative)?;
            self.copy_extension_list(&relative.join("extensions.json"))?;
            if profile["location"].is_object() {
                profile["location"] = exthost::scan::file_uri(&self.target.join(relative));
            }
        }
        let mut items = vec![("userDataProfiles".to_owned(), Some(Value::Array(profiles)))];
        if let Some(workspaces) = state.get_item("profileAssociations").map(|associations| &associations["workspaces"]).filter(|workspaces| workspaces.is_object()) {
            items.push(("profileAssociations".to_owned(), Some(json!({ "workspaces": workspaces, "emptyWindows": {} }))));
        }
        let file = self.partial.join(STATE);
        fs::create_dir_all(file.parent().expect("in globalStorage"))?;
        FileStorage::open(&file).set_items(items);
        // `set_items` only logs a failed write.
        fs::metadata(&file).map(drop)
    }

    fn copy_extensions(&self) -> std::io::Result<()> {
        let source = self.source.join("extensions");
        self.copy_extension_list(Path::new("extensions/extensions.json"))?;
        let removed: Value = fs::read(source.join(".obsolete")).ok().and_then(|text| serde_json::from_slice(&text).ok()).unwrap_or_default();
        let mut folders = Vec::new();
        for entry in read_dir(&source)? {
            let entry = entry?;
            let name = entry.file_name();
            // A dot folder is an install that did not finish.
            let skipped = name.as_encoded_bytes().starts_with(b".") || removed[name.to_string_lossy().as_ref()] == true;
            if !skipped && fs::metadata(entry.path()).is_ok_and(|metadata| metadata.is_dir()) {
                folders.push(name);
            }
        }
        if folders.is_empty() {
            return Ok(());
        }
        let target = self.partial.join("extensions");
        fs::create_dir_all(&target)?;
        let threads = folders.len().min(COPY_THREADS);
        let folders = Mutex::new(folders.into_iter());
        let next = || folders.lock().unwrap().next();
        let work = || -> std::io::Result<()> {
            while let Some(name) = next() {
                self.copy_tree(&source.join(&name), &target.join(&name))?;
            }
            Ok(())
        };
        std::thread::scope(|scope| {
            let workers: Vec<_> = (0..threads).map(|_| scope.spawn(work)).collect();
            workers.into_iter().map(|worker| worker.join().expect("the copy does not panic")).collect()
        })
    }

    /// An `extensions.json` with each `location` inside the copied folder.
    fn copy_extension_list(&self, file: &Path) -> std::io::Result<()> {
        let text = match fs::read(self.source.join(file)) {
            Err(error) if error.kind() == ErrorKind::NotFound => return Ok(()),
            text => text?,
        };
        let Ok(Value::Array(mut entries)) = serde_json::from_slice(&text) else {
            eprintln!("[first start] {} is not a list of extensions", self.source.join(file).display());
            return Ok(());
        };
        for entry in &mut entries {
            if let Some(moved) = self.moved(Path::new(&config::uri::json_fs_path(&entry["location"]))) {
                entry["location"] = exthost::scan::file_uri(&moved);
            }
        }
        let target = self.partial.join(file);
        fs::create_dir_all(target.parent().expect("in a folder"))?;
        fs::write(target, serde_json::to_string(&entries)?)
    }

    /// `from` with its links kept, an absolute one into the source folder pointed at the copy. What RSCode removes
    /// meanwhile is left out; sockets and pipes are too.
    fn copy_tree(&self, from: &Path, to: &Path) -> std::io::Result<()> {
        let Some(metadata) = found(from.symlink_metadata())? else { return Ok(()) };
        let kind = metadata.file_type();
        if kind.is_symlink() {
            let Some(link) = found(fs::read_link(from))? else { return Ok(()) };
            std::os::unix::fs::symlink(self.moved(&link).unwrap_or(link), to)
        } else if kind.is_dir() {
            fs::create_dir(to)?;
            for entry in read_dir(from)? {
                let entry = entry?;
                self.copy_tree(&entry.path(), &to.join(entry.file_name()))?;
            }
            Ok(())
        } else if kind.is_file() {
            copy_file(from, to)
        } else {
            Ok(())
        }
    }
}

/// `None` for what does not exist.
fn found<T>(result: std::io::Result<T>) -> std::io::Result<Option<T>> {
    match result {
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(None),
        result => result.map(Some),
    }
}

/// The entries of `folder`, none when it does not exist.
fn read_dir(folder: &Path) -> std::io::Result<impl Iterator<Item = std::io::Result<fs::DirEntry>>> {
    Ok(found(fs::read_dir(folder))?.into_iter().flatten())
}

/// Copies what `from` holds, through a link too, so the copy never writes into the original. `fs::copy` clones on APFS.
fn copy_file(from: &Path, to: &Path) -> std::io::Result<()> {
    if found(fs::metadata(from))?.is_none() {
        return Ok(());
    }
    if let Some(parent) = to.parent() {
        fs::create_dir_all(parent)?;
    }
    found(fs::copy(from, to)).map(drop)
}

/// The folders `copy_once` works on: RSCode's under `home` and the running product's.
pub fn folders(home: &Path) -> (PathBuf, PathBuf) {
    let rscode = config::product::for_platform(false);
    let folder = |name: &Value| home.join(OsStr::new(name.as_str().expect("port/product.json has dataFolderName")));
    (folder(&rscode["dataFolderName"]), folder(&config::product::overlay()["dataFolderName"]))
}

#[cfg(test)]
mod tests;
