# Debug

Debugging is the breakpoint and watch model, the sessions that speak the debug adapter protocol (DAP), and the Run and Debug views. This file goes one level under [ARCHITECTURE.md](../ARCHITECTURE.md), section "Extension host bridge", and under [extension-host.md](extension-host.md). Upstream is `src/vs/workbench/contrib/debug` and `src/vs/workbench/api/browser/mainThreadDebugService.ts`. The decisions per feature (hover, inline values, memory, extension host debugging) are in `port/notes.md`, "Milestone 16: debug and testing".

## What is where

Data without a window, in `app/src/debug.rs` and its submodules:

- `app/src/debug.rs::DebugModel`: breakpoints of every kind and the watch expressions, debugModel.ts `DebugModel` without the sessions. It also holds the storage round trip of debugStorage.ts (`storage_entries`, `from_storage`) and the breakpoint DTOs for the extension host (`dtos`).
- `app/src/debug/session.rs::Session`: one session's threads, frames, capabilities and its DAP request bookkeeping (debugSession.ts and the request state of rawDebugSession.ts). The same file converts paths as debugUtils.ts does.
- `app/src/debug/configuration.rs`: the debuggers extensions contribute, launch.json as `Launch`, and the `${command:...}` and `${input:...}` references of a configuration.
- `app/src/debug/disassembly.rs::Disassembly`: the instruction list of the Disassembly view, merged by address.
- `app/src/debug/ansi.rs::parse`: output text split into styled runs (debugANSIHandling.ts).

The service and the views, in `app/src/workbench`:

- `app/src/workbench/debug_service.rs::DebugService`: the state of debugService.ts, debugViewModel.ts and debugAdapterManager.ts in one struct: the model, the sessions, the focus, the variables cache, the REPL. It is the field `debug` of `app/src/workbench.rs::Workbench`. The file's `impl Workbench` block is the protocol: start, stop, restart, events, breakpoints sent to sessions.
- `app/src/workbench/debug_view.rs`: the Run and Debug views. `debug_console.rs`, `debug_toolbar.rs`, `breakpoint_widget.rs`, `inline_breakpoints.rs`, `debug_hover.rs`, `debug_inline_values.rs`, `disassembly_view.rs`, `debug_memory.rs` and `debug_visualizers.rs` beside it each name the upstream files they port in their `//!` header.
- `app/src/workbench/debug_commands.rs`: the commands, and `debug_context`, the context keys of debug.ts.
- `app/src/workbench/debug_task_runner.rs` and `app/src/workbench/debug_dynamic.rs`: `preLaunchTask` and `postDebugTask`, and dynamic configurations.

## Who owns the adapter

The extension host owns every debug adapter. Inline, executable and server adapters all run behind `ExtHostDebugService`, as on VS Code desktop, and the app starts no adapter process. The app owns the session: it decides which DAP request goes out and when, and it holds all state.

The path of a message:

- App to adapter: `app/src/workbench/debug_service.rs::dap_request` gives the request its sequence number (`app/src/debug/session.rs::request`), converts paths, and sends `$sendDAMessage` with the session's `handle` through `app/src/host_sync.rs::HostSync`. It returns a receiver for the response.
- Adapter to app: the host calls `MainThreadDebugService.$acceptDAMessage`. `app/src/main_thread_commands.rs::route` forwards the whole proxy (path 3 of extension-host.md), and `app/src/workbench/debug_service.rs::handle_debug_request` hands the message to `accept_adapter_message`. A response resolves its pending request, an event goes to `accept_adapter_event`, a reverse request (`runInTerminal`, `startDebugging`, `launchVSCode`) to `accept_reverse_request`.
- The adapter ends: `$acceptDAExit` or `$acceptDAError` reach `adapter_exited`, and `app/src/debug/session.rs::cancel_pending` fails every request still waiting.

The host addresses a session by `handle`, the workbench by `id`. `app/src/workbench/debug_service.rs::session_by_handle` is the one lookup from a handle to its session, and it finds only running sessions.

## How state reaches the views

There is no event emitter. The views are `impl Workbench` methods that read `self.debug` in `render`, and whoever changes debug state calls `cx.notify()`. Three functions bundle the follow-up work, use them instead of a bare field write:

- `app/src/workbench/debug_service.rs::breakpoints_changed`: stores the model, sends `$acceptBreakpointsDelta` to the host, sends the breakpoints to every session again when `send_to_sessions` is set, and refreshes the Breakpoints hint. A change marked `session_only` goes to neither. The `DebugModel` methods that add, remove, update or enable breakpoints return a `app/src/debug.rs::BreakpointsChange` for it; the three that set exception breakpoints per session do not.
- `app/src/workbench/debug_service.rs::set_debug_focus`: the way to move the focus to a session, thread or frame. It tells the host and reveals the frame. Three functions write `focus` without it, to drop the frame of a resumed thread or to leave an ended session: `threads_continued`, `session_ended` and `app/src/workbench/debug_commands.rs::resume_thread`.
- `app/src/workbench/debug_service.rs::update_debug_views`: fetches the shown variable rows and watch values again, each keeping its rows until the reply.

A flow that waits on the adapter (a start, a restart, a lazy variable) is an async function that takes a `WeakEntity<Workbench>` and re-enters through `app/src/workbench/debug_service.rs::on_workbench` for each step. It holds no borrow of the workbench across an `await`.

## Visual debugging in Islands

Every language with a Debug Adapter Protocol (DAP) extension can use the same layout. Select the Islands design, open a trusted project, set a breakpoint and start debugging. If several extensions handle the same language, pick the debugger you want. On the first pause with a stack frame, the panel pairs Variables and Watch with the selected session's console. Use the Variables button to hide the tree, or close the panel to return the views to the sidebar. A custom view placement, `debug.openDebug` set to `neverOpen`, and Run Without Debugging keep their respective behavior.

The default IntelliJ IDEA keymap uses the following shortcuts.

| Action | macOS | Windows and Linux |
|---|---|---|
| Start Debugging | Ctrl+D | Shift+F9 |
| Run Without Debugging | Ctrl+R | Shift+F10 |
| Step Into | F7 | F7 |
| Step Over | F8 | F8 |
| Continue | F9 or Option+Cmd+R | F9 |
| Toggle Breakpoint | Cmd+F8 | Ctrl+F8 |

On a pause, F7 steps into a call even in a diff. Continue resumes execution until the next stop or the end of the program. Repeating Run or Debug restarts the focused session in the same mode. Switching modes starts a new session using the selected configuration. User shortcuts take precedence. With `"rscode.keymap": "vscode"`, F5 starts or continues debugging and F9 toggles a breakpoint.

Use the call stack to change threads and frames. The variable tree can filter by name, type or value, sort rows and toggle types. Evaluation, expandable values and data breakpoints depend on the adapter. LLDB commands are available for LLDB sessions only. A third-party extension needs no IsleCode API to participate.

### Optional debugger extensions

Run `python3 port/debug-plugins/package.py` from the repository root. Install any of the six packages from the generated `dist` directory next to `port/debug-plugins/package.py` with "Extensions: Install from VSIX...". Each package includes its own copy of the shared provider. Install the compiler and adapter separately on the machine that runs IsleCode. The editor title action starts the active source directly. Start Debugging honors the selected launch configuration first.

| Language and launch type | Default target | Local tools and overrides |
|---|---|---|
| Java and Kotlin, `isle-jvm` | Use "Debug JVM Main" on a main function or specify `mainClass`. | JDK, redhat.java, vscjava.vscode-java-debug and fwcd.kotlin. Install these separately if installing the VSIX offline. |
| Rust, `isle-rust` | Build the nearest Cargo package and pick an executable if several are built. Outside Cargo, compile the active file with symbols. | Cargo, rustc and LLDB DAP. Use `cargoArgs` for a bin or example. |
| C++, `isle-cpp` | Compile the active translation unit with clang++, debug symbols and no optimization. | clang++ and LLDB DAP. Set `compiler` and `compilerArgs` for another compatible compiler. Use a build task and `program` for multi-file targets. |
| Python, `isle-python` | Run the active script with the workspace .venv interpreter, falling back to python3 on Unix or python on Windows. | Install debugpy in that interpreter with `python -m pip install debugpy`. Set `python` to choose another interpreter or `module` to launch a module. |
| C#, `isle-csharp` | Build the nearest .csproj in Debug and launch its TargetPath. Pick a project when several share a directory. | .NET SDK with MSBuild 17.8 or later and NetCoreDbg. Set `project` or `framework` to disambiguate. |
| Dart, `isle-dart` | Run the active Dart CLI script through the SDK debug adapter. | Dart SDK with `dart debug_adapter`. Use `toolArgs` for tool options. Flutter device launch requires a Flutter extension. |

For Rust and C++, IsleCode uses the LLVM extension when available. Otherwise it runs lldb-dap directly, locating it with xcrun on macOS. Set `adapterPath` to an absolute executable path when the adapter is outside PATH. For Dart this is the dart executable, for Python the interpreter hosting debugpy.

Rust uses the active compiler's LLDB scripts for strings, collections and enums. Set `rustFormatters` to false to opt out. User `initCommands` run after the toolchain defaults. Without rustc or its scripts LLDB falls back to raw values. Apple's LLDB can still report a missing Rust language plugin. The formatters improve inspection but do not add a Rust expression parser.

For the JVM, open the project as a trusted workspace. Choose "Ok, continue" on the first fwcd.kotlin prompt to enable the language server and adapter. The language servers provide definitions and semantic tokens. Semantic highlighting is on by default (`editor.semanticHighlighting.enabled`). IsleCode also looks up Java references to Kotlin classes and generated file facades by package, filename and document symbols.

Java uses the Java debugger. A Kotlin file or module with `src/main/kotlin` selects the Kotlin debugger. Override with `engine` set to `java` or `kotlin`. The Kotlin launcher runs Gradle classes or Maven compile unless `preLaunchTask` or `build: false` is set. Set `projectRoot` relative to the workspace for a different module. Attach uses `hostName` and `port`. The Kotlin adapter expects standard JVM source directories. Android deployment and standalone scripts are outside this launcher. With Kotlin 2.4 the fwcd language server 1.3.13 may report unresolved standard library references even when Gradle builds successfully.

For early breakpoints with fwcd 0.4.4, run `python3 port/debug-plugins/prepare-kotlin.py <checkout> <adapter> <output>` with a checkout of [kotlin-debug-adapter](https://github.com/fwcd/kotlin-debug-adapter/tree/0.4.4) containing tag 0.4.4, the unpacked release adapter directory and a new output path. The tool uses a JDK and kotlinc (or `KOTLINC`) to build a separate copy. Point `kotlin.debugAdapter.path` at its `bin/kotlin-debug-adapter` launcher and reload the window.

A `.vscode/launch.json` example for an existing build task:

```json
{
    "version": "0.2.0",
    "configurations": [
        {
            "name": "Debug CLI",
            "type": "isle-cpp",
            "request": "launch",
            "preLaunchTask": "Build CLI",
            "program": "${workspaceFolder}/build/cli",
            "args": ["--verbose"]
        }
    ]
}
```

An explicit `program` skips the provider's automatic build. Relative program paths use the project root. Build options can reference `${workspaceFolder}`, `${file}` and `${fileDirname}`. Stop and start a new session to rebuild after edits. Restart can reuse a previously resolved executable.

Run `node --test port/debug-plugins/*.test.js` to check the packages, provider registrations and target selection.

## LLDB in the Islands design

At a breakpoint, open Debug Console and press Ctrl+Space for commands or type `p object.` to ask for members in the selected frame. Tab inserts the highlighted item. Up and Down move in the list. Escape closes it. Completion uses the adapter and frame variables without evaluating the draft. The result depends on the language, frame and debug information available to LLDB.

To evaluate a Swift block, type `po` and press Enter. A bare `p`, `expr` or `expression` also opens a new line. Type the following lines with Shift+Enter between them, or paste all three lines together. Press Enter after the last line. With a suggestion explicitly selected by moving through the list, Enter accepts that item first. The footer shows what Tab and Enter will do in the current context. Use the up-arrow button at the right of the input to run a complete block while suggestions are open.

```swift
let a = 5
let b = a+5
print(b)
```

The program prints `10`. LLDB may also return `0 elements` as the description of Swift's empty return value. The history keeps the whole block as one entry. With suggestions closed, Up on the first line opens earlier entries and Down on the last line returns toward the unsent draft.

Use the disclosure arrows to inspect a structured result, or press Alt+Up from the input to focus the latest result tree. Left and Right collapse, expand or move to a parent or child. Escape returns to the draft. Each row has a context menu with copy and reuse actions. Copy Value uses the loaded field. Copy All keeps the original transcript. A simple expression path can be added to Watch. Use Show Raw Output to see the original description. Find also searches folded output. Load More reads the next page without jumping to its end. Alt+Right requests the next page of the focused branch. Already fetched values remain available after stepping. Unloaded branches of an old object require a fresh evaluation.

In the split panel, Variables and Watch stay next to the console. Filter Variables narrows the tree without changing the expression. The editor and console use the bundled JetBrains Mono family by default. Set `editor.fontFamily` or `editor.fontLigatures` in Settings to override it. The terminal has its own ligature setting.

## Build, Run, Debug and Stop

The title bar of the Islands design has the same buttons in every project. Build only builds. It shows when the folder has a build. Run builds and launches without a debugger. Debug builds and launches under one. The button whose work runs turns into Restart, and Stop is dimmed while there is nothing to stop. On macOS Ctrl+D is Debug, outside a terminal and a text box. The Command Palette has Build Project, Run Project Without Debugging, Debug Project and Stop Project.

`app/src/workbench/project_run.rs` owns the commands `rscode.project.build`, `rscode.project.run`, `rscode.project.debug` and `rscode.project.stop`. It picks who does the work:

| Project | Build | Run and Debug |
|---|---|---|
| The Xcode scheme shows in the title bar | `rscode.xcode.build` | The debug type `rscode-xcode` with the scheme and destination of the toolbar |
| A launch configuration is selected | The default build task, else the project's build | The selected configuration, with its `preLaunchTask` |
| No launch configuration | The default build task, else the project's build | The debug type `rscode-project` |

`port/extensions/project-runner` finds the project and knows how to build and start Cargo, SwiftPM, CMake, Make, Node, Go, .NET, Gradle, Maven, Python, Zig and Flutter. It takes the project of the active file, else the only one in the folder, else asks once. Node uses the bundled JavaScript debugger. Cargo, SwiftPM, CMake, Make and Zig use the bundled LLDB DAP. The others need the debugger extension of their language, and the error names it. `app/src/project_kind.rs` only decides which buttons show. It looks at the workspace folders and the folders right below them, on the background.

**Invariant:** Run and Debug are debug sessions, Run with `noDebug`. Stop, Restart and the button's state read the session, so a launch outside of a session breaks all three.

**Trap:** the restart request of an adapter starts the old binary again. Restart of an `rscode-xcode` or `rscode-project` session therefore stops it, waits for its end and starts a new one, which builds. A launch.json session keeps upstream's restart.

## Build and inspect an Xcode project

Open a local project or workspace in Islands. The navigator above the sidebar switches between Project, Search, Issues, Testing, Debug, Breakpoints and Build Reports. The scheme and destination in the title bar are independent buttons. Type part of a name, move with the arrow keys and press Enter to select or Escape to keep the current choice. Target Settings has a separate product picker so inspecting a framework or test bundle leaves the run scheme selected.

The device picker lists compatible recent destinations, connected devices and simulators. A generic SDK is useful for Build and Clean. Choose a specific destination to run, debug or test. The Xcode extension calls `xcodebuild` directly for Build and Clean, honors the configured command, build arguments, architecture and environment, and notifies the bundled SweetPad index bridge on success. The selected project, scheme, configuration and destination identify the build. Supported launch workflows can still use SweetPad.

During a build, the title bar shows the scheme and current phase. Select the indicator to open the active build report. When Swift Build reports a task count, the counter follows its latest estimate and the ring uses its weighted percentage. The total can change as Xcode plans more work. A spinner indicates that the build has no measurement yet. Narrow windows keep the ring and expose the details on hover.

The title bar also follows foreground build tasks and direct build commands in the integrated terminal. With shell integration enabled, try `cargo build`, `./gradlew assembleDebug`, `mvn package`, `python -m build` or `cmake --build out`. Select the indicator to reveal the matching terminal. The title bar prioritizes the active Xcode report, then a build started by an optional IsleCode debugger extension, a foreground build task and the most recent shell build. Finishing or cancelling a build reveals the next active build.

When the optional Rust, C++, C# or JVM debugger runs its own build through `port/debug-plugins/extension.js::activate`, the indicator opens the matching notification with its Cancel action. These launchers currently report activity only. To see the tool's detailed output and counters before debugging, configure a foreground build task as `preLaunchTask`.

SwiftPM, Ninja, Cargo, Bazel and Cython can report counts. CMake and webpack can report percentages. Gradle's rich console gives a percentage within each phase, which can restart at zero. Maven shows the current module number with a spinner because modules can run in parallel. Python package builds show the current stage, such as preparing metadata, building a wheel or compiling extensions. Go, .NET, Make, JavaScript, TypeScript and direct invocations of compilers such as `rustc`, `javac`, `kotlinc` and `clang++` can also show activity. A number appears only when the tool provides a measurement.

Shell detection requires a trusted command from the integrated shell. It skips pipelines, compound commands and output that merely looks like a build command. For a custom wrapper, give a foreground task the `build` group. A wrapper can report a percentage with the terminal's OSC 9;4 progress sequence.

Open Build Reports for local history. Select a build, clean, archive, package resolution or test operation to inspect recognized steps while they arrive. Recent limits the display to the last 100 messages. Filter by severity or text, expand a target, jump to a file, or export a sanitized summary. The Xcode output channel carries the detailed process output. History retains 20 operations in this window and resets when the workspace folders change.

Select the issue counts in the title bar or open Issues to see the latest build diagnostics together with editor warnings and errors, grouped by target and file. The filter can isolate a severity or a source. Select a message to open its source position when available. The Breakpoints page groups stops by file and distinguishes conditions, hit counts, logpoints and disabled breakpoints. See [Xcode tests](test-explorer.md#xcode-tests) for discovery and reruns.

## Debug an Apple app

In a trusted local Xcode project, select a scheme and a destination. My Mac builds the native macOS app. Mac Catalyst uses `platform=macOS,variant=Mac Catalyst` and its own executable, even when Xcode lists the same machine for both. A compatible iOS target exposes Mac Catalyst and Mac Interface in General under Deployment. Save the settings and refresh destinations after changing them. Ctrl+R runs the built executable. Ctrl+D starts it in LLDB. Both use the arguments and enabled environment variables from the selected scheme. For debugging a test, select one test target and choose its test plan if the scheme has several.

For an Xcode launch configuration, Run Without Debugging keeps the launch tasks and runs the Mac executable or an unpaused simulator app in the Xcode console. Stop an existing session on the same simulator or select another simulator before changing modes. A device launch uses SweetPad and requires its selected scheme, configuration and device to match any explicit overrides in `launch.json`.

The destination in the status bar opens Choose Destination. A saved Mac choice applies to its scheme only. Selecting a simulator or a phone in SweetPad clears the previous Mac override. An explicit destination in a launch configuration still takes precedence for that launch. When the selected scheme or device changes, Testing discards obsolete discovery results. Use Refresh to prepare missing test products for the new destination.

Mac test debugging uses the host from Xcode's matching test run file. A hostless test gets a private copy of the XCTest agent. An app-hosted test waits for the named executable. Avoid starting the same executable in a second Xcode window while the debugger is waiting. A short test can finish before LLDB attaches, particularly under load. In that case the test runner reports a missing attach and leaves the decision to retry to the developer.

### Inspect a stopped process

Right-click a variable to print its description, copy its value or expression, choose a representation in View Value As, set a summary, edit a writable value, inspect memory or add it to Watch. Available actions depend on the selected frame, variable and adapter. Expand a dictionary or array to inspect individual entries. Filter, Sort By, Show Types and Show Raw Values are available from the pane menu.

In the Islands design, View Memory uses the installed Hex Editor if available. Otherwise, on macOS the built-in Xcode extension can open a read-only Memory tab for a variable with a memory reference in a paused local LLDB session. Select a byte to see it highlighted alongside its ASCII representation. Previous and Next move in 256-byte pages from the selected reference. Refresh reads the same page again. A memory change clears the affected page. Choose Refresh to read it again. A read times out after ten seconds. A step, a change of frame or session, or resuming execution closes the tab. Reopen it from the new stop.

Open Breakpoints and select + for Swift Error, Exception, Symbolic, Runtime Issue, Constraint Error or Test Failure. For a symbolic breakpoint, specify the symbol and optionally restrict it to a module, add a condition or ignore the first hits. Add actions to log a message, run an LLDB command, evaluate an expression, play a sound, pause, run AppleScript or run a shell script. Alt+Up and Alt+Down move an action. Debugger commands and expressions run in the stopped context and can have side effects. Script actions ask for confirmation each time. Automatic continuation requires an unambiguous stop and successful actions. Editing the breakpoint or moving to another stop cancels remaining actions.

### Explore a memory graph

In a trusted local window choose "Debug: Capture Memory Graph" on the debug toolbar. For a Mac, Mac Catalyst or iOS Simulator process tracked by the built-in Xcode extension, the command reads the running process with macOS leaks. You can also use the graph button in Process or the Memory Report. The selected process must still match its executable and launch time when capture finishes.

For other debug adapters, pause and select a stack frame. "Debug: Show Frame Memory Graph" also works from the context menu of an expandable variable. This uses standard DAP scopes and variables across languages, including on a paired iPhone. The view is a snapshot of the selected stop. The reader skips expensive scopes, registers, lazy values and variables marked as having side effects. It follows up to six levels and limits the number of requests, objects and references. An adapter may give the same object different handles. Treat the result as a view of exposed variables, without inferring ownership or a full heap.

For a physical iPhone heap, export a memory graph from Xcode and choose "Xcode: Open Memory Graph..." on a Mac. "Debug: Open Heap Snapshot..." accepts Apple `.memgraph` files on macOS, V8 and JavaScriptCore `.heapsnapshot` or `.json` files, JVM and Android `.hprof` dumps, and Ruby ObjectSpace `.jsonl` or `.json` dumps. Files must be local, regular files. The limits are 256 MiB for Apple and HPROF files and 64 MiB for JSON. The reader bounds the graph at 400,000 nodes and 1,200,000 references. Partial means some information was omitted. On versions of leaks that only provide a reference tree the view shows one parent per allocation.

Search for a type, an address or a field with /. Press Enter to open a single match, or expand a type and choose an instance. Follow a node, use Alt+Left and Alt+Right to revisit selections, or open References for all incoming and outgoing fields. Root Path follows a shortest available path. Cycle traces a loop through the selected object. A cycle by itself does not establish a leak. Dashed lines show weak, unowned or shortcut references. Dotted lines indicate conservative pointers.

Drag or scroll to pan. Pinch or hold Ctrl or Command while scrolling to zoom about the pointer. When the graph extends beyond the viewport, drag the overview in the lower right to jump across it. Use + and - to zoom, 1 for actual size, F to center the selection and 0 or a double-click on the background to fit the graph. Press ? for the controls and legend. Switching tabs preserves the selection, zoom and pan while the snapshot is open.

### Read a crash report

Open a macOS or iOS `.ips` crash report to see the exception, termination reason and process details. The faulting thread opens automatically. Expand another thread to compare stacks, or open Binary Images to check the architecture and UUID. Symbolicate looks for matching dSYMs. Use Choose dSYM... to select a dSYM, an archive or a build folder. Select a linked file and line to open the local source beside the report. Open as Text shows the original JSON, including when the report cannot be read.

## Monitor a running process

In a trusted local window on macOS, start debugging and expand Process in Run and Debug. Select a process, then a gauge to open its history. Rust and C++ launches through LLDB, Python with debugpy, Java and Kotlin share this view with Xcode sessions on a simulator, Mac, Mac Catalyst or iPhone. Other debug adapters can participate by sending a DAP process event with a local system PID. Remote sessions are excluded.

For a script the panel measures the interpreter. For Java and Kotlin it measures the application JVM. The numbers cover one process, excluding any child processes. To inspect variables alongside memory use, pause the program and select a stack frame. The graph button in Process and the Memory Report opens the frame graph for that session.

If the debugger supplies no usable PID, or you started a program outside the debugger, run "Debug: Monitor Running Process…" and search by executable name or PID. The picker lists processes running under your account, including command-line programs. "Debug: Stop Monitoring Running Processes" removes those manual selections and leaves the programs and debug sessions running.

For a Mac app or a paired iPhone, use "Xcode: Monitor Running App…" and choose My Mac or the device. The device picker also matches the model name. Search for the app by name or PID. "Xcode: Stop Monitoring Running Apps" ends independent app monitoring. Neither picker requires an Xcode project.

Only the selected process is sampled while a chart or the Process view is visible. Closing or hiding both stops collection. Restarting, reconnecting or changing devices keeps samples from different launches separate.

Choose 15, 30 or 60 seconds in the report. Hover over the chart or focus it and press Left or Right to inspect a sample. Home and End select the earliest and latest visible samples. Disk and Network use a solid and a dashed line so both directions remain visible when their rates coincide.

| Gauge | Reading |
|---|---|
| CPU | CPU time for the selected process and host context where available. One busy core can reach 100% and multithreaded work can exceed it. |
| Memory | Process physical footprint and the memory available to the system. |
| Energy | On Mac and simulator, the relative score adds 0.05 per idle wakeup per second to CPU percent. Power in mW, App Nap and idle sleep assertions appear where the OS reports them. On iPhone the device supplies its own Power Score. The two scores have different scales. |
| Disk | Rates from changes in bytes read and written. |
| Network | Bytes received and sent per second. The first complete pair of counters starts the graph. |

iPhone monitoring requires a paired developer device with Developer Mode, CoreDeviceProxy and Instruments services available. Keep the device connected. Missing counters, interrupted connections and resets leave gaps. After three consecutive updates without the app, IsleCode asks CoreDevice if the same executable is still running. Inactive apps can resume on the same chart. A confirmed exit or a change in process identity ends that stream. Retry after checking the device connection. Open Instruments starts the selected Xcode's Instruments application. It does not start a recording.

## Invariants

- Workspace trust comes first. `app/src/workbench/debug_service.rs::start_debugging` is the one way to start a session (the commands, `vscode.debug.startDebugging`, an adapter's `startDebugging` request), and it asks for trust before any extension or task runs, as debugService.ts does: js-debug is active in Restricted Mode, so a start without the request runs a hostile launch.json. Do not call `start_trusted_debugging` from anywhere else.
- Message order at session start. `launch_or_attach` calls `$startDASession` so the host creates the adapter, then sends `initialize`, then `launch` or `attach`. An `initialized` event that arrives with the initialize response sets `initialized_event_pending` and is handled only after the launch request went out, because js-debug rejects `setBreakpoints` before `launch`. `session_initialized` then sends all breakpoints, waits for their answers, sends `configurationDone` if the adapter supports it, and fetches the threads.
- One sequence counter per session. Requests and the responses to reverse requests both take the next number (`app/src/debug/session.rs::number`).
- Paths convert at one boundary. Toward the adapter `to_adapter_paths` turns source paths into `UriComponents`; from it `from_adapter_paths` turns them back. Inside the app a source is a path.
- Lines. A breakpoint's line is 1-based in the model and in DAP, and 0-based in the DTO the host gets (`debug::tests::dtos_carry_zero_based_lines`).
- Cancellation tokens. A host method whose last parameter is a `CancellationToken` gets its token when the call goes out through `app/src/host_sync.rs::call_cancellable`, or through `call` with an entry in `app/src/main_thread.rs::TOKEN_METHODS`. Without either the extension gets `undefined` as its token.

## Traps

- A handler in `handle_debug_request` that needs the adapter's answer returns `Outcome::Pending` with the receiver. Do not wait in the handler: it runs on the main thread.
- `app/src/workbench/debug_memory.rs` serves the `vscode-debug-memory` file system from the workbench while the session thread waits, and its answer needs a `readMemory` round trip to the host. This works only because `exthost/src/session.rs::ask_workbench` keeps sending the workbench's queued calls while it waits. `port/notes.md` ("View Binary Data") has the case.
- `sessions` holds running sessions, `inactive_sessions` the ended ones upstream keeps as `State.Inactive`. `app/src/workbench/debug_service.rs::session` finds only running ones; use `sessions_including_inactive` for a view that lists both.
- A handle belongs to one extension host: the next host numbers its configuration providers from 0 again. `app/src/workbench/extension_host_restart.rs::stop_extension_host` runs what each MainThread* `dispose` does, and for debugging that is `app/src/workbench/debug_service.rs::dispose_host_debug_service`: it clears `providers`, `adapter_types` and the cached session ids. State keyed by a host's handle that you add to `DebugService` goes there too, or the new host gets calls meant for a provider of the old one.
- A running session vetoes a restart (`stop_extension_hosts`), and the user can answer Restart Anyway. Its adapter then fails with "Extension host shut down" and the session ends.
- An `extensionHost` session needs a V8 inspector, so the host it debugs runs on Node, not Bun (`port/notes.md`, "Extension host debugging").

## Check a change

- `bun test port/extensions/xcode/test/metrics-controller.test.ts` checks debugger events, manual selection and the shared Process view. On macOS, `bun port/tools/build/build-exthost` builds the local sampler. Use `RSCODE_TEST_METRICS_HELPER="$PWD/out-exthost/process-metrics" bun test port/extensions/xcode/test/process-metrics.test.ts -t 'local CLI|Mac PID|macOS sampler|resuming'` to check process identity and sampling against live fixtures.
- `bun test port/extensions/memory-graph/test` checks frame capture, snapshot readers, navigation and the headless graph page. The page check needs Chrome. Use `bun test port/extensions/xcode/test/metrics-controller.test.ts port/extensions/xcode/test/metrics-page.test.ts -t 'memory graph|compact view links'` for the Process and Memory Report entry points.

- `port/tools/checks/cargo-test -p app debug::` runs the model, storage, session and path tests (upstream's breakpoints.test.ts and debugUtils.test.ts cases).
- `port/tools/checks/cargo-test -p app debug_service` and `port/tools/checks/cargo-test -p app debug_view` run the service and view tests, most of them in a test window.
- `MOCHA_GREP="vscode API - debug" port/tools/extensions/api-tests` runs upstream's API tests for `MainThreadDebugService`.
- `port/tools/infra/studio --lane 'FOLDER=port/fixtures/debug-node FILE=app.js port/tools/ui/ui-pair /tmp/out port/fixtures/ui-pair/m16/breakpoint.json'` compares a real session against the reference app: the script sets a breakpoint on line 5 of the open file and runs Launch app.js. `port/fixtures/ui-pair/debug` holds the scripts of more cases, one per file.
