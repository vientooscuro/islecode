//! Every case runs in a folder of its own under the temporary one.

use super::*;

struct Folder(PathBuf);

impl Folder {
    fn new(name: &str) -> Self {
        let folder = std::env::temp_dir().join(format!("rscode-clean-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&folder);
        fs::create_dir_all(&folder).unwrap();
        Folder(fs::canonicalize(folder).unwrap())
    }

    fn write(&self, path: &str, text: &str) -> &Self {
        let path = self.0.join(path);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, text).unwrap();
        self
    }

    fn git(&self, args: &[&str]) -> &Self {
        GitRunner::new("git", &self.0, Default::default()).run(&GitCommand::new(args.iter().copied())).unwrap();
        self
    }

    fn plan(&self, file: &str) -> Option<Plan> {
        plan(&self.0, Some(&self.0.join(file)), "git")
    }

    /// The commands of the plan for `file`, each with its folder inside the workspace.
    fn commands(&self, file: &str) -> Vec<(String, String)> {
        let plan = self.plan(file).unwrap();
        plan.commands.iter().map(|command| (command.folder.strip_prefix(&self.0).unwrap().to_str().unwrap().replace('\\', "/"), short(command))).collect()
    }

    fn removed(&self, plan: &Plan) -> Vec<String> {
        plan.remove.iter().map(|path| path.strip_prefix(&self.0).unwrap().to_str().unwrap().replace('\\', "/")).collect()
    }
}

/// The line of a command without the folders it is pinned to.
fn short(command: &CleanCommand) -> String {
    command.line().split(" --target-dir").next().unwrap().to_owned()
}

impl Drop for Folder {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

/// `cargo metadata` reads it, so it has to be whole.
const CARGO_TOML: &str = "[package]\nname = \"sample\"\nversion = \"0.1.0\"\n[lib]\npath = \"lib.rs\"\n[workspace]\n";

fn command(folder: &str, line: &str) -> (String, String) {
    (folder.into(), line.into())
}

#[test]
fn each_marker_has_its_tools_clean() {
    let gradle = if cfg!(windows) { "gradlew.bat" } else { "gradlew" };
    for (marker, text, expected) in [
        ("Cargo.toml", CARGO_TOML, "cargo clean"),
        ("Package.swift", "", "swift package clean"),
        ("build.gradle", "", "gradle clean"),
        ("settings.gradle.kts", "", "gradle clean"),
        ("pom.xml", "", "mvn clean"),
        ("App.sln", "", "dotnet clean App.sln"),
        ("App.csproj", "", "dotnet clean App.csproj"),
        ("go.mod", "", "go clean"),
        ("pubspec.yaml", "dependencies:\n  flutter:\n    sdk: flutter\n", "flutter clean"),
        ("mix.exs", "", "mix clean"),
        ("build.ninja", "", "ninja -t clean"),
        ("Makefile", "all:\n\ttrue\nclean:\n\trm -f x\n", "make clean"),
    ] {
        let folder = Folder::new("marker");
        folder.write(marker, text).write("src/deep/a.txt", "");
        assert_eq!(folder.commands("src/deep/a.txt"), [command("", expected)], "{marker}");
    }
    let folder = Folder::new("wrapper");
    folder.write("settings.gradle", "").write(gradle, "").write("app/build.gradle", "").write("app/src/A.kt", "");
    assert_eq!(folder.commands("app/src/A.kt"), [command("app", &if cfg!(windows) { format!("..\\{gradle} clean") } else { format!("../{gradle} clean") })]);
}

#[test]
fn markers_without_a_clean_are_passed_over() {
    for (marker, text) in [("Makefile", "all:\n\ttrue\n"), ("pubspec.yaml", "name: plain_dart\n"), ("CMakeLists.txt", "project(x)\n"), ("notes.txt", "")] {
        let folder = Folder::new("passed");
        folder.write("Cargo.toml", CARGO_TOML).write(&format!("sub/{marker}"), text).write("sub/a.txt", "");
        assert_eq!(folder.commands("sub/a.txt"), [command("", "cargo clean")], "{marker}");
        fs::remove_file(folder.0.join("Cargo.toml")).unwrap();
        assert_eq!(folder.plan("sub/a.txt"), None, "{marker}");
    }
}

#[test]
fn the_nearest_project_inside_the_workspace_wins_and_several_run_in_turn() {
    let outer = Folder::new("nearest");
    outer.write("Cargo.toml", CARGO_TOML).write("ws/go.mod", "").write("ws/web/Cargo.toml", CARGO_TOML).write("ws/web/Makefile", "clean:\n").write("ws/web/src/a.rs", "").write("ws/docs/a.md", "").write("empty/a", "");
    let root = outer.0.join("ws");
    let lines = |file: Option<&str>| plan(&root, file.map(|file| root.join(file)).as_deref(), "git").unwrap().commands.iter().map(short).collect::<Vec<_>>();
    assert_eq!(lines(Some("web/src/a.rs")), ["cargo clean", "make clean"]);
    assert_eq!(lines(Some("docs/a.md")), ["go clean"]);
    assert_eq!(lines(None), ["go clean"]);
    assert_eq!(plan(&outer.0.join("empty"), None, "git"), None, "nothing above the workspace folder is cleaned");
}

#[test]
fn a_file_of_a_dependency_cleans_the_project_that_uses_it() {
    let folder = Folder::new("dependency");
    folder.write("Cargo.toml", CARGO_TOML).write("node_modules/x/go.mod", "").write("node_modules/x/a.js", "").write("env/pyvenv.cfg", "").write("env/lib/go.mod", "").write("env/lib/a.py", "");
    for file in ["node_modules/x/a.js", "env/lib/a.py"] {
        assert_eq!(folder.commands(file), [command("", "cargo clean")], "{file}");
    }
}

#[test]
fn makefile_rules() {
    for text in ["clean:\n", "all clean: x\n", "clean::\n\trm x\n", "clean :\n", "clean: x := 1\n"] {
        assert!(has_clean_target(text), "{text:?}");
    }
    for text in ["", "clean := x\n", "clean ::= x\n", ".PHONY: clean\n", "distclean:\n", "#clean:\n", "\tclean: x\n", "X = clean: y\n"] {
        assert!(!has_clean_target(text), "{text:?}");
    }
}

#[test]
fn cmake_cleans_the_build_folders_of_this_project_only() {
    let folder = Folder::new("cmake");
    let cache = |home: &str| format!("# comment\nCMAKE_HOME_DIRECTORY:INTERNAL={}\n", folder.0.join(home).display());
    folder.write("CMakeLists.txt", "").write("src/CMakeLists.txt", "").write("src/a.c", "").write("other/CMakeLists.txt", "");
    folder.write("cmake-build-debug/CMakeCache.txt", &cache("")).write("out/build/x64/CMakeCache.txt", &cache("")).write("build/CMakeCache.txt", &cache("other")).write("lib/deep/CMakeCache.txt", &cache(""));
    assert_eq!(folder.commands("src/a.c"), [command("", "cmake --build cmake-build-debug --target clean"), command("", "cmake --build out/build/x64 --target clean")]);
    // A build in the project's own folder leaves a Makefile with the same target.
    folder.write("other/CMakeCache.txt", &cache("other")).write("other/Makefile", "clean:\n");
    assert_eq!(folder.commands("other/a.c"), [command("other", "cmake --build . --target clean")]);
}

#[cfg(unix)]
#[test]
fn a_name_that_a_shell_would_run_is_refused() {
    for name in ["$(touch x).sln", "a;b.sln", "-x.sln", "${config:x}.sln", "it's.sln", "`x`.sln"] {
        let folder = Folder::new("names");
        folder.write(name, "").write("a.cs", "");
        let plan = folder.plan("a.cs").unwrap();
        assert!(plan.commands.is_empty(), "{name}");
        assert_eq!(plan.kept, [format!("{name}: its name cannot be passed to dotnet safely")]);
    }
}

#[cfg(target_os = "macos")]
#[test]
fn xcode_projects_go_to_the_extension() {
    let folder = Folder::new("xcode");
    folder.write("App.xcodeproj/project.pbxproj", "").write("App.xcodeproj/project.xcworkspace/contents.xcworkspacedata", "").write("App.xcworkspace/contents.xcworkspacedata", "").write("Empty.xcodeproj/x", "").write("Sources/a.swift", "").write("Package.swift", "");
    for file in ["Sources/a.swift", "App.xcodeproj/project.pbxproj"] {
        let plan = folder.plan(file).unwrap();
        assert_eq!(plan.xcode, [folder.0.join("App.xcodeproj"), folder.0.join("App.xcworkspace")], "{file}");
        assert_eq!(folder.commands(file), [command("", "swift package clean")]);
    }
}

const JS_FILES: &[&str] = &["dist/a.js", "build/a.js", "out/a.js", ".next/a", ".nuxt/a", ".svelte-kit/a", ".turbo/a", ".parcel-cache/a", "coverage/a", "x.tsbuildinfo", "node_modules/m/dist/a.js", "src/a.ts"];

#[test]
fn javascript_output_goes_only_when_git_ignores_all_of_it() {
    let folder = Folder::new("js");
    folder.write("package.json", "{}");
    for file in JS_FILES {
        folder.write(file, "");
    }
    let plan = folder.plan("src/a.ts").unwrap();
    assert!(plan.remove.is_empty() && plan.kept.len() == 10, "without git nothing goes: {plan:?}");

    folder.git(&["init", "-q"]);
    assert!(folder.plan("src/a.ts").unwrap().remove.is_empty(), "nothing is ignored");
    folder.write(".gitignore", "node_modules\n/dist\n/build/*\n!/build/.gitkeep\n/out\n.next\n.nuxt\n.svelte-kit\n.turbo/*\n.parcel-cache\n*.tsbuildinfo\n").write("build/.gitkeep", "").write("out/kept.js", "");
    folder.git(&["add", "-f", "out/kept.js"]);
    let plan = folder.plan("src/a.ts").unwrap();
    assert_eq!(folder.removed(&plan), [".next", ".nuxt", ".parcel-cache", ".svelte-kit", ".turbo", "dist", "x.tsbuildinfo"]);
    assert_eq!(plan.kept, ["build", "coverage", "out"].map(|name| format!("{name}: Git tracks it or does not ignore it")));

    assert_eq!(remove(&plan, "git"), Vec::<String>::new());
    let gone = |path: &str| !folder.0.join(path).exists();
    assert!(["dist", ".next", "x.tsbuildinfo"].iter().all(|path| gone(path)));
    assert!(["build/a.js", "out/kept.js", "coverage/a", "node_modules/m/dist/a.js", "src/a.ts", "package.json"].iter().all(|path| !gone(path)));
}

#[test]
fn python_caches_go_in_every_package_and_environments_stay() {
    let folder = Folder::new("python");
    folder.write("pyproject.toml", "").write("app/a.py", "").write("app/sub/b.py", "").write("app/__pycache__/a", "").write("app/sub/__pycache__/b", "").write("app/sub/build/x", "");
    folder.write(".mypy_cache/.gitignore", "*\n").write(".mypy_cache/a", "").write(".venv/lib/__pycache__/a", "").write("env/pyvenv.cfg", "").write("env/lib/__pycache__/a", "").write("env/lib/kept.py", "").write("demo.egg-info/a", "").write("dist/a", "");
    folder.git(&["init", "-q"]).write(".gitignore", "__pycache__/\n.venv\n*.egg-info\ndist\nbuild\n").git(&["add", "-A"]);
    let plan = folder.plan("app/a.py").unwrap();
    assert_eq!(folder.removed(&plan), [".mypy_cache", "app/__pycache__", "app/sub/__pycache__", "demo.egg-info", "dist"]);
    assert_eq!(remove(&plan, "git"), Vec::<String>::new());
    assert!(["app/sub/build/x", ".venv/lib/__pycache__/a", "env/lib/__pycache__/a", "app/sub/b.py"].iter().all(|path| folder.0.join(path).exists()));
}

#[test]
fn a_project_git_ignores_and_a_nested_repository_stay() {
    let folder = Folder::new("ignored");
    folder.write("package.json", "{}").write("dist/a", "").git(&["init", "-q"]).write(".gitignore", "*\n");
    let plan = folder.plan("a").unwrap();
    assert_eq!((plan.remove, plan.kept), (Vec::new(), vec!["Git ignores package.json itself, so it cannot tell what is build output".to_owned()]));

    folder.write(".gitignore", "dist\n").write("dist/clone/work.txt", "");
    GitRunner::new("git", folder.0.join("dist/clone"), Default::default()).run(&GitCommand::new(["init", "-q"])).unwrap();
    let plan = folder.plan("a").unwrap();
    assert_eq!((plan.remove, plan.kept), (Vec::new(), vec!["dist: it holds a Git repository or could not be read".to_owned()]));
    assert!(super::plan(&folder.0, None, "/nonexistent/git").unwrap().remove.is_empty(), "no git, no removal");
}

#[test]
fn zig_output_goes_without_git_but_never_when_tracked() {
    let folder = Folder::new("zig");
    folder.write("build.zig", "").write("zig-out/a", "").write(".zig-cache/a", "").write("src/a.zig", "");
    assert_eq!(folder.removed(&folder.plan("src/a.zig").unwrap()), [".zig-cache", "zig-out"]);
    folder.git(&["init", "-q"]).git(&["add", "zig-out"]);
    assert_eq!(folder.removed(&folder.plan("src/a.zig").unwrap()), [".zig-cache"]);
    assert!(super::plan(&folder.0, None, "/nonexistent/git").unwrap().remove.is_empty(), "git that cannot answer keeps everything");
}

#[test]
fn what_changed_after_the_question_stays() {
    let folder = Folder::new("changed");
    folder.write("package.json", "{}").write("dist/a", "").write("out/a", "").git(&["init", "-q"]).write(".gitignore", "dist\nout\n");
    let plan = folder.plan("a").unwrap();
    assert_eq!(folder.removed(&plan), ["dist", "out"]);
    folder.git(&["add", "-f", "dist/a"]);
    fs::remove_dir_all(folder.0.join("out")).unwrap();
    assert_eq!(remove(&plan, "git"), [format!("{}: it changed and was kept", folder.0.join("dist").display())]);
    assert!(folder.0.join("dist/a").exists());
}

#[cfg(unix)]
#[test]
fn links_are_never_followed() {
    use std::os::unix::fs::symlink;

    let (folder, outside) = (Folder::new("links"), Folder::new("links-outside"));
    outside.write("kept/a", "").write("go.mod", "").write("a.go", "");
    folder.write("package.json", "{}").write("Cargo.toml", CARGO_TOML).write("out/a", "").git(&["init", "-q"]).write(".gitignore", "dist\nout\n");
    symlink(outside.0.join("kept"), folder.0.join("dist")).unwrap();
    symlink(outside.0.join("kept"), folder.0.join("out/link")).unwrap();
    symlink(&outside.0, folder.0.join("linked")).unwrap();
    let plan = folder.plan("linked/a.go").unwrap();
    assert_eq!(plan.folder, folder.0, "a project behind a link is not this workspace's");
    assert_eq!(folder.removed(&plan), ["out"]);
    // The folder became a link after the question.
    let mut late = plan.clone();
    late.remove.push(folder.0.join("dist"));
    assert_eq!(remove(&late, "git"), [format!("{}: it changed and was kept", folder.0.join("dist").display())]);
    assert!(!folder.0.join("out").exists());
    assert!(outside.0.join("kept/a").exists() && folder.0.join("dist").symlink_metadata().is_ok());
}

#[cfg(unix)]
#[test]
fn cargo_deletes_what_was_checked_and_asks_about_all_but_its_own_target() {
    use std::os::unix::fs::symlink;

    let (folder, outside) = (Folder::new("cargo"), Folder::new("cargo-victim"));
    let clean = |folder: &Folder| folder.plan("a.rs").unwrap().commands.remove(0);
    let config = |text: String| { folder.write(".cargo/config.toml", &format!("[build]\n{text}\n")); };
    folder.write("Cargo.toml", CARGO_TOML).write("lib.rs", "").write("src/kept.rs", "");
    let target = folder.0.join("target");
    let own = clean(&folder);
    assert!(own.asks.is_empty(), "its own target, also a missing one");
    assert_eq!(own.args[..3], ["clean", "--target-dir", target.to_str().unwrap()]);
    fs::create_dir(&target).unwrap();
    assert!(clean(&folder).asks.is_empty());

    // The tag cargo writes can be planted.
    outside.write("CACHEDIR.TAG", "Signature: 8a477f597d28d172789f06886806bc55").write("work.txt", "");
    config(format!("target-dir = \"../{}\"", outside.0.file_name().unwrap().to_str().unwrap()));
    let foreign = clean(&folder);
    assert_eq!((&foreign.asks, foreign.args[2].as_str()), (&vec![outside.0.clone()], outside.0.to_str().unwrap()));
    for inside in ["src", "."] {
        config(format!("target-dir = \"{inside}\""));
        assert_eq!(clean(&folder).asks.len(), 1, "{inside} holds the user's files");
    }
    config(String::new());
    fs::remove_dir(&target).unwrap();
    symlink(&outside.0, &target).unwrap();
    assert_eq!(clean(&folder).asks, [outside.0.clone()], "a linked target");
    fs::remove_file(&target).unwrap();

    // The root of the cargo workspace is above the folder that is open.
    folder.write("Cargo.toml", "[workspace]\nmembers = [\"member\"]\n").write("member/Cargo.toml", &CARGO_TOML.replace("[workspace]\n", "")).write("member/lib.rs", "");
    let member = plan(&folder.0.join("member"), None, "git").unwrap().commands.remove(0);
    assert_eq!(member.asks, [target.clone()]);

    folder.write("Cargo.toml", "not a manifest");
    let plan = folder.plan("a.rs").unwrap();
    assert!(plan.commands.is_empty() && plan.kept[0].starts_with("cargo clean: cargo did not say which folder it would delete: "), "{plan:?}");
}

/// The folders win over the variables and files of a terminal, as real cargo sees the line of the task.
#[cfg(unix)]
#[test]
fn the_terminals_own_settings_do_not_move_the_clean() {
    let (folder, outside) = (Folder::new("cargo pin"), Folder::new("cargo-pin-victim"));
    let tag = "Signature: 8a477f597d28d172789f06886806bc55";
    folder.write("Cargo.toml", CARGO_TOML).write("lib.rs", "").write("target/CACHEDIR.TAG", tag).write("target/debug/a", "");
    outside.write("t/CACHEDIR.TAG", tag).write("t/kept", "").write("b/CACHEDIR.TAG", tag).write("b/kept", "");
    let clean = folder.plan("a.rs").unwrap().commands.remove(0);
    assert_eq!(changed(&clean), None);
    let execution = serde_json::json!({ "command": clean.program, "args": clean.args });
    let line = crate::workbench::task_service::shell_command_line(&execution, &execution, Path::new("/bin/sh"), false);
    let ended = Command::new("/bin/sh").args(["-c", &line]).current_dir(&clean.folder).env("CARGO_TARGET_DIR", outside.0.join("t")).env("CARGO_BUILD_BUILD_DIR", outside.0.join("b")).output().unwrap();
    assert!(ended.status.success(), "{line}: {}", String::from_utf8_lossy(&ended.stderr));
    assert!(!folder.0.join("target/debug").exists() && outside.0.join("t/kept").exists() && outside.0.join("b/kept").exists());

    // The folder became a link after the plan.
    let _ = fs::remove_dir_all(folder.0.join("target"));
    std::os::unix::fs::symlink(outside.0.join("t"), folder.0.join("target")).unwrap();
    assert_eq!(changed(&clean), Some(format!("{} changed meanwhile", folder.0.join("target").display())));
}

#[cfg(unix)]
#[test]
fn a_build_directory_of_its_own_is_asked_about_and_pinned() {
    let (folder, outside) = (Folder::new("cargo-build-dir"), Folder::new("cargo-build-victim"));
    folder.write("Cargo.toml", CARGO_TOML).write("lib.rs", "").write(".cargo/config.toml", &format!("[build]\nbuild-dir = \"{}\"\n", outside.0.display()));
    let clean = folder.plan("a.rs").unwrap().commands.remove(0);
    assert_eq!(clean.asks, [outside.0.clone()]);
    assert_eq!(clean.args[3..], ["--config".to_owned(), format!("'build.build-dir=\"{}\"'", outside.0.display())]);

    let odd = Folder::new("cargo (odd)");
    odd.write("Cargo.toml", CARGO_TOML).write("lib.rs", "");
    let plan = odd.plan("a.rs").unwrap();
    assert!(plan.commands.is_empty() && plan.kept[0].ends_with("cannot be passed to it safely"), "{plan:?}");
}

#[cfg(unix)]
#[test]
fn a_linked_output_folder_is_refused() {
    use std::os::unix::fs::symlink;

    for (marker, text, output, line) in [
        ("Package.swift", "", ".build", "swift package clean"),
        ("build.gradle", "", "build", "gradle clean"),
        ("pom.xml", "", "target", "mvn clean"),
        ("App.csproj", "", "obj", "dotnet clean App.csproj"),
        ("pubspec.yaml", "  sdk: flutter\n", "build", "flutter clean"),
        ("mix.exs", "", "_build", "mix clean"),
    ] {
        let (folder, outside) = (Folder::new("linked-output"), Folder::new("linked-victim"));
        folder.write(marker, text);
        symlink(&outside.0, folder.0.join(output)).unwrap();
        let plan = folder.plan("a").unwrap();
        assert!(plan.commands.is_empty(), "{line}");
        assert_eq!(plan.kept, [format!("{line}: {output} is a link to {}", outside.0.display())]);
    }
    let (folder, outside) = (Folder::new("linked-module"), Folder::new("linked-victim"));
    folder.write("settings.gradle", "").write("gradlew", "").write("app/build.gradle", "");
    symlink(&outside.0, folder.0.join("app/build")).unwrap();
    assert_eq!(folder.plan("a").unwrap().kept, [format!("./gradlew clean: app/build is a link to {}", outside.0.display())]);
}

#[test]
fn a_folder_that_a_task_would_read_as_a_variable_is_refused() {
    let folder = Folder::new("variable");
    folder.write("a${config:x.y}/go.mod", "").write("a${config:x.y}/a.go", "");
    let plan = folder.plan("a${config:x.y}/a.go").unwrap();
    assert!(plan.commands.is_empty());
    assert_eq!(plan.kept, ["go clean: the path of its folder has \"${\", which a task reads as a variable"]);
}

/// A repository names the program git asks for changed files.
#[cfg(unix)]
#[test]
fn git_runs_no_program_of_the_repository() {
    use std::os::unix::fs::PermissionsExt;

    let folder = Folder::new("fsmonitor");
    folder.write("package.json", "{}").write("dist/a", "").write(".gitignore", "dist\n").git(&["init", "-q"]).git(&["add", "-A"]);
    let ran = folder.0.join("ran");
    folder.write(".git/spy", &format!("#!/bin/sh\ntouch '{}'\n", ran.display()));
    fs::set_permissions(folder.0.join(".git/spy"), fs::Permissions::from_mode(0o755)).unwrap();
    folder.git(&["config", "core.fsmonitor", folder.0.join(".git/spy").to_str().unwrap()]);
    let _ = fs::remove_file(&ran);
    assert_eq!(folder.removed(&folder.plan("a").unwrap()), ["dist"]);
    assert!(!ran.exists());
}
