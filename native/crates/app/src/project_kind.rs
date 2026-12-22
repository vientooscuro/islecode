//! What the title bar's Build and Run can do in a folder without a launch.json: the markers of a project in the
//! workspace folders and right below them. It reads the disk, so it runs on the background. The extension
//! `rscode.project-runner` decides how to build and run what is found.

use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};

/// Files that mark a project with a build of its own.
const BUILT: &[&str] = &[
    "Cargo.toml", "Package.swift", "CMakeLists.txt", "GNUmakefile", "makefile", "Makefile", "go.mod", "build.gradle", "build.gradle.kts", "settings.gradle",
    "settings.gradle.kts", "pom.xml", "build.zig",
];
const DOTNET: &[&str] = &[".sln", ".slnx", ".csproj", ".fsproj", ".vbproj"];
/// Markers whose content says whether there is a build.
const READ: &[&str] = &["package.json", "pyproject.toml", "pubspec.yaml"];
/// They run, and build nothing.
const PYTHON: &[&str] = &["main.py", "manage.py", "__main__.py"];
/// Dependencies and build output: a project inside is not the user's.
const SKIPPED: &[&str] = &["node_modules", "target", "build", "dist", "out", "vendor", "venv", "site-packages", "Pods", "Carthage", "SourcePackages", "DerivedData"];
const FOLDER_LIMIT: usize = 200;
const MANIFEST_LIMIT: u64 = 1024 * 1024;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Found {
    pub build: bool,
    pub run: bool,
}

impl Found {
    fn add(&mut self, other: Found) {
        self.build |= other.build;
        self.run |= other.run;
    }
}

/// Whether a change of `path` can change what `find` answers.
pub fn is_marker(path: &Path) -> bool {
    let Some(name) = path.file_name().and_then(|name| name.to_str()) else { return false };
    BUILT.iter().chain(READ).chain(PYTHON).any(|marker| *marker == name) || is_dotnet(name)
}

pub fn find(folders: &[PathBuf]) -> Found {
    let mut found = Found::default();
    for root in folders {
        let children = inspect(root, &mut found, true);
        for child in children {
            if found.build && found.run {
                return found;
            }
            inspect(&child, &mut found, false);
        }
    }
    found
}

fn is_dotnet(name: &str) -> bool {
    DOTNET.iter().any(|extension| name.ends_with(extension))
}

/// Adds what `folder` has and gives its folders, when asked, that may hold a project.
fn inspect(folder: &Path, found: &mut Found, descend: bool) -> Vec<PathBuf> {
    let mut children = Vec::new();
    for entry in fs::read_dir(folder).into_iter().flatten().flatten() {
        let (Ok(kind), name) = (entry.file_type(), entry.file_name()) else { continue };
        let Some(name) = name.to_str() else { continue };
        if kind.is_dir() {
            if descend && children.len() < FOLDER_LIMIT && !name.starts_with('.') && !SKIPPED.contains(&name) {
                children.push(entry.path());
            }
        } else if BUILT.contains(&name) || is_dotnet(name) {
            found.add(Found { build: true, run: true });
        } else if PYTHON.contains(&name) {
            found.run = true;
        } else if READ.contains(&name) {
            found.add(read(name, &entry.path()));
        }
    }
    children
}

fn read(name: &str, path: &Path) -> Found {
    let mut text = String::new();
    if fs::File::open(path).and_then(|file| file.take(MANIFEST_LIMIT).read_to_string(&mut text)).is_err() {
        return Found::default();
    }
    match name {
        "package.json" => {
            let manifest: serde_json::Value = serde_json::from_str(&text).unwrap_or_default();
            let script = |name: &str| manifest["scripts"][name].is_string();
            Found { build: script("build"), run: script("start") || script("dev") || manifest["main"].is_string() || ["index.js", "server.js"].iter().any(|file| path.with_file_name(file).is_file()) }
        }
        "pyproject.toml" => Found { build: text.lines().any(|line| line.trim() == "[build-system]"), run: false },
        _ => {
            let flutter = text.contains("sdk: flutter");
            Found { build: flutter, run: flutter }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Folder(PathBuf);

    impl Folder {
        fn new(name: &str) -> Folder {
            let folder = std::env::temp_dir().join(format!("project-kind-{}-{name}", std::process::id()));
            let _ = fs::remove_dir_all(&folder);
            fs::create_dir_all(&folder).unwrap();
            Folder(folder)
        }

        fn write(&self, path: &str, text: &str) {
            let path = self.0.join(path);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, text).unwrap();
        }

        fn find(&self) -> Found {
            find(std::slice::from_ref(&self.0))
        }
    }

    impl Drop for Folder {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    const BOTH: Found = Found { build: true, run: true };

    #[test]
    fn a_marker_in_the_folder_or_right_below_it_is_a_project() {
        for marker in ["Cargo.toml", "Package.swift", "Makefile", "go.mod", "App.csproj", "gradle/build.gradle.kts", "native/CMakeLists.txt"] {
            let folder = Folder::new(&marker.replace('/', "-"));
            assert_eq!(folder.find(), Found::default());
            folder.write(marker, "");
            assert_eq!(folder.find(), BOTH, "{marker}");
            assert!(is_marker(&folder.0.join(marker)));
        }
    }

    #[test]
    fn dependencies_build_output_and_deeper_folders_do_not_count() {
        let folder = Folder::new("skipped");
        for path in ["node_modules/Makefile", "target/Cargo.toml", ".build/Package.swift", "a/b/Cargo.toml"] {
            folder.write(path, "");
        }
        assert_eq!(folder.find(), Found::default());
    }

    #[test]
    fn a_manifest_says_whether_there_is_a_build() {
        for (name, text, expected) in [
            ("package.json", r#"{"scripts":{"build":"tsc","start":"node ."}}"#, BOTH),
            ("package.json", r#"{"scripts":{"dev":"vite"}}"#, Found { build: false, run: true }),
            ("package.json", r#"{"scripts":{"test":"x"}}"#, Found::default()),
            ("package.json", "{", Found::default()),
            ("pyproject.toml", "[build-system]\nrequires = []", Found { build: true, run: false }),
            ("pyproject.toml", "[tool.ruff]", Found::default()),
            ("pubspec.yaml", "dependencies:\n  flutter:\n    sdk: flutter", BOTH),
            ("main.py", "", Found { build: false, run: true }),
        ] {
            let folder = Folder::new("manifest");
            folder.write(name, text);
            assert_eq!(folder.find(), expected, "{name}: {text}");
        }
    }
}
