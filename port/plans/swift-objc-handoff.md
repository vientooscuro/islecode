# Handoff: Swift, Objective-C and Xcode projects

Updated 2026-12-20. The implementation and [integration evidence](swift-objc-support.md#integration-evidence) supersede the initial pause record. The [owner checks](#for-the-owner) still apply.

## The goal

RSCode replaces Xcode for iOS development on macOS. Nothing a developer does daily may need the Xcode window. Xcode's command line tools stay installed and are used. macOS only. Everything ships inside the product. The owner asked for every item below, so none of them is optional.

## Integration status

1. Integrated new targets and provisioning first, followed by previews and hierarchy inspection. The local branches remain available. The integration uses the reviewed target changes without importing machine-specific material from the original branch.
2. Checked the project selector, file reveal, title bar, target settings, signing, catalogs, Core Data, Storyboard, XIB, previews and view hierarchy in the running app with isolated user data and light and dark themes. Checked the simulator debugger with a real line stop, restart, variables, console, process charts and symbolic breakpoint editor.
3. Added settings, signing, navigator activation, six resource editors and a source preview to `port/fixtures/extensions/swift-journey-tests/tests/suites/ios.js`. The journey observes editor tabs and command results. The separate window checks cover appearance and input.
4. [Packaged runs](swift-objc-support.md#integration-evidence) passed 23/23 Swift package checks, 13/13 Objective-C checks and 38/38 iOS checks on each of three consecutive runs.
5. Added the Storyboard inspector, canvas layout, size classes, image resolution, launch restrictions, simulator Run diagnostics, debugging for hostless and UI tests, group moves, structured Info.plist editing, index updates and cleanup, a transient model for provider commands, and CLI dependency notices. The two files gaps are closed in [the ledger](../ledger/units/workbench-contrib.md). [Frame measurements](../notes.md#swift-and-variables-frame-timings) cover Swift and Variables.
6. Updated the support plan, implementation notes, coverage, README and site. The URI start handler remains disabled by decision.
7. Added My Mac and Mac Catalyst build, run, debug and test destinations, Mac interface controls, LLDB variable actions, symbolic breakpoint actions and [process monitoring](../../docs/debug.md#monitor-a-running-process). Measured a running test app on a paired physical iPhone and a local Mac. The device F5 and account checks below are independent.
8. Added the Islands [Xcode navigator and local build reports](../../docs/debug.md#build-and-inspect-an-xcode-project), searchable scheme, target and destination pickers and an [Xcode test tree](../../docs/test-explorer.md#xcode-tests). Verified single-method selection and retry against a macOS project containing XCTest and Swift Testing targets.

## Remaining boundaries

- Apple silicon was used for the simulator checks. The Intel simulator kit was cross-compiled. Device pairing and account flows require the owner.
- Storyboard Design estimates supported UIKit layouts. Render compiles a scratch copy on a simulator and substitutes UIKit classes for application classes. Some custom or legacy encodings are preserved for editing as text. Xcode 27.3 reset the image picker source to Photo Library and failed to compile a custom Preview trigger. The Compatibility section can move a menu shortcut that fails nib compilation to a controller. Cross-scene data sources, full UIKit solver equivalence and native AppKit editing are outside this evidence.
- The hierarchy shows SwiftUI hosting views and UIKit ownership. It can identify direct conflicts. [Memory Graph](../../docs/debug.md#explore-a-memory-graph) can capture a tracked Mac, Catalyst or simulator app. A paired phone supports a stopped frame or an exported Xcode graph.
- Short Mac app-hosted tests may exit before LLDB attaches. The debug profile reports the failure and does not rerun tests automatically. A separate Xcode window starting the same executable while LLDB waits can race the test runner. The device counters depend on the iOS Instruments services available on the connected phone.
- The preview kit uses simulator-only SPI and needs another compatibility check with each Xcode upgrade. Idle frame transmission stopped in the measurement, but the higher retained memory after scrolling remains a follow-up.

<details>
<summary>Historical snapshot before integration, 2026-12-20</summary>

### State at the pause

`main` of the fork holds everything in this table. The two branches after it are local, not pushed.

| Part | Where | Proven | Not proven |
|---|---|---|---|
| Swift packages | `swiftlang.swift-vscode` and the patches of `port/tools/build` | Live in the packaged app, 23 of 23 steps | Test Explorer, DocC, the walkthrough, toolchain picker (rows L6 to L8, B2 to B5, T1 to T4) |
| Objective-C | clangd, sourcekit-lsp, `port/tools/build/c-family-owner.js` | Live in the packaged app, 13 of 13 | Rows O2 to O4 beyond definition, hover and diagnostics |
| Xcode projects: build, run, F5 on a simulator, tests | `port/extensions/xcode`, SweetPad with its CLI | Live in the packaged app, the whole `ios` suite | The title bar buttons and the F5 key were never pressed: the suite calls commands and `startDebugging` |
| Project view, files and membership, target settings | `port/extensions/xcode` | Real `xcodebuild` runs on fixtures, with and without XcodeGen | Never seen in the app |
| Devices, debugging one test, archive, upload, crash logs | `port/extensions/xcode` | Pieces against real tools; arguments with stubs | Any device, any signed archive, export, validation or upload; the wiring of `port/extensions/xcode/test-debug.js` end to end |
| String and asset catalogs | `port/extensions/xcode-catalogs` | Unit tests, `xcstringstool`, headless Chrome | Never seen in the app |
| Core Data models | `port/extensions/xcode-coredata` | 49 kinds of edits through `momc`, generated classes compile | Never seen in the app |
| Storyboards and xibs | `port/extensions/xcode-storyboard` | `ibtool`, 27 edited documents on a simulator, an outlet and an action that fire | Never seen in the app; not in the last package |

The last full Rust run was 4706 tests of `app` and 158 of `exthost`, with clippy clean. `native` has not changed since, so only extensions, tools and documents need checks until it does.

### Branches at the pause

Both have a clean tree. On each, `bun test port/extensions` and the docs check passed when the work was paused.

### `swift-targets`: rows V3 and V4, new targets and provisioning

It merges into `main` without a conflict. 587 tests pass. The notes on the branch say that every template compiled and was embedded, and that a Core Data model with versions was built into the app bundle. The director has not checked this and has not reviewed the code.

1. The last commit is a work in progress: one line in `port/extensions/xcode/lib/target-templates.js` gives the Intents Extension a default intent. Decide whether it is right, then build that template again.
2. Review before merging. Two security findings were fixed here: deleting a target could offer the wrong folders for the Trash, and scheme files were written without a workspace check. Check `delete-files.js` and `writeExtra` / `removeExtra` in `pbxedit.js` yourself.
3. Run `targets-proof.test.ts` with `RSCODE_XCODE_BUILD=1` and read the results. No report shows the unit, Swift Testing and UI test targets running on a simulator: do that.
4. The owner has to try provisioning with a real account. The steps are in "For the owner".

### `swift-preview`: rows V1 and V2, SwiftUI previews and the view hierarchy

It conflicts with `main` in `port/notes.md` only: keep both sides. 405 tests pass. The worker was stopped before its final report, so treat its notes as claims.

1. The approach: a small library, compiled on the user's machine, is loaded into the debug build on the simulator. It finds `#Preview` and `PreviewProvider` types in the loaded images, replaces the app's root UI and sends frames over a unix socket. The findings are in the branch's entry of `port/notes.md`; read it first.
2. Prove it again and look at the pictures: each preview of `port/fixtures/swift/ios-previews`, an edit, a tap that changes state, the crash with its line, the hierarchy of a running and of a paused app.
3. The notes mention measurements but hold no numbers. Measure the first and the incremental refresh, frame rate, CPU and memory, idle included. An idle preview must cost nothing.
4. Review the socket, the private selectors (simulator only, never in an archive) and everything read from the running app as untrusted data.
5. Left open by the worker: previews in a plain Swift package, the memory graph, view controller ownership, constraint conflicts, Intel simulators. SwiftUI's own views appear only as hosting views and accessibility elements.

### Original implementation order

1. Finish, review and merge `swift-targets`, then `swift-preview`.
2. Look at every new screen in the running app. No one has done this, and it is the largest risk: the project view, target settings, signing, the four editors, previews, the hierarchy, the title bar buttons, in a dark and a light theme. Open a copy of `port/fixtures/swift/ios-groups` with separate user data. Screen access needs the owner's consent.
3. Add those screens to the journey where the `vscode` API allows it.
4. Package again and run all three journeys on the package. Run `ios` at least three times: both real defects of that suite appeared only on repeats.
5. Close the gaps below, most visible first.
6. Update rows and evidence in [swift-objc-support.md](swift-objc-support.md) and the ledger, then `README.md` together with `site/`.

### Gaps at the pause

| Gap | Where |
|---|---|
| No live Auto Layout on the storyboard canvas, size-class variations are read-only, asset images are placeholders, launch screen limits are not shown | `port/extensions/xcode-storyboard` |
| Sanitizers and scheme diagnostics reach Debug and Test, not Run, which is SweetPad's command | `port/extensions/xcode/lib/diagnostics.js` |
| UI tests and test bundles without a host cannot be debugged | `port/extensions/xcode/test-debug.js` |
| Moving a group to another parent, editing arrays and dictionaries of Info.plist | `port/extensions/xcode` |
| Clean leaves the build server's folder (about 255 MB on the fixture) | `port/tools/build/sweetpad-index.js` |
| The first hover in another module after a build took 17 to 26 s once, on a loaded machine | the same folder; measure on a quiet one |
| A fresh edit in another module shows only after the language server restarts | SweetPad's build server |
| `vscode.executeReferenceProvider` failed once for a document whose editor was closed; not reproduced alone | a possible difference from upstream in `native` |
| Two gaps found on the way: no "is a directory" placeholder, and `explorer.autoReveal` ignores the scheme | ledger row `workbench/contrib/files` |
| The SweetPad CLI archive has no license notices for its Rust crates | packaging |
| No numbers for scrolling a large Swift file or a large Variables view | row P1 |

Row X8, the start link of lldb-dap, is closed on purpose: a web link could run any command, so `fetch-builtin-extensions` removes the handler.

</details>

## For the owner

Only the owner can do these, and no agent may do them instead.

1. A device on iOS 17 or later: Choose Destination, Pair Device if needed, F5 to a breakpoint.
2. A signed scheme: Archive, Validate, Export. Upload only when a real upload is wanted: it cannot be undone.
3. In Signing and Provisioning, Read Profiles, add a capability, then Create or Update Provisioning Profile, once without and once with device registration.
4. Remove a user-installed `llvm-vs-code-extensions.lldb-dap`: it replaces the built-in one and still has the link handler.
5. A Developer ID signature and notarization, when the app goes to anyone else.

## How to work here

- Setup: Rust 1.100.0, Bun 1.4.5 and Zig 0.17.1 on `PATH`, `upstream` linked to the VS Code checkout, one worktree per task. Run `port/tools/build/fetch-builtin-extensions` only with a folder of its own: without one it writes into `upstream`.
- Journeys: `port/tools/extensions/swift-journey package|objc|ios`. `APP` may name the binary inside a packaged app. `JOURNEY_ONLY`, `JOURNEY_SETTINGS`, `JOURNEY_LOGS` and `JOURNEY_TIMEOUT_SCALE` help to investigate. They open windows.
- Packaging: after a release build and `port/tools/build/build-exthost`, run `port/tools/macos/package-app`. The packager reads the document types from the reference build when available and falls back to the upstream source. An ad hoc build can pass `codesign --verify --deep --strict` and still return status 3 from Gatekeeper.
- Load: builds and tests of Rust, `xcodebuild` and package builds go through `port/tools/infra/build-slot`. One booted simulator at a time. With three of them and other sessions the machine reached a load of 839, and timeouts looked like defects.
- A timeout is not a verdict, and a green run is not proof of a race that did not happen. Read the log before you blame the app or the test.
- Put Xcode fixtures in a real path: under `/tmp` breakpoints miss without the source map.
- `bun test` sometimes never reports the exit of the first child it spawns: use the `beforeAll` of `port/extensions/xcode/test/exec.test.ts`.
- Every `xcodebuild` that builds goes through `waitForBuilds` in `port/extensions/xcode/ui.js`.
- Everything from a project is untrusted: paths through `port/extensions/xcode/lib/safe.js`, new files with the `wx` flag, no `RegExp` from document text, scanners that cannot loop. Reviews found each of these mistakes at least once, so look for them before merging.
- `port/notes.md` conflicts on almost every merge. Check for conflict markers before committing.
- Bumping SweetPad, its CLI, swift-vscode, clangd or lldb-dap: new hashes, the patches of `fetch-builtin-extensions` must still match, `gh attestation verify` for the CLI, then all three journeys. lldb-dap is a pinned nightly.
- Commits and pushes follow the owner's rules: English, one line, no attribution. Push to the fork only, never to `rokartur/rscode` unless asked.
