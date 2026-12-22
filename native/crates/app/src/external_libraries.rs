//! The libraries a project depends on, for the Islands project tree's External Libraries and the documentation card:
//! a Python virtual environment's packages, the crates of `Cargo.lock` and SwiftPM's checkouts. Everything here reads the
//! disk, so callers run it on the background executor; nothing found in a workspace is executed.

use std::collections::HashMap;
use std::path::{Component, Path, PathBuf};

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Library {
    pub name: String,
    pub root: PathBuf,
}

/// The libraries of the workspace folders at `roots`, sorted by name: Python's, then the others.
pub fn find(roots: &[PathBuf], cargo_home: Option<&Path>) -> Vec<Library> {
    let mut python = Vec::new();
    let mut others = Vec::new();
    for root in roots {
        python.extend(python_libraries(root));
        others.extend(swift_checkouts(root));
        // A workspace often keeps its Rust code one folder down.
        let nested = std::fs::read_dir(root).into_iter().flatten().flatten().map(|entry| entry.path().join("Cargo.lock"));
        let locks = std::iter::once(root.join("Cargo.lock")).chain(nested);
        if let Some(cargo_home) = cargo_home {
            let sources = registry_sources(cargo_home);
            locks.filter_map(|lock| std::fs::read_to_string(lock).ok()).for_each(|lock| others.extend(crates(&lock, &sources)));
        }
    }
    others.sort_by(|one, other| crate::explorer::compare_file_names(&one.name, &other.name));
    others.dedup();
    python.extend(others);
    python
}

/// `$CARGO_HOME`, else `~/.cargo`.
pub fn cargo_home() -> Option<PathBuf> {
    std::env::var_os("CARGO_HOME").map(PathBuf::from).or_else(|| Some(std::env::home_dir()?.join(".cargo")))
}

/// The packages and the standard library of each virtual environment of `root`, from its `pyvenv.cfg`.
fn python_libraries(root: &Path) -> Vec<Library> {
    let mut libraries = Vec::new();
    for folder in [".venv", "venv", "env"] {
        let environment = root.join(folder);
        let Ok(config) = std::fs::read_to_string(environment.join("pyvenv.cfg")) else { continue };
        let values: HashMap<&str, &str> = config.lines().filter_map(|line| line.split_once('=')).map(|(key, value)| (key.trim(), value.trim())).collect();
        let version = values.get("version").or(values.get("version_info")).copied().unwrap_or_default();
        let mut numbers = version.split('.');
        let (Some(major), Some(minor)) = (numbers.next().filter(|major| !major.is_empty()), numbers.next()) else { continue };
        let short = format!("{major}.{minor}");
        let unix = |base: &Path| base.join(format!("lib/python{short}"));
        let packages = [unix(&environment).join("site-packages"), environment.join("Lib/site-packages")];
        if let Some(packages) = packages.into_iter().find(|packages| packages.is_dir()) {
            libraries.push(Library { name: format!("Python {short} ({folder})"), root: packages });
        }
        // `home` is the folder of the interpreter the environment was made from.
        let home = values.get("home").map(Path::new);
        let standard = home.and_then(|home| [home.parent().map(unix), Some(home.join("Lib"))].into_iter().flatten().find(|library| library.join("os.py").is_file()));
        if let Some(standard) = standard {
            libraries.push(Library { name: format!("Python {short} Standard Library"), root: standard });
        }
    }
    libraries.dedup();
    libraries
}

fn swift_checkouts(root: &Path) -> Vec<Library> {
    folders(&root.join(".build/checkouts"))
}

/// Cargo's unpacked registries, one folder per registry.
fn registry_sources(cargo_home: &Path) -> Vec<PathBuf> {
    folders(&cargo_home.join("registry/src")).into_iter().map(|source| source.root).collect()
}

fn folders(parent: &Path) -> Vec<Library> {
    let entries = std::fs::read_dir(parent).into_iter().flatten().flatten().filter(|entry| entry.path().is_dir());
    entries.map(|entry| Library { name: entry.file_name().to_string_lossy().into_owned(), root: entry.path() }).collect()
}

/// The registry crates of a `Cargo.lock` that are unpacked in `sources`. The lock file is written by Cargo, one
/// `key = "value"` a line, so its lines are read without a TOML parser.
fn crates(lock: &str, sources: &[PathBuf]) -> Vec<Library> {
    let value = |line: &str, key: &str| line.strip_prefix(key).and_then(|rest| rest.strip_prefix(" = \"")).and_then(|rest| rest.strip_suffix('"')).map(str::to_owned);
    let mut libraries = Vec::new();
    for package in lock.split("[[package]]").skip(1) {
        let field = |key: &str| package.lines().find_map(|line| value(line, key));
        let (Some(name), Some(version), Some(source)) = (field("name"), field("version"), field("source")) else { continue };
        if !source.starts_with("registry+") && !source.starts_with("sparse+") {
            continue;
        }
        let folder = format!("{name}-{version}");
        if let Some(root) = sources.iter().map(|source| source.join(&folder)).find(|root| root.is_dir()) {
            libraries.push(Library { name: format!("{name} {version}"), root });
        }
    }
    libraries
}

/// The library a file belongs to by the folders above it, `None` for a project's own file.
pub fn library_of(path: &Path) -> Option<String> {
    let parts: Vec<&str> = path.components().filter_map(|part| match part { Component::Normal(name) => name.to_str(), _ => None }).collect();
    let after = |folder: &str| parts.iter().rposition(|part| *part == folder).map(|index| &parts[index + 1..]).filter(|rest| rest.len() > 1);
    if let Some(rest) = after("node_modules") {
        return Some(if rest[0].starts_with('@') && rest.len() > 2 { format!("{}/{}", rest[0], rest[1]) } else { rest[0].to_owned() });
    }
    if let Some(index) = parts.iter().rposition(|part| matches!(*part, "site-packages" | "dist-packages")) {
        return parts.get(index + 1).map(|package| package.trim_end_matches(".py").trim_end_matches(".pyi").to_owned());
    }
    if let Some(rest) = parts.windows(2).position(|pair| pair == ["registry", "src"]).map(|index| &parts[index + 2..]).filter(|rest| rest.len() > 2) {
        return Some(rest[1].to_owned());
    }
    if let Some(rest) = parts.windows(2).position(|pair| pair == [".build", "checkouts"]).map(|index| &parts[index + 2..]).filter(|rest| rest.len() > 1) {
        return Some(rest[0].to_owned());
    }
    // A typeshed bundled with a language server stands for the interpreter's own modules.
    if parts.windows(2).any(|pair| matches!(pair, ["typeshed" | "typeshed-fallback", "stdlib"])) {
        return Some("Python Standard Library".into());
    }
    let interpreter = |pair: &[&str]| pair[0] == "lib" && pair[1].strip_prefix("python").is_some_and(|version| version.starts_with(|c: char| c.is_ascii_digit()));
    parts.windows(2).position(interpreter).filter(|index| parts.len() > index + 2).map(|index| format!("Python {}", &parts[index + 1]["python".len()..]))
}

/// A Python file's dotted module name: the folders above it up to the first without `__init__.py`.
pub fn python_module(path: &Path) -> Option<String> {
    let stem = path.file_stem()?.to_str()?;
    let mut names = Vec::new();
    if stem != "__init__" {
        names.push(stem);
    }
    let mut folder = path.parent()?;
    while ["__init__.py", "__init__.pyi"].iter().any(|init| folder.join(init).is_file()) {
        names.push(folder.file_name()?.to_str()?);
        folder = folder.parent()?;
    }
    names.reverse();
    Some(if names.is_empty() { stem.to_owned() } else { names.join(".") })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write(path: PathBuf, text: &str) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, text).unwrap();
    }

    #[test]
    fn finds_the_environment_the_locked_crates_and_the_swift_checkouts() {
        let dir = std::env::temp_dir().join(format!("rscode-libraries-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let root = dir.join("project");
        write(root.join(".venv/pyvenv.cfg"), &format!("home = {}\nversion = 3.12.4\n", dir.join("python/bin").display()));
        write(root.join(".venv/lib/python3.12/site-packages/requests/__init__.py"), "");
        write(dir.join("python/lib/python3.12/os.py"), "");
        write(root.join("native/Cargo.lock"), "version = 4\n\n[[package]]\nname = \"serde\"\nversion = \"1.0.2\"\nsource = \"registry+https://example.com\"\ndependencies = [\n \"own\",\n]\n\n[[package]]\nname = \"own\"\nversion = \"0.1.0\"\n\n[[package]]\nname = \"missing\"\nversion = \"9.0.0\"\nsource = \"registry+https://example.com\"\n");
        write(dir.join("cargo/registry/src/index-1/serde-1.0.2/src/lib.rs"), "");
        write(root.join(".build/checkouts/alamofire/Package.swift"), "");
        let libraries = find(&[root], Some(&dir.join("cargo")));
        let names: Vec<&str> = libraries.iter().map(|library| library.name.as_str()).collect();
        assert_eq!(names, ["Python 3.12 (.venv)", "Python 3.12 Standard Library", "alamofire", "serde 1.0.2"]);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn names_the_library_of_a_file() {
        let name = |path: &str| library_of(Path::new(path));
        assert_eq!(name("/p/.venv/lib/python3.12/site-packages/requests/api.py").as_deref(), Some("requests"));
        assert_eq!(name("/p/.venv/lib/python3.12/site-packages/six.py").as_deref(), Some("six"));
        assert_eq!(name("/usr/lib/python3.12/os.py").as_deref(), Some("Python 3.12"));
        assert_eq!(name("/x/typeshed-fallback/stdlib/builtins.pyi").as_deref(), Some("Python Standard Library"));
        assert_eq!(name("/p/node_modules/@types/node/fs.d.ts").as_deref(), Some("@types/node"));
        assert_eq!(name("/h/.cargo/registry/src/index-1/serde-1.0.2/src/lib.rs").as_deref(), Some("serde-1.0.2"));
        assert_eq!(name("/p/.build/checkouts/alamofire/Package.swift").as_deref(), Some("alamofire"));
        assert_eq!(name("/p/src/main.rs"), None);
    }

    #[test]
    fn a_python_module_is_named_from_its_top_package() {
        let dir = std::env::temp_dir().join(format!("rscode-module-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        write(dir.join("signbot/__init__.py"), "");
        write(dir.join("signbot/pdf/__init__.py"), "");
        write(dir.join("signbot/pdf/convert.py"), "");
        assert_eq!(python_module(&dir.join("signbot/pdf/convert.py")).as_deref(), Some("signbot.pdf.convert"));
        assert_eq!(python_module(&dir.join("signbot/__init__.py")).as_deref(), Some("signbot"));
        assert_eq!(python_module(&dir.join("main.py")).as_deref(), Some("main"));
        std::fs::remove_dir_all(dir).unwrap();
    }
}
