# Build, Run, Debug and Stop for every project

The owner's request: Build only builds, Run builds and launches without a debugger, Debug builds and launches under the debugger, in every project that has a build. Stop is a button of its own, the others turn into Restart while their action runs. Ctrl+D is Debug.

## Contract

Workbench commands (`native/crates/app/src/workbench/project_run.rs`): `rscode.project.build`, `rscode.project.run`, `rscode.project.debug`, `rscode.project.stop`. An argument `{ "type": "rscode-xcode" }` forces the Xcode target.

- Target of Run and Debug: Xcode (`{ type: "rscode-xcode", request: "launch", name: "Xcode: Run and Debug" }`) when the Xcode toolbar shows, else the selected launch configuration, else the found project (`{ type: "rscode-project", request: "launch", name: "Run Project" }`), else upstream's guess.
- Run passes `noDebug: true`. Both are debug sessions, so Stop and Restart have one owner.
- Restart of an Xcode or project session stops it, waits for its end and starts again, so it always builds again. A launch.json session in the same mode keeps upstream's restart.
- Target of Build: `rscode.xcode.build`, else the default build task, else `rscode.projects.build`.
- Stop: the focused session, the running build tasks, `rscode.xcode.stop` and `rscode.projects.stop` while something is prepared.
- State of a running build: the context keys `rscode.xcode.building` and `rscode.projects.building`, and the running tasks of the build group.

## Parts

1. `native`: the commands, the four buttons in the run widget and beside the Xcode toolbar, detection of a project in the background, Ctrl+D on macOS. Tests: `run_widget`, `project_run`.
2. `port/extensions/xcode`: Run and Debug go through the workbench commands, `RunAdapter` owns every Run, Build pressed again restarts, `rscode.xcode.building`. The title bar menu keeps Build, Run, Debug and Stop only in the classic design.
3. `port/extensions/project-runner` (`rscode.project-runner`): lazy, finds the project, `rscode.projects.build`, `rscode.projects.stop`, the debug type `rscode-project` with an inline adapter for Run and a real debugger for Debug. Cargo, SwiftPM, CMake, Make, Node, Go, .NET, Gradle, Maven, Python, Zig, Flutter.
4. Documents: `docs/debug.md`, `docs/README.md`, `port/notes.md`, the ledger row "Structure and Run".

Acceptance: the tests above, `bun test` of both extensions, and a run of the app on real sample projects: Xcode for Mac, Cargo, Node.
