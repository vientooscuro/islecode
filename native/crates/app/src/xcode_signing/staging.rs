//! The private copies that Export and Upload work on. What the user agreed to is what goes out, although an extension
//! asked for it and can write to the workspace: nothing outside is read again after the copy, and the extension never
//! learns where the copy is.

use std::fs::{File, Metadata};
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};

const LOCK: &str = "lock";

fn root(home: &Path) -> PathBuf {
    home.join("Library/Caches").join(crate::product::name_long()).join("Xcode Distribution")
}

/// A folder of one request, for this user only. It goes with the value, and after a crash with the next one.
#[derive(Debug)]
pub struct Staging {
    path: PathBuf,
    /// Held while the folder is in use, by any process of the app.
    lock: Option<File>,
}

impl Staging {
    pub fn new(home: &Path) -> Result<Self, String> {
        let failed = |error: std::io::Error| format!("The private folder for the build cannot be made: {error}");
        let root = root(home);
        std::fs::DirBuilder::new().recursive(true).mode(0o700).create(&root).map_err(failed)?;
        sweep(home);
        // A link in the place of the folder would lead the copies elsewhere.
        if !std::fs::symlink_metadata(&root).map_err(failed)?.is_dir() {
            return Err("The private folder for the build is a link.".into());
        }
        let mut name = [0; 16];
        getrandom::fill(&mut name).map_err(|error| error.to_string())?;
        let path = root.join(name.iter().map(|byte| format!("{byte:02x}")).collect::<String>());
        std::fs::DirBuilder::new().mode(0o700).create(&path).map_err(failed)?;
        let lock = File::create_new(path.join(LOCK)).map_err(failed)?;
        lock.lock().map_err(failed)?;
        Ok(Staging { path, lock: Some(lock) })
    }

    pub fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for Staging {
    fn drop(&mut self) {
        let (path, lock) = (std::mem::take(&mut self.path), self.lock.take());
        // An archive has many files, and a request can end on the main thread.
        std::thread::spawn(move || {
            let _ = std::fs::remove_dir_all(path);
            drop(lock);
        });
    }
}

/// Removes what a crash left, only folders of [`Staging::new`] that no process holds.
pub fn sweep(home: &Path) {
    let root = root(home);
    if !std::fs::symlink_metadata(&root).is_ok_and(|metadata| metadata.is_dir()) {
        return;
    }
    for entry in std::fs::read_dir(root).into_iter().flatten().flatten() {
        let ours = entry.file_name().to_str().is_some_and(|name| name.len() == 32 && name.bytes().all(|byte| byte.is_ascii_hexdigit()));
        if !ours || !entry.file_type().is_ok_and(|kind| kind.is_dir()) {
            continue;
        }
        let path = entry.path();
        let free = match File::open(path.join(LOCK)) {
            Ok(lock) => lock.try_lock().is_ok(),
            // Without a lock file it is one that is being made now, or an old one whose removal did not end.
            Err(_) => entry.metadata().and_then(|metadata| metadata.modified()).is_ok_and(|time| time.elapsed().is_ok_and(|age| age.as_secs() > 3600)),
        };
        if free {
            let _ = std::fs::remove_dir_all(path);
        }
    }
}

/// What tells one state of one file from any other. A change of the content, the name or the times moves `changed`.
#[derive(Clone, Copy, Debug, PartialEq)]
struct Stamp {
    file: (u64, u64),
    length: u64,
    modified: (i64, i64),
    changed: (i64, i64),
}

impl Stamp {
    fn of(metadata: &Metadata) -> Option<Self> {
        metadata.is_file().then(|| Stamp { file: (metadata.dev(), metadata.ino()), length: metadata.len(), modified: (metadata.mtime(), metadata.mtime_nsec()), changed: (metadata.ctime(), metadata.ctime_nsec()) })
    }
}

/// A build held open. [`Self::verify`] says whether its path still names the same, unchanged file.
#[derive(Debug)]
pub struct Sealed {
    pub path: PathBuf,
    pub file: File,
    stamp: Stamp,
}

impl Sealed {
    pub fn open(path: PathBuf) -> Result<Self, String> {
        let file = std::fs::OpenOptions::new().read(true).custom_flags(rustix::fs::OFlags::NOFOLLOW.bits() as i32).open(&path).map_err(|error| format!("The build cannot be read: {error}"))?;
        let stamp = file.metadata().ok().as_ref().and_then(Stamp::of).ok_or("The build is no file.")?;
        let sealed = Sealed { path, file, stamp };
        sealed.verify()?;
        Ok(sealed)
    }

    pub fn verify(&self) -> Result<(), String> {
        let open = self.file.metadata().ok().as_ref().and_then(Stamp::of);
        let named = std::fs::symlink_metadata(&self.path).ok().as_ref().and_then(Stamp::of);
        if open == Some(self.stamp) && named == open { Ok(()) } else { Err("The build changed after it was read, so it is not sent.".into()) }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::xcode_signing::tests::{Folder, wait_for};

    #[test]
    fn a_folder_is_private_goes_with_its_request_and_a_crash_leaves_only_what_the_sweep_takes() {
        let home = Folder::new("staging");
        let (first, second) = (Staging::new(&home.0).unwrap(), Staging::new(&home.0).unwrap());
        assert!(first.path() != second.path() && first.path().is_dir(), "a folder in use stays");
        assert_eq!((first.path().metadata().unwrap().mode() & 0o777, root(&home.0).metadata().unwrap().mode() & 0o777), (0o700, 0o700));
        let gone = first.path().to_owned();
        drop(first);
        wait_for(|| !gone.exists());

        // As after a crash: a folder with a lock that nobody holds, and things that are not ours.
        let left = root(&home.0).join("0123456789abcdef0123456789abcdef");
        std::fs::create_dir(&left).unwrap();
        std::fs::write(left.join(LOCK), "").unwrap();
        let (other, outside) = (root(&home.0).join("notes"), home.0.join("outside"));
        std::fs::create_dir(&other).unwrap();
        std::fs::create_dir(&outside).unwrap();
        std::fs::write(outside.join(LOCK), "").unwrap();
        std::os::unix::fs::symlink(&outside, root(&home.0).join("fedcba9876543210fedcba9876543210")).unwrap();
        sweep(&home.0);
        assert_eq!((left.exists(), second.path().exists(), other.exists(), outside.join(LOCK).exists()), (false, true, true, true));
    }

    #[test]
    fn a_link_in_place_of_the_folder_is_refused() {
        let home = Folder::new("staging-link");
        std::fs::create_dir_all(root(&home.0).parent().unwrap()).unwrap();
        std::fs::create_dir(home.0.join("elsewhere")).unwrap();
        std::os::unix::fs::symlink(home.0.join("elsewhere"), root(&home.0)).unwrap();
        assert!(Staging::new(&home.0).unwrap_err().contains("link"));
        assert_eq!(std::fs::read_dir(home.0.join("elsewhere")).unwrap().count(), 0);
    }

    #[test]
    fn a_sealed_build_notices_every_change() {
        let folder = Folder::new("sealed");
        let path = folder.0.join("App.ipa");
        let changes: [(&str, fn(&Path)); 4] = [
            ("replaced", |path| {
                std::fs::write(path.with_extension("new"), "other").unwrap();
                std::fs::rename(path.with_extension("new"), path).unwrap();
            }),
            ("written in place with its old time", |path| {
                let time = path.metadata().unwrap().modified().unwrap();
                std::fs::write(path, "other").unwrap();
                File::options().write(true).open(path).unwrap().set_modified(time).unwrap();
            }),
            ("moved away and back", |path| {
                std::fs::rename(path, path.with_extension("away")).unwrap();
                std::fs::rename(path.with_extension("away"), path).unwrap();
            }),
            ("gone", |path| std::fs::remove_file(path).unwrap()),
        ];
        for (name, change) in changes {
            std::fs::write(&path, "build").unwrap();
            let sealed = Sealed::open(path.clone()).unwrap();
            assert_eq!(sealed.verify(), Ok(()));
            std::thread::sleep(std::time::Duration::from_millis(5));
            change(&path);
            assert!(sealed.verify().is_err(), "{name}");
        }
        std::os::unix::fs::symlink("/etc/hosts", &path).unwrap();
        assert!(Sealed::open(path).is_err(), "a link is no build");
    }
}
