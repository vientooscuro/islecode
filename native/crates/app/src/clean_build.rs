//! Clean Build Folder: the project a file belongs to, and what cleans it. It reads the disk and asks git, so it runs on
//! the background. Whatever is not known for sure to be a build's own output stays.

use std::collections::HashSet;
use std::fs::{self, DirEntry};
use std::path::{Component, Path, PathBuf};
use std::process::Command;
use std::time::Duration;

use crate::git_command::{GitCommand, GitError, GitRunner};

/// Folders of other people's code or of a build: a project inside one is not the user's to clean.
const DEPENDENCIES: &[&str] = &["node_modules", ".venv", "venv", "site-packages", "Pods", "Carthage", ".build", "SourcePackages", "DerivedData", ".git"];
const JAVASCRIPT: &[&str] = &["dist", "build", "out", ".next", ".nuxt", ".svelte-kit", ".turbo", ".parcel-cache", "coverage"];
const PYTHON: &[&str] = &["__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache", "build", "dist"];
/// Python leaves these in every package, not only at the project's top.
const PYTHON_ANYWHERE: &[&str] = &["__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache"];
const ZIG: &[&str] = &["zig-out", ".zig-cache"];
/// Where CMake's own build folders usually nest, such as `out/build/debug`.
const CMAKE_PARENTS: &[&str] = &["build", "builds", "_build", "out"];
const WALK_LIMIT: usize = 200_000;
/// Where the tools write, by the program that empties it.
const OUTPUT: &[(&str, &[&str])] = &[
    ("swift", &[".build"]),
    ("gradle", &["build"]),
    ("gradlew", &["build"]),
    ("mvn", &["target"]),
    ("mvnw", &["target"]),
    ("dotnet", &["bin", "obj"]),
    ("flutter", &["build", ".dart_tool"]),
    ("mix", &["_build"]),
];
const CARGO: &str = "cargo";
const CARGO_TIMEOUT: Duration = Duration::from_secs(30);

/// A tool's own clean. The words are safe for a shell: `command` refuses any other.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CleanCommand {
    pub program: String,
    pub args: Vec<String>,
    pub folder: PathBuf,
    /// The folders its arguments pin it to, by their real paths.
    deletes: Vec<PathBuf>,
    /// The ones of them that are not the project's own `target`: the user is asked first.
    pub asks: Vec<PathBuf>,
}

impl CleanCommand {
    pub fn line(&self) -> String {
        std::iter::once(self.program.as_str()).chain(self.args.iter().map(String::as_str)).collect::<Vec<_>>().join(" ")
    }
}

/// What Clean Build Folder does in one folder, in this order: the steps that ask come first.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Plan {
    pub folder: PathBuf,
    pub remove: Vec<PathBuf>,
    pub xcode: Vec<PathBuf>,
    pub commands: Vec<CleanCommand>,
    /// What stays although it looks like build output, each with its reason.
    pub kept: Vec<String>,
    kinds: Vec<Removable>,
}

/// The kinds of project that have no clean of their own, with the file that marks them.
#[derive(Clone, Debug, PartialEq, Eq)]
enum Removable {
    JavaScript,
    Python(String),
    Zig,
}

/// The plan of the nearest project above `file` inside `root`, or of `root` without a file.
pub fn plan(root: &Path, file: Option<&Path>, git: &str) -> Option<Plan> {
    let mut plan = levels(root, file).iter().rev().find_map(|folder| detect(root, folder))?;
    check_commands(root, &mut plan);
    let (remove, kept) = removable(&plan.folder, &plan.kinds, git);
    plan.remove = remove;
    plan.kept.extend(kept);
    Some(plan)
}

/// `root` and the folders below it down to the file's, without following a link or entering a dependency.
fn levels(root: &Path, file: Option<&Path>) -> Vec<PathBuf> {
    let mut levels = vec![root.to_path_buf()];
    let Some(inside) = file.and_then(Path::parent).and_then(|folder| folder.strip_prefix(root).ok()) else { return levels };
    let mut folder = root.to_path_buf();
    for component in inside.components() {
        let Component::Normal(name) = component else { break };
        folder.push(name);
        let name = name.to_string_lossy();
        if DEPENDENCIES.contains(&&*name) || is_bundle(&name) || !is_real_folder(&folder) || folder.join("pyvenv.cfg").exists() {
            break;
        }
        levels.push(folder.clone());
    }
    levels
}

fn is_bundle(name: &str) -> bool {
    name.ends_with(".xcodeproj") || name.ends_with(".xcworkspace")
}

fn is_real_folder(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok_and(|metadata| metadata.is_dir())
}

/// The real files and the real folders of `folder`, by name. Links are neither.
fn entries(folder: &Path) -> (Vec<String>, Vec<String>) {
    let (mut files, mut folders) = (Vec::new(), Vec::new());
    for entry in fs::read_dir(folder).into_iter().flatten().flatten() {
        let (Ok(kind), Ok(name)) = (entry.file_type(), entry.file_name().into_string()) else { continue };
        if kind.is_dir() {
            folders.push(name);
        } else if kind.is_file() {
            files.push(name);
        }
    }
    files.sort();
    folders.sort();
    (files, folders)
}

/// Every project whose marker is in `folder`, or `None` without one that can be cleaned.
fn detect(root: &Path, folder: &Path) -> Option<Plan> {
    let (files, folders) = entries(folder);
    let has = |names: &[&str]| names.iter().any(|name| files.iter().any(|file| file == name));
    let read = |name: &str| fs::read_to_string(folder.join(name)).unwrap_or_default();
    let mut plan = Plan { folder: folder.to_path_buf(), ..Plan::default() };
    let mut found = false;
    let mut run = |program: &str, args: &[&str]| {
        found = true;
        match args.iter().find(|word| !is_safe(word)) {
            Some(word) => plan.kept.push(format!("{word}: its name cannot be passed to {program} safely")),
            None => plan.commands.push(CleanCommand { program: program.into(), args: args.iter().map(|word| (*word).to_owned()).collect(), folder: folder.to_path_buf(), deletes: Vec::new(), asks: Vec::new() }),
        }
    };
    if has(&["Package.swift"]) {
        run("swift", &["package", "clean"]);
    }
    if has(&["Cargo.toml"]) {
        run(CARGO, &["clean"]);
    }
    if has(&["build.gradle", "build.gradle.kts", "settings.gradle", "settings.gradle.kts"]) {
        run(&wrapper(root, folder, "gradlew", "gradlew.bat").unwrap_or_else(|| "gradle".into()), &["clean"]);
    }
    if has(&["pom.xml"]) {
        run(&wrapper(root, folder, "mvnw", "mvnw.cmd").unwrap_or_else(|| "mvn".into()), &["clean"]);
    }
    // `dotnet clean` alone fails when a folder has more than one of them. A solution cleans its projects.
    let with = |extensions: &[&str]| files.iter().filter(|file| extensions.iter().any(|extension| file.ends_with(extension))).collect::<Vec<_>>();
    let solutions = with(&[".sln", ".slnx"]);
    for file in if solutions.is_empty() { with(&[".csproj", ".fsproj", ".vbproj"]) } else { solutions } {
        run("dotnet", &["clean", file]);
    }
    if has(&["go.mod"]) {
        run("go", &["clean"]);
    }
    if has(&["pubspec.yaml"]) && read("pubspec.yaml").contains("sdk: flutter") {
        run("flutter", &["clean"]);
    }
    if has(&["mix.exs"]) {
        run("mix", &["clean"]);
    }
    let mut cmake = Vec::new();
    if has(&["CMakeLists.txt"]) {
        if is_cmake_build(folder, folder) {
            cmake.push(".".to_owned());
        }
        cmake_builds(folder, folder, 0, &mut cmake);
    }
    for build in &cmake {
        run("cmake", &["--build", build, "--target", "clean"]);
    }
    // CMake wrote the files of the other two when it builds in the project's folder.
    if cmake.first().is_none_or(|build| build != ".") {
        if has(&["build.ninja"]) {
            run("ninja", &["-t", "clean"]);
        }
        // The first of these names is the one make reads.
        if let Some(name) = ["GNUmakefile", "makefile", "Makefile"].into_iter().find(|name| has(&[name]))
            && has_clean_target(&read(name))
        {
            run("make", &["clean"]);
        }
    }
    if cfg!(target_os = "macos") {
        let marker = |name: &str| if name.ends_with(".xcworkspace") { "contents.xcworkspacedata" } else { "project.pbxproj" };
        plan.xcode = folders.iter().filter(|name| is_bundle(name)).map(|name| (folder.join(name), marker(name))).filter(|(bundle, marker)| bundle.join(marker).is_file()).map(|(bundle, _)| bundle).collect();
    }
    if has(&["package.json"]) {
        plan.kinds.push(Removable::JavaScript);
    }
    if let Some(marker) = ["pyproject.toml", "setup.py", "setup.cfg", "requirements.txt", "Pipfile"].into_iter().find(|name| has(&[name])) {
        plan.kinds.push(Removable::Python(marker.into()));
    }
    if has(&["build.zig"]) {
        plan.kinds.push(Removable::Zig);
    }
    (found || !plan.xcode.is_empty() || !plan.kinds.is_empty()).then_some(plan)
}

/// Takes out the commands that would delete elsewhere, and pins `cargo clean` to the folders it was checked with.
fn check_commands(root: &Path, plan: &mut Plan) {
    let folder = plan.folder.clone();
    // The folder of a task goes through `${...}`, which would name another one.
    if folder.to_string_lossy().contains("${") {
        plan.kept.extend(plan.commands.drain(..).map(|command| format!("{}: the path of its folder has \"${{\", which a task reads as a variable", command.line())));
        return;
    }
    let commands = std::mem::take(&mut plan.commands);
    for mut command in commands {
        let refused = match command.program.as_str() {
            CARGO => pin_cargo(root, &mut command).err(),
            program => linked_output(program, &folder),
        };
        match refused {
            Some(reason) => plan.kept.push(format!("{}: {reason}", command.line())),
            None => plan.commands.push(command),
        }
    }
}

/// An output folder of the project, or of a module right below it, that is a link: the tool would empty its target.
fn linked_output(program: &str, folder: &Path) -> Option<String> {
    let name = program.rsplit(['/', '\\']).next().unwrap_or(program);
    let name = name.strip_suffix(".bat").or_else(|| name.strip_suffix(".cmd")).unwrap_or(name);
    let (_, outputs) = OUTPUT.iter().find(|(program, _)| *program == name)?;
    let modules = entries(folder).1.into_iter().map(|module| folder.join(module));
    let link = std::iter::once(folder.to_path_buf()).chain(modules).flat_map(|module| outputs.iter().map(move |output| module.join(output))).find(|output| fs::symlink_metadata(output).is_ok_and(|metadata| !metadata.is_dir() && !metadata.is_file()))?;
    let target = fs::read_link(&link).map(|target| format!(" to {}", target.display())).unwrap_or_default();
    Some(format!("{} is a link{target}", link.strip_prefix(folder).unwrap_or(&link).display()))
}

/// Asks cargo for its folders and gives them to the clean as arguments, which win over every configuration file and
/// variable: the terminal can have others than this process. The question builds nothing and asks no registry.
fn pin_cargo(root: &Path, command: &mut CleanCommand) -> Result<(), String> {
    let unknown = |reason: String| format!("cargo did not say which folder it would delete: {reason}");
    let mut question = Command::new(CARGO);
    // A toolchain of the project that is not installed is not installed for this either.
    question.args(["metadata", "--no-deps", "--offline", "--format-version", "1"]).current_dir(&command.folder).env("RUSTUP_AUTO_INSTALL", "0");
    let (output, _) = crate::git_command::run_to_end(question, "cargo metadata", Vec::new(), Some(CARGO_TIMEOUT), 64 * 1024 * 1024).map_err(|error| unknown(error.message))?;
    let metadata: serde_json::Value = serde_json::from_slice(&output).map_err(|error| unknown(error.to_string()))?;
    let path = |key: &str| metadata[key].as_str().map(|path| real(Path::new(path)));
    let (Some(target), Some(project)) = (path("target_directory"), path("workspace_root")) else { return Err(unknown("its answer has no target_directory".into())) };
    let own = project.join("target");
    // A link does not compare equal: `target` is its real path by now.
    let asks = |folder: &Path| *folder != own || !project.starts_with(real(root)) || !is_folder_or_missing(&own);
    command.args.extend(["--target-dir".to_owned(), shell_path(&target)?]);
    // An older cargo has no folder of its own for the intermediate files.
    if let Some(build) = path("build_directory") {
        if cfg!(unix) {
            // The quotes inside are TOML's. A task leaves an argument alone that is quoted already.
            command.args.extend(["--config".to_owned(), format!("'build.build-dir=\"{}\"'", shell_path(&build)?)]);
        } else if build != target {
            return Err(format!("its build directory {} cannot be passed to it", build.display()));
        }
        if build != target {
            command.deletes.push(build);
        }
    }
    command.deletes.insert(0, target);
    command.asks = command.deletes.iter().filter(|folder| asks(folder)).cloned().collect();
    Ok(())
}

/// The path without links. What does not exist yet is named below its real parent.
fn real(path: &Path) -> PathBuf {
    let real = fs::canonicalize(path).ok().or_else(|| Some(real(path.parent()?).join(path.file_name()?))).unwrap_or_else(|| path.to_path_buf());
    match real.to_str().and_then(|real| real.strip_prefix(r"\\?\")) {
        // Windows writes a canonical path in a form that tools do not take.
        Some(plain) if cfg!(windows) => plain.into(),
        _ => real,
    }
}

fn is_folder_or_missing(path: &Path) -> bool {
    match fs::symlink_metadata(path) {
        Ok(metadata) => metadata.is_dir(),
        Err(error) => error.kind() == std::io::ErrorKind::NotFound,
    }
}

fn shell_path(path: &Path) -> Result<String, String> {
    let safe = |text: &&str| is_safe(&if cfg!(windows) { text.replace([':', '\\'], "/") } else { (*text).to_owned() });
    path.to_str().filter(safe).map(str::to_owned).ok_or_else(|| format!("the path of {} cannot be passed to it safely", path.display()))
}

/// What changed since the plan, right before the command runs.
pub fn changed(command: &CleanCommand) -> Option<String> {
    let moved = command.deletes.iter().find(|folder| real(folder) != **folder || !is_folder_or_missing(folder));
    moved.map(|folder| format!("{} changed meanwhile", folder.display())).or_else(|| linked_output(&command.program, &command.folder))
}

/// A name out of the project goes to a shell and through `${...}` of tasks: only plain characters may.
fn is_safe(word: &str) -> bool {
    let option = matches!(word, "--build" | "--target" | "-t");
    option || (!word.is_empty() && !word.starts_with('-') && word.chars().all(|character| character.is_alphanumeric() || "_-./ +@".contains(character)))
}

/// The wrapper script of the project or of the nearest folder above it in the workspace, as a relative path.
fn wrapper(root: &Path, folder: &Path, unix: &str, windows: &str) -> Option<String> {
    let (name, separator) = if cfg!(windows) { (windows, '\\') } else { (unix, '/') };
    let above = folder.ancestors().take_while(|above| above.starts_with(root)).position(|above| fs::symlink_metadata(above.join(name)).is_ok_and(|metadata| metadata.is_file()))?;
    let up = if above == 0 { format!(".{separator}") } else { format!("..{separator}").repeat(above) };
    Some(up + name)
}

/// Whether `build` has a cache CMake wrote for the project in `source`.
fn is_cmake_build(source: &Path, build: &Path) -> bool {
    let cache = build.join("CMakeCache.txt");
    if !fs::symlink_metadata(&cache).is_ok_and(|metadata| metadata.is_file()) {
        return false;
    }
    let cache = fs::read(cache).unwrap_or_default();
    let cache = String::from_utf8_lossy(&cache);
    let home = cache.lines().find_map(|line| line.strip_prefix("CMAKE_HOME_DIRECTORY:INTERNAL="));
    home.is_some_and(|home| matches!((fs::canonicalize(home), fs::canonicalize(source)), (Ok(home), Ok(source)) if home == source))
}

fn cmake_builds(source: &Path, folder: &Path, depth: usize, found: &mut Vec<String>) {
    for name in entries(folder).1 {
        let build = folder.join(&name);
        if DEPENDENCIES.contains(&name.as_str()) {
            continue;
        }
        if is_cmake_build(source, &build) {
            let relative = build.strip_prefix(source).expect("below the project").to_string_lossy().replace('\\', "/");
            found.push(relative);
        } else if depth < 2 && (depth > 0 || CMAKE_PARENTS.contains(&name.as_str())) {
            cmake_builds(source, &build, depth + 1, found);
        }
    }
}

/// Whether a rule of the makefile itself names the target `clean`. An included file does not count.
fn has_clean_target(makefile: &str) -> bool {
    makefile.lines().any(|line| {
        let Some((targets, rest)) = line.split_once(':') else { return false };
        // `clean := x`, `clean ::= x` and the recipe lines are no rules.
        !line.starts_with(['\t', '#']) && !rest.trim_start_matches(':').starts_with('=') && !targets.contains('=') && targets.split_whitespace().any(|target| target == "clean")
    })
}

/// The build output of `kinds` that may go, and why the rest stays.
fn removable(folder: &Path, kinds: &[Removable], git: &str) -> (Vec<PathBuf>, Vec<String>) {
    if kinds.is_empty() {
        return Default::default();
    }
    let git = GitRunner::new(git, folder, Default::default());
    let (mut remove, mut kept) = (Vec::new(), Vec::new());
    let versioned = match git.run(&query(["rev-parse", "--is-inside-work-tree"])) {
        Ok(answer) => answer.starts_with(b"true"),
        Err(error) if error.message.contains("not a git repository") => false,
        Err(error) => return (remove, vec![format!("Git could not tell what is build output: {}", error.message)]),
    };
    let (files, folders) = entries(folder);
    let top = |names: &[&str]| folders.iter().filter(|name| names.contains(&name.as_str())).cloned().collect::<Vec<_>>();
    for kind in kinds {
        let (marker, mut candidates) = match kind {
            Removable::JavaScript => ("package.json", top(JAVASCRIPT).into_iter().chain(files.iter().filter(|name| name.ends_with(".tsbuildinfo")).cloned()).collect::<Vec<_>>()),
            Removable::Python(marker) => (marker.as_str(), top(PYTHON).into_iter().chain(folders.iter().filter(|name| name.ends_with(".egg-info")).cloned()).collect()),
            Removable::Zig => ("build.zig", top(ZIG)),
        };
        // These two names are Zig's alone. The others can be anyone's, and only git knows whose.
        if !versioned && *kind == Removable::Zig {
            remove.extend(candidates.iter().map(|name| folder.join(name)));
            continue;
        }
        if !versioned {
            kept.extend(candidates.iter().map(|name| format!("{name}: no Git repository tells whether it is build output")));
            continue;
        }
        let checked = (|| {
            if is_ignored(&git, marker)? {
                return Ok(Err(format!("Git ignores {marker} itself, so it cannot tell what is build output")));
            }
            if matches!(kind, Removable::Python(_)) {
                candidates.extend(python_caches(&git, folder)?);
            }
            candidates.sort();
            candidates.dedup();
            untracked(&git, &candidates, *kind == Removable::Zig).map(Ok)
        })();
        match checked {
            Ok(Ok(allowed)) => {
                for name in candidates {
                    if !allowed.contains(&name) {
                        kept.push(format!("{name}: Git tracks it or does not ignore it"));
                    } else {
                        remove.push(folder.join(name));
                    }
                }
            }
            Ok(Err(reason)) => kept.push(reason),
            Err(GitError { message, .. }) => kept.push(format!("Git could not tell what is build output: {message}")),
        }
    }
    remove.retain(|path| match holds_repository(path) {
        false => true,
        true => {
            kept.push(format!("{}: it holds a Git repository or could not be read", path.strip_prefix(folder).unwrap_or(path).display()));
            false
        }
    });
    remove.sort();
    remove.dedup();
    kept.sort();
    kept.dedup();
    (remove, kept)
}

/// git runs a program the repository names in `core.fsmonitor` to list its files.
fn query<S: Into<String>>(args: impl IntoIterator<Item = S>) -> GitCommand {
    GitCommand::query(["-c", "core.fsmonitor=false"].map(String::from).into_iter().chain(args.into_iter().map(Into::into)))
}

fn is_ignored(git: &GitRunner, name: &str) -> Result<bool, GitError> {
    match git.run(&query(["check-ignore", "-q", "--", name])) {
        Ok(_) => Ok(true),
        Err(error) if error.code == Some(1) => Ok(false),
        Err(error) => Err(error),
    }
}

fn list(git: &GitRunner, args: &[&str], paths: impl Iterator<Item = String>) -> Result<Vec<String>, GitError> {
    let args = ["ls-files", "-z", "--exclude-standard"].into_iter().chain(args.iter().copied()).map(str::to_owned).chain(["--".to_owned()]).chain(paths);
    let output = git.run(&query(args))?;
    Ok(output.split(|byte| *byte == 0).filter(|path| !path.is_empty()).map(|path| String::from_utf8_lossy(path).into_owned()).collect())
}

const IGNORED: &[&str] = &["--others", "--ignored", "--directory"];

/// The caches of the packages below, outside every virtual environment.
fn python_caches(git: &GitRunner, folder: &Path) -> Result<Vec<String>, GitError> {
    let mut caches = list(git, IGNORED, std::iter::empty())?;
    caches.retain_mut(|path| {
        // git ends a folder with a slash.
        let Some(folder_path) = path.strip_suffix('/').map(str::to_owned) else { return false };
        *path = folder_path;
        let mut names: Vec<&str> = path.split('/').collect();
        let last = names.pop().expect("a path has a name");
        let mut above = folder.to_path_buf();
        let outside = names.iter().all(|name| {
            above.push(name);
            !DEPENDENCIES.contains(name) && is_real_folder(&above) && !above.join("pyvenv.cfg").exists()
        });
        outside && PYTHON_ANYWHERE.contains(&last) && is_real_folder(&folder.join(&*path))
    });
    Ok(caches)
}

/// The candidates that git ignores as a whole, or, with `any`, that it only does not track.
fn untracked(git: &GitRunner, candidates: &[String], any: bool) -> Result<HashSet<String>, GitError> {
    let mut allowed: HashSet<String> = HashSet::new();
    // Every package has a cache: bound the command line.
    for candidates in candidates.chunks(200) {
        // The index can spell a name with other capitals than a disk that does not tell them apart.
        let held = list(git, if any { &["--cached"] } else { &["--cached", "--others"] }, candidates.iter().map(|name| format!(":(icase,literal){name}")))?;
        let held: HashSet<String> = held.iter().flat_map(|path| Path::new(path).ancestors()).map(|path| path.to_string_lossy().to_lowercase()).collect();
        let ignored = if any { candidates.to_vec() } else { list(git, IGNORED, candidates.iter().map(|name| format!(":(literal){name}")))? };
        let ignored: HashSet<&str> = ignored.iter().map(|path| path.trim_end_matches('/')).collect();
        allowed.extend(candidates.iter().filter(|name| ignored.contains(name.as_str()) && !held.contains(&name.to_lowercase())).cloned());
    }
    Ok(allowed)
}

/// Whether work of another repository is beneath `path`, which the outer one does not list. A folder that cannot be read
/// to its end counts as one.
fn holds_repository(path: &Path) -> bool {
    if !is_real_folder(path) {
        return false;
    }
    let mut stack = vec![path.to_path_buf()];
    let mut seen = 0;
    while let Some(folder) = stack.pop() {
        let Ok(entries) = fs::read_dir(&folder).and_then(|entries| entries.collect::<Result<Vec<DirEntry>, _>>()) else { return true };
        for entry in entries {
            seen += 1;
            if seen > WALK_LIMIT || entry.file_name() == ".git" {
                return true;
            }
            match entry.file_type() {
                Ok(kind) if kind.is_dir() => stack.push(entry.path()),
                Ok(_) => {}
                Err(_) => return true,
            }
        }
    }
    false
}

/// Removes what the user agreed to and git still allows, and says what failed. A link in the way is not followed:
/// `remove_dir_all` removes the links themselves.
pub fn remove(plan: &Plan, git: &str) -> Vec<String> {
    let (allowed, _) = removable(&plan.folder, &plan.kinds, git);
    let mut failed = Vec::new();
    for path in &plan.remove {
        let result = match fs::symlink_metadata(path) {
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
            _ if !allowed.contains(path) => Err("it changed and was kept".to_owned()),
            Ok(metadata) if metadata.is_dir() => fs::remove_dir_all(path).map_err(|error| error.to_string()),
            Ok(metadata) if metadata.is_file() => fs::remove_file(path).map_err(|error| error.to_string()),
            Ok(_) => Err("it is a link".to_owned()),
            Err(error) => Err(error.to_string()),
        };
        if let Err(reason) = result {
            failed.push(format!("{}: {reason}", path.display()));
        }
    }
    failed
}

#[cfg(test)]
mod tests;
