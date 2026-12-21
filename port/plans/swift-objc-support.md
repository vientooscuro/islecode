# Swift and Objective-C: language support and debugging

Accepted on 2026-12-20 at `2756d3302f6`. The tables record the original failure conditions and acceptance criteria. [Integration evidence](#integration-evidence) records what was exercised on macOS and which checks remain open. The [handoff](swift-objc-handoff.md) lists work requiring the owner.

## Goal

A Swift or Objective-C developer opens a project in RSCode and gets what VS Code 1.151.0 gives with the same extensions: code intelligence, build, tests, and a debugger that stops on breakpoints and shows Swift and Objective-C values. For SwiftPM and Objective-C the bar is parity with the reference.

## Owner decisions, 2026-12-20

- The product is an IDE for macOS for developing iOS apps: a replacement for Xcode. Xcode projects, simulators and devices are in scope, so G7 is a main group, not an option.
- macOS only. The Linux and Windows rows (A6, P2) are out of scope.
- The extensions ship in the product, installed from the first start (group G9), so P3 (recommendations) falls away.
- The open pull requests rscode#1315, rscode#1274 and rscode#1329 are merged into this fork.

## Approach

The macOS package runs the extensions pinned in `port/product.json` in the upstream extension host. `port/tools/build/fetch-builtin-extensions` applies compatibility and privacy patches. The extensions own their language clients and adapters. IsleCode adds project commands, editors and local simulator helpers.

| Need | Extension (extension id, bundled version) | What it brings |
|---|---|---|
| Swift | `swiftlang.swift-vscode` 2.18.1, depends on lldb-dap | sourcekit-lsp, SwiftPM tasks, Test Explorer, `swift` debug type, toolchain picker, DocC preview |
| Debugger | `llvm-vs-code-extensions.lldb-dap` 0.7.20261219 | `lldb-dap` debug type for Swift, C, C++, Objective-C, Objective-C++ |
| Objective-C | `llvm-vs-code-extensions.vscode-clangd` 0.6.0 | clangd for `objective-c` and `objective-cpp` |
| Xcode projects (G7) | `sweetpad.sweetpad` 0.2.21 | xcodebuild build and run, simulators and devices, build server for sourcekit-lsp |
| Second debugger (regression only) | `vadimcn.vscode-lldb` 1.12.x (external) | `lldb` debug type, reported broken in rscode#1280 |

Why this and not a native client: upstream ships only the two grammars for these languages (`extension/swift` and `extension/objective-c`, both `verified` in `port/ledger/units/extensions.md`), and everything else is an extension there too. `docs/debug.md` ("Who owns the adapter") already fixes that the extension host owns every debug adapter. A native sourcekit-lsp or lldb client would be a difference from upstream that the port has to keep in step with two fast-moving projects by hand. Rejected: Microsoft C/C++ (`ms-vscode.cpptools`), which is not on Open VSX and whose license limits it to Microsoft's editors.


## Initial findings at the start of the plan

- The ledger shows no gap in the areas these extensions use: `MainThreadLanguageFeatures`, `MainThreadDebugService`, `MainThreadTask`, `MainThreadTesting`, `MainThreadTerminalService`, `MainThreadDocumentContentProviders`, `workbench/contrib/debug` and `workbench/contrib/tasks` are `verified`. So the remaining defects are not listed anywhere; they show only when the real extensions run. The plan is therefore a compatibility program: build a harness, run the journey, turn each failure into a gap entry and a fix.
- The Swift extension does not activate in the packaged app: it loads `node-pty` from `vscode.env.appRoot`, and `hostPackages` in `port/tools/package/app-files.ts` does not ship it (rscode#1256, open PR rscode#1315 by another contributor).
- Its SwiftPM tasks look failed to it: `app/src/workbench/task_service.rs::task_process_exited` skips `$onDidEndTaskProcess` for a `CustomExecution` (rscode#1255, open PR rscode#1274).
- A debug configuration provider can be called through a stale handle after Restart Extensions, because `app/src/workbench/extension_host_restart.rs::stop_extension_host` does not clear the debug providers (`docs/debug.md`, "Traps"; the CodeLLDB failure of rscode#1280). No open PR found for this part.
- A task type with no listed task is dropped instead of asking the provider (`$resolveTask`; rscode#1280, open PR rscode#1329).
- Go to Definition does nothing for a content provider URI (rscode#1150). sourcekit-lsp answers with such URIs for generated Swift interfaces and macro expansions.
- Two open ledger gaps sit on this path: `workbench/contrib/testing` `compare_tests` can panic on mixed ranged and unranged tests (rscode#466; parameterized swift-testing cases are a likely trigger), and `MainThreadTreeViews` resource items omit file decoration colors and badges (rscode#241; the Swift project panel).

## Work

Owners are the roles of `.agents/profiles`. Sizes are estimates in the ledger's S/M/L. A row marked "probe" has no known failure yet: its failing condition is the acceptance case, and it turns into gap entries when the case fails.

### G0: decision and harness

The smallest group that proves the path end to end. Everything else depends on it.

| Id | Failing condition | Depends on | Owner | Check |
|---|---|---|---|---|
| D1 | No recorded decision on how the port supports languages upstream leaves to extensions | owner's answer | director | A dated entry in `port/notes.md` naming the choice and the rejected options |
| H1 [S] | No fixture to exercise: a SwiftPM package with an executable, a library, XCTest and swift-testing targets and an Objective-C target; a plain Objective-C CLI with `compile_commands.json` | D1 | developer tester | `swift build` and `swift test` pass in the fixture outside the editor, on macOS and Linux |
| H2 [M] | `port/tools/extensions/extension-tests` runs only built-in extensions from the reference checkout, so a third-party extension's own suite cannot run against the port | H1 | developer | A sibling tool runs the integration suite of `swiftlang/vscode-swift` against the port and against the reference (`APP=reference`), and prints both mocha summaries; results in `port/results/extensions` |
| H3 [S] | No written acceptance journey | H1 | QA | The journey of "Acceptance journey" below as a checklist with the reference's observed behavior per step, taken on VS Code 1.151.0 |
| H4 [S] | Trust and distribution questions not reviewed: a native module added to a signed, hardened bundle; extensions that download and run binaries (clangd, swiftly); a debugger attaching to processes | D1 | security | A written review before A1 lands and before G5 design is fixed |

### G1: known blockers

| Id | Failing condition | Depends on | Owner | Check |
|---|---|---|---|---|
| A1 [M] | `swiftlang.swift-vscode` throws on load: no `node-pty` under `appRoot` (rscode#1256) | H4 | review PR rscode#1315, do not duplicate | Packaged app on each OS and architecture: the extension activates and sourcekit-lsp starts; the bundle's signature still verifies |
| A2 [S] | `onDidEndTaskProcess` never fires for a `CustomExecution` (rscode#1255) | none | review PR rscode#1274 | A `#[gpui::test]` on `task_process_exited` with a custom execution; api-tests `MOCHA_GREP="vscode API - tasks"` |
| A3 [S] | Debug providers of the old host survive a restart; the next start calls a provider that lacks the method (rscode#1280) | none | developer, independent developer tester | A test that restarts the host and starts a session resolves through the new host's provider only; `port/tools/checks/cargo-test -p app debug::` |
| A4 [S] | A configured task whose type has a provider but no listed task is dropped (rscode#1280) | none | review PR rscode#1329 | `port/tools/checks/cargo-test -p app tasks::` with a `$resolveTask` case |
| A5 [M] | Go to Definition on a symbol whose target is a content provider URI does nothing (rscode#1150) | none | developer | A workbench test with a registered `TextDocumentContentProvider` scheme as the definition target; then the SDK symbol step of the journey |
| A6 [S] | Linux: the debug terminal reads the `.osx` profile keys and reports a missing `cwd` or shell as a bare spawn error (rscode#1280) | none | developer | `port/tools/checks/cargo-test -p app terminal::` on Linux with a missing `cwd` and with `defaultProfile.linux` set |

A2 and A4 both edit `task_service.rs`: one writer at a time, in PR order.

### G2: Swift code intelligence (probe)

Depends on A1, A2, A5. Owner: QA runs the matrix, a developer takes each failure. Check for every row: H2's suite, plus the step compared with the reference through `port/tools/ui/ui-pair` where it has a picture.

| Id | Acceptance case |
|---|---|
| L1 | Diagnostics arrive on open and on edit, clear when fixed, and show in Problems with the `swiftc` source |
| L2 | Completion with snippet placeholders and documentation; signature help; hover with DocC markdown |
| L3 | Definition, references, implementations, call hierarchy, type hierarchy; definition into a generated interface (A5) |
| L4 | Rename across files; code actions and refactorings that apply a workspace edit; format document and selection |
| L5 | Semantic tokens over the TextMate colors; inlay hints; folding; document and workspace symbols |
| L6 | Code lenses (Run, Debug, playground) and Peek macro expansion |
| L7 | Indexing progress in the status bar; the language status item; restart of the server; a multi-root workspace with two packages |
| L8 | Editing `Package.swift` reaches the server through file watching and reloads the package |

### G3: build, tasks, toolchain and views (probe)

Depends on A1, A2, A4.

| Id | Acceptance case |
|---|---|
| B1 | Build All from Run Build Task; `$swiftc` problem matcher fills Problems; the task terminal shows colored output and the exit state |
| B2 | Toolchain selection quick pick; the Swift terminal profile; environment variables the extension contributes reach a new terminal |
| B3 | The Swift project panel and Package Dependencies trees: items, inline actions, context menus, welcome content, file decorations (rscode#241) |
| B4 | The walkthrough opens with its steps; DocC live preview renders in a webview and follows the cursor |
| B5 | The extension's icons from `contributes.icons` draw in the status bar and the trees |

### G4: testing (probe)

Depends on G3.

| Id | Acceptance case |
|---|---|
| T1 | XCTest and swift-testing tests appear in Test Explorer and in the gutter, and update on edit |
| T2 | Run, Debug and Coverage profiles; a failure shows its message, diff and location in the editor and in Test Results |
| T3 | Parameterized swift-testing cases appear as children without the `compare_tests` panic (rscode#466) |
| T4 | Coverage decorations and the Test Coverage view after a coverage run |

### G5: debugging with lldb-dap (probe)

Depends on A3, A6 and G3. The check for each row is a paired run against the reference on the H1 fixture; rows that need no window get a `#[gpui::test]` on `app/src/workbench/debug_service.rs` with a recorded DAP exchange.

| Id | Acceptance case |
|---|---|
| X1 | F5 on a SwiftPM executable builds (`preLaunchTask`), launches, and stops on a line breakpoint; Continue, Step Over, Into, Out, Restart, Stop |
| X2 | Variables show Swift values (optionals, enums, structs, collections) and Objective-C objects; Set Value; Watch; hover; inline values |
| X3 | Conditional, hit count, log, function and exception breakpoints (Swift, Objective-C, C++ throw and catch); data breakpoints; instruction breakpoints with the Disassembly view |
| X4 | Debug Console evaluates expressions and LLDB commands, with completions and ANSI output |
| X5 | Launch in the integrated terminal (`runInTerminal`); attach by process pick and by name with wait; a child session from the adapter's `startDebugging` |
| X6 | Both adapter modes: one process per session, and the shared server the extension can start |
| X7 | The Modules view the extension adds to Run and Debug; Read Memory; adapter progress events |
| X8, closed by decision | `port/tools/build/fetch-builtin-extensions` removes the lldb-dap URI handler. Opening a link must never launch an arbitrary debugger command. |
| X9 | Debug a single test from the gutter and from Test Explorer (with T2) |
| X10 | macOS: the first attach asks for Developer Tools access once and then works from the signed app |
| X11 | CodeLLDB (`lldb` type) starts a session, as the regression case of rscode#1280 |

### G6: Objective-C and Objective-C++ (probe)

Depends on G0. Debugging is covered by G5 on the Objective-C fixture.

| Id | Acceptance case |
|---|---|
| O1 | clangd activates in a trusted workspace and stays off in an untrusted one, as its manifest declares; its download prompt installs the server when none is on the path |
| O2 | Diagnostics, completion, hover, definition, references and rename in `.m` and `.mm` with `compile_commands.json`; Switch Between Source and Header |
| O3 | Inlay hints, type hierarchy, the AST and memory usage views |
| O4 | `.h` resolves to the right language in an Objective-C project; an Objective-C target inside a SwiftPM package gets one language server, not two |

### G7: Xcode projects and iOS

SweetPad covers schemes, destinations, build, run, stop and clean. Its debugger (`sweetpad-lldb`) and its default build server need the separate `sweetpad` CLI, which its VSIX does not hold, and it never uses the lldb-dap extension. The rest is a built-in extension of the port, `port/extensions/xcode` (`rscode.xcode`), off when no Xcode project is open. Its run bar is the `titleBar` menu, so it needs no Rust.

| Id | Size | Failing condition | Depends on | Check |
|---|---|---|---|---|
| W1, merged | M | Without the `sweetpad` CLI on the machine, SweetPad's code intelligence and debugging fail in an Xcode project | approved on 2026-12-20, bundled with CLI 0.1.36 and dependency notices | A package test for the binary, its hash and signature; the iOS fixture without Homebrew on PATH |
| W2, merged | M | Opening an Xcode project shows no Run or Stop, and F5 without launch.json does not debug on a simulator | E1 | `bun test port/extensions`; the iOS suite of the journey |
| W3, merged | L | Tests in unopened files are missing, failures carry no xcresult message, no coverage | W2 | Parser tests on recorded tool output; the iOS suite |
| W4, merged | M | A new file in a classic group is not compiled: no target membership | W1, W2 | Add, rename and remove in a fixture, then compare the membership |
| W5, merged | M | Groups, targets and packages are not visible | W1, W2 | Tree test on recorded output, classic and synchronized folders |
| W6, merged | M | No archive, export or TestFlight upload | W1, W2 | Recorded arguments; a non-default scheme chosen in SweetPad reaches the archive |
| W7, merged | M | Team, bundle id, capabilities, build settings and package dependencies need Xcode | W4 | Set in a fixture, read back |
| W8, merged | M | Device debugging, pairing, sanitizers and Instruments need Xcode | W2 | Argument tests, then one run on a device by hand |
| W9, merged | L | `.xcstrings` and `.xcassets` open as raw files | W2 | A round trip keeps untouched content byte for byte |
| W11, merged | S | `.ips` crash logs open as raw JSON | W2 | A recorded crash and its dSYM give file and line |

The owner's decision of 2026-12-20 (second one): previews, new targets, storyboards and xibs, Core Data models, the view hierarchy debugger and provisioning are in scope too. Nothing a developer does daily may need the Xcode window. Open in Xcode stays as a way out.

### G10: what was left to Xcode

The previews and the view hierarchy share one piece: a small library of the port's own, compiled on the user's machine with the user's Xcode and loaded into a debug build on the simulator. It never goes into an archive.

| Id | Size | Failing condition | Depends on | Check |
|---|---|---|---|---|
| V1, merged | L | A file with `#Preview` or `PreviewProvider` shows nothing without Xcode | W2 | The fixture's previews render in an editor beside the code, follow an edit, and take a tap |
| V2, merged | L | A wrong layout can only be inspected in Xcode | V1's library | The hierarchy of the running fixture with frames, properties and an exploded view, from a running and from a paused app |
| V3, merged | M | A test, widget, framework or extension target needs Xcode | W4 | Each template is added to a fixture, builds, and its tests run; a project not made by XcodeGen too |
| V4, implemented, account checks open | M | A capability is written to the project, and the next device build fails for its profile | W7, V3 | The state of each profile against the entitlements is shown; creating one is an explicit action through xcodebuild; recorded arguments, and a run by the owner with a real account |
| V5, merged | L | `.xcdatamodeld` opens as a folder of raw XML | W9 | A round trip keeps untouched content; an edited model compiles with `momc` and loads in Core Data |
| V6, merged | XL | `.storyboard` and `.xib` open as raw XML | W9, V1's library | Outline, canvas and inspector; an edited file compiles with `ibtool`, opens unchanged in meaning, and renders as the simulator does |

### G9: extensions in the product

| Id | Failing condition | Owner | Check |
|---|---|---|---|
| E1 | `port/product.json` `portBuiltInExtensions` does not list the four extensions, pinned to stable versions with their hashes, for macOS only | developer | `bun test port/tools`, and the fetch into an empty folder |
| E2 | An extension that ships must send no telemetry and start no process the session does not need (`port/notes.md`, "Built-in extensions") | developer, then security | `port/tools/privacy` checks over the fetched extensions |
| E3 | Two debug types and two language servers must not compete for one file | developer | The journey with all four installed |

### G8: after the journey passes

| Id | Failing condition | Owner | Check |
|---|---|---|---|
| P1, measured | No number for the cost of these extensions on a hot path: scrolling a large Swift file with semantic tokens and inlay hints, stepping with a large Variables view | developer | The gates of `docs/performance.md` before and after, starting with `port/tools/checks/cargo-test -p app scroll_frame_time` |
| P2, out of scope | Linux and Windows not exercised | QA | The journey on `port/tools/build/linux-build` and `port/tools/build/windows-build` with the Swift toolchains for those systems |
| P3, superseded by G9 | A user opening a `.swift` file gets no pointer to the extension | owner decides, then developer | If accepted: a recommendation entry in `port/product.json`, covered by the tests of `workbench/services/extensionRecommendations` |
| P4, documented | Ledger and documents do not say what was verified | director | A row or evidence cell per fixed gap, `bun port/tools/ledger/ledger-check.ts`, `bun port/tools/ci/docs-check.ts`; README and `site/` updated together if the README gains a line |

## Acceptance journey

The one path H3 writes down and every group is judged against, on a clean profile:

1. Use a packaged macOS build with the pinned Swift and lldb-dap extensions and an empty user extension directory.
2. Open the H1 package; the extension activates, the package resolves, indexing finishes.
3. Complete a member, jump to a definition in another file and to one in the SDK, rename a symbol.
4. Run Build All; introduce an error and see it in Problems; fix it.
5. Run all tests from Test Explorer; one fails with a readable message; debug that test.
6. Set a breakpoint in the executable, press F5, inspect a Swift struct and an Objective-C object, evaluate in the Debug Console, step, stop.
7. Open the Objective-C CLI folder with clangd installed; navigate, then debug it with `lldb-dap`.
8. Restart Extensions and repeat step 6.

## Original implementation order

1. D1, then H1, H3 and H4 in parallel. H2 after H1.
2. G1 in parallel with G0: A3, A5 and A6 are free to start now; A1, A2 and A4 are other contributors' open PRs to review or wait for.
3. One baseline run of the journey on a local build of `main` plus the three open PRs. Each failure becomes a gap entry in its unit's row and a GitHub issue; that list replaces the "probe" rows.
4. G2 and G6 in parallel (different extensions, different code), then G3, G4, G5 in that order, since tests need tasks and debugging tests needs both.
5. G7 if in scope, then G8.

## Environments

- macOS on Apple silicon with Xcode: the toolchain here already has `swift`, `sourcekit-lsp` and `lldb-dap`. All of G0 to G6 can run on it.
- GUI checks (`ui-pair`, the journey) need a GUI lane. Without Studio access they run on a local build, by hand or scripted, and the report says so.
- The reference for every comparison is VS Code 1.151.0 with the same extension versions, pinned in the results file.
- Linux and Windows through the build tools named in P2.

## Integration evidence

The implementation is for macOS. Checks below used Apple silicon, Xcode 27.3 and an iOS 27.3 simulator. Each line states the scope of the evidence. A probe outside that scope remains a candidate for a future check.

| Rows | Exercised behavior | Evidence and limits |
|---|---|---|
| H1, H3, E1, E3, W1–W3 | The macOS bundle loads Swift, lldb-dap, clangd, SweetPad and the CLI from the app with isolated user data. | `port/tools/extensions/swift-journey`, `port/fixtures/extensions/swift-journey-tests/tests/suites`. The three suites exercise a subset of G2–G7. |
| L, O, X | A symbol command can load a closed file and retain it through concurrent replies. Directory errors offer opening or revealing the folder. Explorer auto-reveal respects the URI scheme. | `app/src/workbench/goto_symbol/tests.rs::execute_reference_provider_resolves_a_closed_file_until_the_last_reply` and `explorer_actions/tests.rs::auto_reveal_checks_the_scheme_of_the_row_and_the_custom_editor_resource`. Upstream file gaps are tracked in `workbench/contrib/files`. |
| W4, W5, W7 | Project switcher, active file, groups, target membership, package references, Info.plist dictionaries and arrays, per-target settings. | `port/extensions/xcode/test/file-plans.test.ts`, `settings-session.test.ts` and `tree-data.test.ts`. Checked the bundled editor with a copy of `port/fixtures/swift/ios-groups` in both appearances. Moves across synchronized boundaries are refused. |
| W2, W3, W8, X1–X4, X9 | Simulator Run with diagnostic flags and launch arguments. F5, restart into a new process, line stop, variables, `po self`, continue and stop. | Real LLDB and simulator sessions. Test debugging also stopped in hosted XCTest, hostless XCTest, hostless Swift Testing and UI tests using Xcode test products, LLDB and a mock editor API. The signed-device route remains open. |
| W2, W3, X2, X4 | Native macOS and Mac Catalyst are separate destinations with scheme arguments, build products and test hosts. | Built both variants and stopped in one selected test with real LLDB. An attach can miss a short app-hosted test under load. See [Mac testing](../../docs/debug.md#debug-an-apple-app). |
| W8, X4 | [Process gauges](../../docs/debug.md#monitor-a-running-process) use a running app's counters. Mac impact and iOS Power Score have distinct units. | The Mac helper followed a real process and stopped on exit. A paired physical iPhone returned CPU, memory, disk, network, wakeups and device power data for a test app. Automatic device F5 is a separate owner check. |
| W7, V4 | Target settings and signing share navigation, grouped fields and responsive tables in both themes. | The WebKit check used local data. Target switches retained draft edits and the selected build configuration. Checks covered missing configurations, plist edits and pending changes. The real account steps remain open. |
| X2, X4 | The Islands LLDB console completes command words and Swift members, keeps a multiline draft and displays both static print trees and adapter-backed objects. | A stopped Swift process printed `10` for a three-line block submitted by one `evaluate` request. Ctrl+Space on a member access listed three real fields when the adapter returned no completion targets. Keyboard, selection, undo, paste, paging and stale-response cases are in `app/src/workbench/debug_console/lldb_tests.rs` and `app/src/workbench/debug_console/repl_suggest/tests.rs`. See the [console guide](../../docs/debug.md#lldb-in-the-islands-design). |
| W9, V5 | The navigator opens the asset catalog and the current version of a model. String catalogs, colors and Core Data models use the editor theme. | Opened the fixture editors in light and dark. Asset creation, filtering, permission checks and version routing have focused tests in `port/extensions/xcode-catalogs/test` and `port/extensions/xcode-coredata/test`. |
| V1 | Eleven previews including SwiftUI, UIKit, a provider and a linked package, a deliberate crash mapped to source, interaction and an edit. A standalone Swift package also produced a preview with a generated simulator host. | `port/extensions/xcode-previews/lib/session.js::PreviewSession`, `port/extensions/xcode/lib/preview-host.js`. One first render took 27.116 s, the edit 5.144 s and the standalone package 19.282 s. The kit ran on arm64 and cross-compiled for x86_64. |
| V2 | Captured a running simulator and a process at a user breakpoint. Repeated inspection while the process was starting, preserved the breakpoint, inspected view ownership and constraints, and checked the exploded view. | `port/extensions/xcode-previews/lib/debugger-eval.js::dumpThroughDebugger` and `kit/Inspector.swift::inspectorDump`. SwiftUI hosting views mark the boundary of the UIKit tree. |
| V2 | [Memory Graph](../../docs/debug.md#explore-a-memory-graph) shows object references, cycles and paths from roots. | Checked `port/extensions/memory-graph/lib/apple.js::readApple` on a Swift process, an iOS simulator application and a local `.memgraph`. The simulator check used the real process helper and a mock editor API. The frame reader ran against LLDB and debugpy. The physical device path has not been exercised. |
| V3, V4 | Created 15 templates across five fixture projects. Checked builds, target embedding, model resources, schemes, test results, project edits and Undo. | `port/extensions/xcode/test/targets-proof.test.ts` with `RSCODE_XCODE_BUILD=1` passed 10 cases and 111 assertions. Profile checks used local fixtures and recorded arguments. No account changes, device registration or distribution upload. |
| V6 | The library supports 13 iOS storyboard scene types (11 controllers, a storyboard reference and a main menu) and 10 tvOS scene types. Inspector edits include text, images, states, size classes, gestures, relationships and constraints. Drag, resize, keyboard edits and Undo update the source. | `port/extensions/xcode-storyboard/test/canvas-page.test.ts` exercises the real page and its message protocol. Focused `ibtool` checks compile and reopen edits. `test/proof-sim.test.ts` confirmed freeform bounds, edited text, device size, a standalone nib and three independent roots of another nib. See [implementation limits](../notes.md#apple-development-in-islecode). |
| P1, P4 | Release frame timings for Swift and Variables. Results distinguish predecoded model replacement from end-to-end debugger latency. | [Measurements and implementation notes](../notes.md#apple-development-in-islecode), [ledger](../ledger.md#work) and the macOS fork section of [README](../../README.md#swift-and-objective-c-on-macos). |

The local `port/tools/extensions/swift-journey` runs used the packaged app, separate user data, an empty user extensions directory and no CLI override. Each iOS run created a fresh simulator. All five runs exited successfully with no skipped checks.

| Suite | Packaged revision | Checks passed | What ran |
|---|---|---|---|
| Swift package | `63a5d16914c` | 23/23 | SourceKit, SwiftPM build, rename, semantic tokens and LLDB |
| Objective-C | `63a5d16914c` | 13/13 | clangd, line breakpoint, variables, expression and stepping |
| iOS | `63a5d16914c`, then `855e854a419` twice | 38/38 on each of three consecutive runs | Project navigator, target settings, signing panel, six resource editors, SweetPad build, Objective-C before and after BSP setup, three debugger entry points, SwiftUI preview and Xcode Tests |

The second package added three Interface Builder changes. In the running app, adding a prototype and undoing it restored the saved state. A navigation item with a center group, two buttons and a collapsed title reopened with those edits intact. Editing an external XIB object and the window's visibility, undoing and saving restored the original bytes. Both edited files compiled with `ibtool`.

A subsequent package at `7f1bba7c11b` added the image picker, Catalyst control styles, main menus, controller shortcuts, unwind and custom segues, and table refresh controls. The app opened a storyboard with a menu. A separate check drove the bundled editor session through nine edits on a copy, saved it, then compiled and rewrote it with `ibtool`. No errors, warnings or notices. Reopening the rewritten file preserved both entry points, the First Responder actions, the relocated Shift-Command-L shortcut, an unwind to Exit and the refresh title with its font size. All six connections resolved across three scenes. The five journey runs above were on the earlier revisions.

The macOS bundle includes the selected light and dark app icon, the process sampler, the SF Symbols helper and the notice files for the SweetPad CLI. Local packaging used an ad hoc identity. `codesign --verify --deep --strict` passed and Gatekeeper returned status 3. This build has no Developer ID signature or notarization.

The owner checks in [swift-objc-handoff.md](swift-objc-handoff.md#for-the-owner) remain separate. The probe list also includes extension walkthroughs, alternate toolchains, other adapter modes and an external CodeLLDB installation. No full coverage claim is made for these cases.
