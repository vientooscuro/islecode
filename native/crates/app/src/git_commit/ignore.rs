//! Add to .gitignore: lines that match the chosen file or folder and nothing else.

use std::fs::{File, Metadata};
use std::io::{ErrorKind, Write};
use std::path::Path;

use super::{GitError, RepoPath, Repository, Temporary, io_error, one_line, refused};

/// The line for `path` from the repository's root: anchored, with the signs git reads as a pattern escaped. A name
/// with a line break has none, as the format has no escape for it.
fn pattern(path: &RepoPath, folder: bool) -> Result<Vec<u8>, GitError> {
    if path.0.iter().any(|byte| matches!(byte, b'\n' | b'\r')) {
        return Err(refused(format!("{} cannot go to .gitignore: its name has a line break.", one_line(&path.label()))));
    }
    // After the slash a `#`, a `!` or a space at the start is a plain letter.
    let mut line = vec![b'/'];
    for byte in &path.0 {
        if matches!(byte, b'*' | b'?' | b'[' | b'\\') {
            line.push(b'\\');
        }
        line.push(*byte);
    }
    if folder {
        line.push(b'/');
    } else if line.last() == Some(&b' ') {
        // git cuts a bare space at the end off.
        line.pop();
        line.extend(b"\\ ");
    }
    Ok(line)
}

fn read(file: &Path) -> Result<(Vec<u8>, Option<Metadata>), GitError> {
    match std::fs::symlink_metadata(file) {
        // git does not follow such a link either, and it can lead anywhere.
        Ok(metadata) if !metadata.is_file() => Err(refused(".gitignore is not a regular file, so it was not changed.")),
        Ok(metadata) => Ok((std::fs::read(file).map_err(io_error(".gitignore cannot be read"))?, Some(metadata))),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok((Vec::new(), None)),
        Err(error) => Err(io_error(".gitignore cannot be read")(error)),
    }
}

impl Repository {
    /// Adds a line per path, files or whole folders (`true`), to the root's .gitignore: all of them or none.
    pub fn ignore(&self, paths: &[(RepoPath, bool)]) -> Result<(), GitError> {
        let lines = paths.iter().map(|(path, folder)| pattern(path, *folder)).collect::<Result<Vec<_>, _>>()?;
        if lines.iter().any(|line| line.iter().any(|byte| matches!(byte, b'\n' | b'\r'))) {
            return Err(refused("A line of .gitignore cannot have a line break."));
        }
        let file = self.root().join(".gitignore");
        let (mut text, metadata) = read(&file)?;
        let eol: &[u8] = match text.iter().position(|byte| *byte == b'\n') {
            Some(end) if end > 0 && text[end - 1] == b'\r' => b"\r\n",
            _ => b"\n",
        };
        let before = text.len();
        let ignored = match self.run(&super::GitCommand::query(["check-ignore", "--no-index", "-z", "--stdin"]).input(super::nul_separated(paths.iter().map(|(path, _)| path)))) {
            Ok(paths) => paths,
            Err(error) if error.code == Some(1) => Vec::new(),
            Err(error) => return Err(error),
        };
        let ignored: std::collections::HashSet<_> = ignored.split(|byte| *byte == 0).collect();
        for (line, (path, _)) in lines.into_iter().zip(paths) {
            if ignored.contains(path.0.as_slice()) && text.split(|byte| *byte == b'\n').any(|known| known.strip_suffix(b"\r").unwrap_or(known) == line) {
                continue;
            }
            if !text.is_empty() && !text.ends_with(b"\n") {
                text.extend(eol);
            }
            text.extend(line);
            text.extend(eol);
        }
        if text.len() == before {
            return Ok(());
        }
        // Beside the old one, then in its place: never half written, and a link put there meanwhile is replaced, not
        // followed.
        let nonce = getrandom::u64().map_err(|error| refused(error.to_string()))?;
        let path = self.root().join(format!(".gitignore-{nonce:016x}"));
        let mut new = File::create_new(&path).map_err(io_error(".gitignore cannot be written"))?;
        let next = Temporary(path);
        let write = move || -> std::io::Result<()> {
            new.write_all(&text)?;
            if let Some(metadata) = metadata {
                new.set_permissions(metadata.permissions())?;
            }
            new.sync_all()?;
            drop(new);
            std::fs::rename(&next.0, &file)
        };
        write().map_err(io_error(".gitignore cannot be written"))
    }
}
