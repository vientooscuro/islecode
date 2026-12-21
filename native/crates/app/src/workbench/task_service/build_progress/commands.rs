//! Keep only the tool name. Command lines and arguments stay in the terminal.

use super::{Task, Value};

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum Tool {
    Task,
    Swift,
    Cargo,
    CMake,
    Ninja,
    Gradle,
    Maven,
    Python,
    Bazel,
    Go,
    DotNet,
    Node,
    TypeScript,
    Make,
    Cpp,
    Rust,
    Java,
    Kotlin,
    CSharp,
}

impl Tool {
    pub(super) fn label(self) -> &'static str {
        match self {
            Self::Task => "Build",
            Self::Swift => "SwiftPM",
            Self::Cargo => "Cargo",
            Self::CMake => "CMake",
            Self::Ninja => "Ninja",
            Self::Gradle => "Gradle",
            Self::Maven => "Maven",
            Self::Python => "Python",
            Self::Bazel => "Bazel",
            Self::Go => "Go",
            Self::DotNet => ".NET",
            Self::Node => "JavaScript",
            Self::TypeScript => "TypeScript",
            Self::Make => "Make",
            Self::Cpp => "C/C++",
            Self::Rust => "Rust",
            Self::Java => "Java",
            Self::Kotlin => "Kotlin",
            Self::CSharp => "C#",
        }
    }
}

const MAX_WORDS: usize = 64;
const MAX_BYTES: usize = 8192;

pub(super) fn task(task: &Task, execution: &Value) -> Option<Tool> {
    // task.contribution.ts takes both forms of TaskGroup.Build. An explicit
    // group wins even when an extension supplies its own build runner.
    let group = task.group.as_ref();
    if task.is_background || group.is_some_and(|g| g.as_str().or_else(|| g["_id"].as_str()).or_else(|| g["kind"].as_str()) != Some("build")) {
        return None;
    }
    let detected = if task.definition["type"] == "swift" {
        // SwiftTaskProvider.ts createSwiftTask also uses CustomExecution.
        let args = &task.definition["args"];
        (args[0] == "build" || (args.is_null() && (task.name == "Build All" || task.name.starts_with("Build All ")))).then_some(Tool::Swift)
    } else if let Some(line) = execution["commandLine"].as_str() {
        shell(line)
    } else {
        structured(execution)
    };
    detected.or(group.map(|_| Tool::Task))
}

fn structured(execution: &Value) -> Option<Tool> {
    fn word(value: &Value) -> Option<&str> {
        value.as_str().or_else(|| value["value"].as_str())
    }
    let process = word(&execution["process"]);
    let tool = process.or_else(|| word(&execution["command"]))?;
    let args = execution["args"].as_array().map_or(&[][..], Vec::as_slice);
    let mut words = [""; MAX_WORDS];
    let mut budget = MAX_BYTES.checked_sub(tool.len())?;
    if process.is_none() && compound(tool) {
        return None;
    }
    for (word_out, value) in words.get_mut(..args.len())?.iter_mut().zip(args) {
        let raw = word(value)?;
        budget = budget.checked_sub(raw.len())?;
        if process.is_none() && compound(raw) {
            return None;
        }
        *word_out = unquote(raw);
    }
    classify(unquote(tool), &words[..args.len()])
}

fn unquote(word: &str) -> &str {
    word.strip_prefix('"').and_then(|s| s.strip_suffix('"'))
        .or_else(|| word.strip_prefix('\'').and_then(|s| s.strip_suffix('\'')))
        .unwrap_or(word)
}

fn compound(line: &str) -> bool {
    line.contains(['\n', '\r', ';', '&', '|', '<', '>', '`']) || line.contains("$(")
}

// Only direct invocations. Preserve quoted paths and argument boundaries
// without expanding variables, evaluating substitutions or following pipes.
pub(super) fn shell(mut line: &str) -> Option<Tool> {
    if line.len() > MAX_BYTES || compound(line) {
        return None;
    }
    let mut words = [""; MAX_WORDS];
    let mut count = 0;
    loop {
        line = line.trim_start_matches([' ', '\t']);
        if line.is_empty() || line.starts_with('#') {
            break;
        }
        let mut quote = None;
        let end = line.bytes().position(|c| match (quote, c) {
            (None, b' ' | b'\t') => true,
            (None, b'\'' | b'"') => { quote = Some(c); false }
            (Some(q), _) if q == c => { quote = None; false }
            _ => false,
        });
        if quote.is_some() {
            return None;
        }
        let (word, rest) = line.split_at(end.unwrap_or(line.len()));
        line = rest;
        if count == 0 && word.split_once('=').is_some_and(|(name, _)| {
            name.starts_with(|c: char| c.is_ascii_alphabetic() || c == '_') && name.bytes().all(|b| b == b'_' || b.is_ascii_alphanumeric())
        }) {
            continue;
        }
        *words.get_mut(count)? = unquote(word);
        count += 1;
    }
    let (&tool, args) = words[..count].split_first()?;
    classify(tool, args)
}

// A project passed to "-p build" or a Gradle exclusion "-x assemble"
// is not a build goal. Stop at the separator for arguments to a program.
fn goals<'a>(args: &'a [&str], takes_value: &'static [&str]) -> impl Iterator<Item = &'a str> {
    let mut skip = false;
    args.iter().copied().take_while(|word| *word != "--").filter(move |word| {
        if skip {
            skip = false;
            return false;
        }
        skip = takes_value.contains(word);
        !word.starts_with('-')
    })
}

fn classify(tool: &str, args: &[&str]) -> Option<Tool> {
    let exe = tool.rsplit(['/', '\\']).next()?;
    let exe = exe.strip_suffix(".exe").or_else(|| exe.strip_suffix(".cmd")).or_else(|| exe.strip_suffix(".bat")).unwrap_or(exe);
    // javac -h takes an output directory for native headers.
    if (exe != "javac" && args.contains(&"-h"))
        || args.iter().any(|s| matches!(*s, "-help" | "--help" | "/?" | "--version" | "-version" | "--watch" | "--dry-run")) {
        return None;
    }
    let first = args.first().copied().unwrap_or_default();
    let has_input = |options: &'static [&str], source: fn(&str) -> bool| {
        goals(args, options).any(|arg| match arg.strip_prefix('@') {
            Some(file) => !file.is_empty(),
            None => !arg.is_empty() && source(arg),
        })
    };
    let compiler = exe.rsplit_once('-')
        .filter(|(_, version)| !version.is_empty() && version.bytes().all(|b| b.is_ascii_digit() || b == b'.'))
        .map_or(exe, |(name, _)| name);
    match exe {
        "swift" => (first == "build").then_some(Tool::Swift),
        "cargo" => {
            let mut commands = goals(args, &["--color", "--config", "--manifest-path", "--target-dir", "--target", "-C", "-Z"]);
            let command = commands.find(|arg| !arg.starts_with('+'))?;
            // The cargo-gc wrapper used by this project keeps the normal subcommand.
            let command = if command == "gc" { commands.next()? } else { command };
            matches!(command, "build" | "b" | "check" | "c").then_some(Tool::Cargo)
        }
        "cmake" => (first == "--build").then_some(Tool::CMake),
        "bazel" | "bazelisk" => (goals(args, &["--output_base", "--output_user_root", "--bazelrc"]).next()? == "build").then_some(Tool::Bazel),
        "ninja" | "ninja-build" | "make" | "gmake" => {
            let ninja = exe.starts_with("ninja");
            if args.contains(&"-n") || (!ninja && args.contains(&"-v")) || (ninja && args.iter().any(|arg| arg.starts_with("-t"))) {
                return None;
            }
            let mut targets = goals(args, &["-C", "-f", "--file", "--directory"]).filter(|arg| !arg.bytes().all(|b| b.is_ascii_digit() || b == b'.'));
            (!matches!(targets.next(), Some("help" | "test" | "check" | "run" | "clean")) || targets.any(|t| matches!(t, "all" | "build")))
                .then_some(if ninja { Tool::Ninja } else { Tool::Make })
        }
        "gradle" | "gradlew" => {
            let flags = &[
                "-p", "--project-dir", "-x", "--exclude-task", "--task", "-I", "--init-script", "-g", "--gradle-user-home", "--include-build",
                "-b", "--build-file", "--console", "--max-workers", "-P", "--project-prop", "-D", "--system-prop", "--project-cache-dir",
            ];
            let build = goals(args, flags).any(|arg| {
                let goal = arg.rsplit(':').next().unwrap_or_default();
                matches!(goal, "build" | "classes" | "jar" | "bootJar" | "war") || goal.starts_with("assemble")
                    || goal.starts_with("bundle")
                    || goal.starts_with("compile") && (goal.contains("Kotlin") || goal.ends_with("Java") || goal.ends_with("JavaWithJavac"))
            });
            (build && !args.iter().any(|a| matches!(*a, "-m" | "-t" | "--continuous"))).then_some(Tool::Gradle)
        }
        "mvn" | "mvnw" | "mvnd" => {
            let flags = &[
                "-f", "--file", "-pl", "--projects", "-P", "--activate-profiles", "-s", "--settings", "-T", "--threads",
                "-rf", "--resume-from", "-D", "--define", "-l", "--log-file",
            ];
            goals(args, flags).any(|g| matches!(g, "compile" | "compiler:compile" | "package" | "verify" | "install")).then_some(Tool::Maven)
        }
        "go" => (goals(args, &["-C"]).next()? == "build").then_some(Tool::Go),
        "dotnet" => matches!(first, "build" | "publish" | "pack" | "msbuild").then_some(Tool::DotNet),
        "tsc" => (matches!(first, "-b" | "--build") && !args.contains(&"-w")).then_some(Tool::TypeScript),
        "vite" => (first == "build").then_some(Tool::Node),
        "webpack" | "webpack-cli" => (!matches!(first, "serve" | "server" | "s" | "watch" | "version" | "info" | "help") && !args.contains(&"-w")).then_some(Tool::Node),
        "npm" | "pnpm" | "yarn" | "bun" | "node" => {
            if exe == "node" && first != "--run" {
                return None;
            }
            let mut names = goals(args, &["--prefix", "--cwd", "-C", "-w", "--workspace", "--filter", "-F"]);
            let script = match names.next()? {
                "run" | "run-script" => names.next()?,
                name if exe != "npm" => name,
                _ => return None,
            };
            matches!(script.split(':').next(), Some("build" | "compile")).then_some(Tool::Node)
        }
        _ if matches!(compiler, "clang" | "clang++" | "gcc" | "g++" | "c++" | "cc" | "cl") => {
            let options = &["-I", "-L", "-D", "-o", "-x", "-isystem", "-isysroot", "-include", "-target", "-arch", "-MF", "-MT", "/I", "/Fo"];
            has_input(options, |file| {
                matches!(file.rsplit_once('.'), Some((_, "c" | "C" | "cc" | "cpp" | "cxx" | "cppm" | "m" | "mm" | "o" | "obj" | "s" | "S")))
            }).then_some(Tool::Cpp)
        }
        "rustc" => {
            if args.iter().any(|arg| matches!(arg.split('=').next(), Some("--print" | "--explain" | "--pretty" | "-Zunpretty"))) {
                return None;
            }
            let options = &["-o", "-L", "-l", "-C", "--out-dir", "--crate-name", "--crate-type", "--target", "--extern", "--sysroot", "--emit", "--cfg"];
            has_input(options, |file| file.ends_with(".rs")).then_some(Tool::Rust)
        }
        "javac" => {
            let options = &["-h", "-d", "-s", "-cp", "-classpath", "--class-path", "-sourcepath", "--source-path", "-processorpath", "--module-path"];
            has_input(options, |file| file.ends_with(".java")).then_some(Tool::Java)
        }
        "kotlinc" | "kotlinc-jvm" => {
            if args.iter().any(|arg| matches!(arg.split('=').next(), Some("-e" | "-expression" | "-script"))) {
                return None;
            }
            // Kotlin also accepts source directories. With no sources it can enter a REPL.
            let options = &["-cp", "-classpath", "-d", "-module-name", "-jvm-target", "-jdk-home", "-kotlin-home", "-language-version", "-api-version", "-P"];
            has_input(options, |file| !file.ends_with(".jar") && !file.ends_with(".kts")).then_some(Tool::Kotlin)
        }
        "csc" => has_input(&[], |file| file.ends_with(".cs")).then_some(Tool::CSharp),
        _ => python(exe, args).then_some(Tool::Python),
    }
}

fn python(exe: &str, mut args: &[&str]) -> bool {
    let versioned = |name: &str, prefix: &str| name.strip_prefix(prefix).is_some_and(|v| v.bytes().all(|c| c.is_ascii_digit() || c == b'.'));
    let frontend = if exe == "py" || versioned(exe, "python") || versioned(exe, "pypy") {
        while let [flag, rest @ ..] = args {
            if !matches!(*flag, "-I" | "-B" | "-s" | "-S" | "-E" | "-u" | "-O") && !(exe == "py" && versioned(flag, "-3")) {
                break;
            }
            args = rest;
        }
        match args {
            ["-m", "build" | "compileall" | "py_compile", ..] => return true,
            ["-m", module, rest @ ..] => {
                args = rest;
                *module
            }
            [path, command, ..] if path.rsplit(['/', '\\']).next() == Some("setup.py") => {
                return matches!(*command, "bdist_wheel" | "sdist" | "build" | "build_ext");
            }
            _ => return false,
        }
    } else {
        exe
    };
    if versioned(frontend, "pip") {
        return args.first() == Some(&"wheel");
    }
    matches!(frontend, "uv" | "poetry" | "hatch" | "pdm" | "maturin")
        && goals(args, &["-C", "--directory", "--project", "-P", "--config-file", "--python"]).next() == Some("build")
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn build_progress_recognizes_quoted_paths_wrappers_and_build_goals() {
        for (line, expected) in [
            ("cargo +nightly --color always build", Tool::Cargo),
            ("CARGO_TERM_COLOR=always cargo build", Tool::Cargo),
            ("cargo gc build -p app --release", Tool::Cargo),
            ("cargo --config net.offline=true check --workspace", Tool::Cargo),
            ("./gradlew --no-daemon -p App clean :kit:assembleDebug", Tool::Gradle),
            (r#""C:\Dev Tools\gradlew.bat" :lib:compileKotlin"#, Tool::Gradle),
            ("gradle --console plain :lib:compileJava", Tool::Gradle),
            ("gradle :shared:compileKotlinJvm", Tool::Gradle),
            ("mvn -B clean package", Tool::Maven),
            ("./mvnw -f 'app settings/pom.xml' -pl core verify -DskipTests", Tool::Maven),
            ("mvnw.cmd -DskipTests install", Tool::Maven),
            ("'tools/Python 3.13/python3.13' -I -m build --wheel", Tool::Python),
            ("python3 -m pip wheel .", Tool::Python),
            ("py -3.12 -m build", Tool::Python),
            ("python setup.py build_ext", Tool::Python),
            ("pip3 wheel .", Tool::Python),
            ("uv --project tools build", Tool::Python),
            ("poetry build -f wheel", Tool::Python),
            ("hatch build", Tool::Python),
            ("cmake --build 'out dir' --target app", Tool::CMake),
            ("ninja -C build", Tool::Ninja),
            ("bazel --output_base ./out build //app", Tool::Bazel),
            ("swift build -c release", Tool::Swift),
            ("go build ./...", Tool::Go),
            ("dotnet build App.sln", Tool::DotNet),
            ("npm run build", Tool::Node),
            ("pnpm --filter lib run build:dev", Tool::Node),
            ("yarn build", Tool::Node),
            ("bun run build", Tool::Node),
            ("node --run build", Tool::Node),
            ("tsc --build", Tool::TypeScript),
            ("make -j8 all", Tool::Make),
            ("clang++ -o app main.cpp", Tool::Cpp),
            ("g++-14 -c main.cc", Tool::Cpp),
            ("javac App.java", Tool::Java),
            ("kotlinc App.kt", Tool::Kotlin),
            ("csc Program.cs", Tool::CSharp),
        ] {
            assert_eq!(shell(line), Some(expected), "{line}");
        }
    }

    #[test]
    fn build_progress_ignores_nonbuild_and_compound_commands() {
        for line in [
            "echo cargo build", "echo ok && cargo build", "swift build | cat", "cargo build &", "cargo build; echo ok", "cargo build\npwd", "cargo build \"",
            "cargo run -- build", "cargo gc test", "1=foo cargo build", "cargo test", "cargo --config build test", "ninja -C build -t commands",
            "make -j 8 test", "make -j test", "make -v", "go run build", "swift test",
            "gradle test", "./gradlew --project-dir build test", "gradle test -x assemble", "gradle help --task build", "gradle test # build",
            "mvn -B test", "./mvnw -pl install test", "python", "python -c 'print(1)' -m build", "python test.py -m build", "python -m pip install build",
            "pip3 install build", "uv run build", "npm start", "node build", "node run build",
            "yarn run test build", "bun run dev", "tsc --watch", "dotnet test",
            "kotlinc -script build.kts", "clang++ --version", "g++ -v", "javac -help",
        ] {
            assert_eq!(shell(line), None, "{line}");
        }
        assert!(shell(&format!("cargo build {}", "x".repeat(MAX_BYTES))).is_none());
        assert!(shell(&format!("cargo build {}", "x ".repeat(MAX_WORDS))).is_none());
    }

    #[test]
    fn build_progress_compilers_require_source_inputs() {
        for (line, expected) in [
            ("rustc +stable --edition 2024 src/main.rs -o sample", Tool::Rust),
            ("rustc @build.args", Tool::Rust),
            ("javac -h headers Foo.java", Tool::Java),
            ("javac -d build @sources.txt", Tool::Java),
            ("kotlinc -classpath lib.jar 'source dir' -d app.jar", Tool::Kotlin),
            ("kotlinc-jvm @compile.args", Tool::Kotlin),
            ("g++ -I include -c main.cpp", Tool::Cpp),
            ("clang++ @build.rsp", Tool::Cpp),
            ("csc /target:library App.cs", Tool::CSharp),
        ] {
            assert_eq!(shell(line), Some(expected), "{line}");
        }
        for line in [
            "rustc --print sysroot", "rustc --print=crate-name src/main.rs", "rustc --explain E0425", "rustc -o target.rs", "rustc --version",
            "javac -h headers", "javac -d out", "javac -cp core.jar", "javac -version", "javac -h Generated.java",
            "kotlinc -e 'println(1)'", "kotlinc -expression 'println(1)'", "kotlinc -script run.kts", "kotlinc -classpath lib.jar",
            "kotlinc -cp lib.jar -d app.jar", "kotlinc -jvm-target 17", "kotlinc -version", "kotlinc-jvm -d build",
            "clang++ -I includes", "g++ -o program", "clang++ -v", "csc /version", "csc /target:library",
        ] {
            assert_eq!(shell(line), None, "{line}");
        }
    }

    #[test]
    fn build_progress_respects_task_groups_and_structured_arguments() {
        let gradle = json!({"command": {"value": "tools/Gradle Home/gradlew"}, "args": ["-p", {"value": "sample app"}, ":lib:compileDebugKotlin"]});
        let python = json!({"process": "python3", "args": ["-m", "build"]});
        let custom = json!({"customExecution": "customExecution"});
        let mut item = Task::default();
        assert_eq!(task(&item, &gradle), Some(Tool::Gradle));
        assert_eq!(task(&item, &python), Some(Tool::Python));
        assert_eq!(task(&item, &json!({"command":"cargo","args":["build","&&","echo"]})), None);
        assert_eq!(task(&item, &custom), None);
        item.definition = json!({"type": "swift", "args": ["build"]});
        assert_eq!(task(&item, &custom), Some(Tool::Swift));
        item.group = Some(json!("test"));
        assert_eq!(task(&item, &custom), None);
        item.definition = Value::Null;
        item.group = Some(json!("build"));
        assert_eq!(task(&item, &custom), Some(Tool::Task));
        assert_eq!(task(&item, &gradle), Some(Tool::Gradle));
        item.group = Some(json!({"_id":"test"}));
        assert_eq!(task(&item, &python), None);
        item.is_background = true;
        item.group = Some(json!({"_id":"build"}));
        assert_eq!(task(&item, &python), None);
    }
}
