//! Tool-specific phases and Maven reactor ordinals. Only static captions reach the title bar.

use super::{Tool, decimal};

#[derive(Debug, Eq, PartialEq)]
pub(super) enum Update {
    Phase(&'static str),
    Reset(&'static str),
    Module(u32, u32),
}

pub(super) fn update(tool: Tool, line: &str, complete: bool) -> Option<Update> {
    let line = line.trim_end();
    match tool {
        Tool::Maven => maven(line, complete),
        Tool::Gradle => gradle(line, complete),
        Tool::Python => python(line),
        Tool::DotNet => dotnet(line),
        // A build group can invoke a wrapper. Only accept distinctive headings there.
        Tool::Task if line.starts_with("[INFO] ") => maven(line, complete),
        Tool::Task if line.starts_with("> Task :") || line.starts_with("> :") => gradle(line, complete),
        Tool::Task if line.starts_with("* Building ") || line == "running bdist_wheel" => python(line),
        _ => None,
    }
}

fn dotnet(line: &str) -> Option<Update> {
    // The terminal logger prints a target and elapsed seconds, not a percentage.
    let phase = if line.starts_with("Determining projects to restore") {
        "Restoring Packages"
    } else if line.starts_with("Restore complete") {
        "Building"
    } else {
        line.split_ascii_whitespace().find_map(|word| match word {
            "Restore" => Some("Restoring Packages"),
            "ResolvePackageAssets" | "ResolveLockFileReferences" => Some("Resolving References"),
            "CoreCompile" => Some("Compiling"),
            "CopyFilesToOutputDirectory" => Some("Copying"),
            "Publish" => Some("Publishing"),
            _ => None,
        })?
    };
    Some(Update::Phase(phase))
}

fn maven(line: &str, complete: bool) -> Option<Update> {
    let line = line.strip_prefix("[INFO] ")?;
    // ExecutionEventLogger.projectStarted pads the final [i/n] to the right of the version.
    if let Some(project) = line.strip_prefix("Building ") {
        if !complete {
            return None;
        }
        let (name, counts) = project.strip_suffix(']')?.rsplit_once(" [")?;
        let (current, total) = counts.split_once('/')?;
        let (current, total) = (decimal(current)?, decimal(total)?);
        return (!name.trim().is_empty() && current > 0 && current <= total).then_some(Update::Module(current, total));
    }
    if line.starts_with("Compiling ") && line.contains(" with javac ") {
        return Some(Update::Phase("Compiling Java"));
    }
    let (execution, _) = line.strip_prefix("--- ")?.split_once(' ')?;
    let (plugin, rest) = execution.split_once(':')?;
    let (_, goal) = rest.split_once(':')?;
    Some(Update::Phase(match (plugin, goal) {
        ("compiler" | "maven-compiler-plugin", "compile" | "testCompile") => "Compiling Java",
        ("kotlin" | "kotlin-maven-plugin", "compile" | "test-compile") => "Compiling Kotlin",
        ("resources" | "maven-resources-plugin", "resources" | "testResources") => "Processing Resources",
        ("jar" | "maven-jar-plugin", "jar") | ("war" | "maven-war-plugin", "war") => "Packaging",
        ("surefire" | "maven-surefire-plugin", "test") => "Testing",
        _ => return None,
    }))
}

fn gradle(line: &str, complete: bool) -> Option<Update> {
    if line.starts_with("BUILD SUCCESSFUL in ") || line.starts_with("BUILD FAILED in ") {
        return Some(Update::Reset("Finishing"));
    }
    // A plain heading can still gain an UP-TO-DATE suffix. Rich work items redraw in place.
    let task = match line.strip_prefix("> Task ") {
        Some(path) => complete.then_some(path)?,
        None => line.strip_prefix("> ").unwrap_or(line),
    };
    let mut fields = task.strip_prefix(':')?.split_ascii_whitespace();
    let name = fields.next()?.rsplit(':').next()?;
    if matches!(fields.next(), Some("NO-SOURCE" | "SKIPPED" | "UP-TO-DATE" | "FROM-CACHE")) {
        return None;
    }
    Some(Update::Phase(match name {
        n if n.starts_with("compile") && n.contains("Kotlin") => "Compiling Kotlin",
        n if n.starts_with("compile") && (n.ends_with("Java") || n.ends_with("JavaWithJavac")) => "Compiling Java",
        "jar" | "bootJar" | "shadowJar" | "war" => "Packaging",
        n if n.starts_with("assemble") || n.starts_with("package") || n.starts_with("bundle") => "Packaging",
        n if n.starts_with("process") && n.ends_with("Resources") => "Processing Resources",
        "test" => "Testing",
        _ if line.starts_with("> ") && !name.is_empty() => "Executing",
        _ => return None,
    }))
}

fn python(line: &str) -> Option<Update> {
    let line = line.strip_prefix(|c| ('\u{2800}'..='\u{28ff}').contains(&c)).map_or(line, str::trim_start);
    let line = line.strip_prefix("* ").or_else(|| line.strip_prefix("- ")).unwrap_or(line);
    let line = line.strip_suffix("...").unwrap_or(line);
    // A wheel and a source distribution can each start their own native compiler.
    Some(match line {
        "Building sdist" | "Building source distribution" | "running sdist" => Update::Reset("Source Distribution"),
        "Building wheel" | "Building wheel from sdist" | "Building wheel from source distribution" | "running bdist_wheel" => Update::Reset("Wheel"),
        s if s.starts_with("Building wheel for ") || s.starts_with("Building wheels for collected packages:") => Update::Reset("Wheel"),
        s if s.starts_with("Creating isolated environment:") => Update::Reset("Preparing Environment"),
        s if s.starts_with("Getting build dependencies for ") || s.starts_with("Installing packages in isolated environment:")
            || s.starts_with("Getting requirements to build wheel") || s.starts_with("Installing build dependencies") => Update::Reset("Preparing Dependencies"),
        "running egg_info" | "running dist_info" => Update::Reset("Preparing Metadata"),
        s if s.starts_with("Preparing metadata (") => Update::Reset("Preparing Metadata"),
        "running build_py" => Update::Reset("Copying Python Modules"),
        "running build_ext" => Update::Reset("Compiling Extensions"),
        "running install_lib" => Update::Reset("Packaging"),
        s if s.starts_with('─') && s.ends_with('─') => match s.trim_matches(['─', ' ']) {
            "sdist" => Update::Reset("Source Distribution"),
            "wheel" => Update::Reset("Wheel"),
            _ => return None,
        },
        _ => return None,
    })
}

#[cfg(test)]
mod tests {
    use super::{Tool, Update::*, update};

    #[test]
    fn build_progress_reads_only_the_final_maven_reactor_ordinal() {
        let header = "[INFO] Building core [1/9] 1.0      [2/3]";
        assert_eq!(update(Tool::Maven, header, false), None);
        assert_eq!(update(Tool::Task, header, true), Some(Module(2, 3)));
        assert_eq!(update(Tool::Maven, "[INFO] --- compiler:3.15.0:compile (default-compile) @ core ---\r", true), Some(Phase("Compiling Java")));
        assert_eq!(update(Tool::Maven, "[INFO] --- kotlin-maven-plugin:2.1:compile (compile) @ lib ---", true), Some(Phase("Compiling Kotlin")));
        for line in [
            "[INFO] Building demo 1.0", "[INFO] Building demo 1.0 [1/3] more",
            "[INFO] Downloading artifact [1/2]", "[ERROR] Building demo [1/2]",
            "[INFO] Building demo [0/4]", "[INFO] Building demo [3/2]",
            "[INFO] Building demo [+1/2]", "[INFO] Building demo [1/4294967296]",
        ] {
            assert_eq!(update(Tool::Maven, line, true), None, "{line}");
        }
    }

    #[test]
    fn build_progress_tracks_gradle_task_names_without_resetting_percent() {
        assert_eq!(update(Tool::Gradle, "> Task :lib:compileJava\n", true), Some(Phase("Compiling Java")));
        assert_eq!(update(Tool::Gradle, "> :app:compileDebugKotlin", false), Some(Phase("Compiling Kotlin")));
        assert_eq!(update(Tool::Task, "> Task :app:compileDebugJavaWithJavac", true), Some(Phase("Compiling Java")));
        assert_eq!(update(Tool::Gradle, ":core:jar", true), Some(Phase("Packaging")));
        assert_eq!(update(Tool::Gradle, "> Task :app:compileJava NO-SOURCE", true), None);
        assert_eq!(update(Tool::Task, "note: :compileKotlin", true), None);
    }

    #[test]
    fn build_progress_waits_for_gradle_plain_status_and_replaces_the_previous_task() {
        assert_eq!(update(Tool::Gradle, "> Task :lib:compileKotlin", false), None);
        assert_eq!(update(Tool::Gradle, "> Task :lib:compileKotlin UP-TO-DATE\r\n", true), None);
        assert_eq!(update(Tool::Gradle, "> :app:lintDebug", false), Some(Phase("Executing")));
        assert_eq!(update(Tool::Task, "> Task :lib:lint", true), Some(Phase("Executing")));
        assert_eq!(update(Tool::Gradle, "> IDLE", false), None);
        assert_eq!(update(Tool::Gradle, "> :lib:", false), None);
    }

    #[test]
    fn build_progress_resets_native_counts_when_a_python_artifact_starts() {
        for (line, expected) in [
            ("* Getting build dependencies for sdist...", Reset("Preparing Dependencies")),
            ("* Building sdist...", Reset("Source Distribution")),
            ("* Building wheel from sdist", Reset("Wheel")),
            ("running egg_info", Reset("Preparing Metadata")),
            ("Preparing metadata (pyproject.toml) ... done", Reset("Preparing Metadata")),
            ("running build_py", Reset("Copying Python Modules")),
            ("running build_ext", Reset("Compiling Extensions")),
            ("running install_lib", Reset("Packaging")),
            ("⠧ Building source distribution...", Reset("Source Distribution")),
            ("- Building wheel", Reset("Wheel")),
            ("Building wheel for demo (pyproject.toml) ... /", Reset("Wheel")),
            ("───── wheel ─────", Reset("Wheel")),
        ] {
            assert_eq!(update(Tool::Python, line, true), Some(expected), "{line}");
        }
        assert_eq!(update(Tool::Task, "Building wheel", true), None);
        assert_eq!(update(Tool::Python, "Building other 1.2 [4/12]", true), None);
        assert_eq!(update(Tool::Python, "Downloading 3/5 wheels", true), None);
    }
}
