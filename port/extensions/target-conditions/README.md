# Target Conditions

One codebase often builds several app targets that differ by compilation conditions (`#if APP_A` / `#elseif APP_B`). This extension dims, in Swift and Objective-C files, the `#if` branches that the chosen target and configuration do not compile, the way CLion and clangd's inactive regions do and Xcode does not. A hover on an `#if`, `#elseif` or `#else` line lists which application targets of the project take that branch.

## The choice

The status bar shows `Conditions: <Target> · <Configuration>`. By default it follows the Xcode extension (`rscode.xcode`): the application its chosen scheme runs (the scheme's `LaunchAction`, else the target named as the scheme, else the first application target that compiles the file) and its chosen configuration. Clicking it picks another target, then a configuration, or Follow Scheme. The choice is kept per project in workspace state.

The destination chosen in the Xcode extension gives the SDK (`iphonesimulator`, `iphoneos`, `macosx`, …) the settings are read for, so `[sdk=iphonesimulator*]` settings count on a simulator only. Without a chosen destination each target is read on its own device SDK, and `targetEnvironment(simulator)`, `TARGET_OS_SIMULATOR` and `arch()` stay unknown.

A file that the chosen target does not compile is not dimmed; its hover says so and names the targets it is in.

## What decides a branch

- Swift: the target's `SWIFT_ACTIVE_COMPILATION_CONDITIONS` and every `-D` in `OTHER_SWIFT_FLAGS` (not the argument of `-Xcc` or `-Xfrontend`); `os()`, `arch()`, `targetEnvironment(simulator)` and `targetEnvironment(macCatalyst)` from the platform the settings are for; `swift()` from the target's language mode and the compiler of `xcrun swift --version` (a Swift 6 compiler is 5.10 in Swift 5 mode); `compiler()` from that compiler; `_endian`, `_runtime`, `_pointerBitWidth` and `_ptrauth` from the platform.
- Objective-C and C: `GCC_PREPROCESSOR_DEFINITIONS` and `-D` in `OTHER_CFLAGS`, with their values; the `TARGET_OS_*` and `TARGET_CPU_*` macros of TargetConditionals.h and the architecture macros (`__arm64__`, `__x86_64__`) for the platform; `__OBJC__` and `__cplusplus` by language. `#ifdef`, `#ifndef`, `#elif`, `#elifdef`, `#elifndef`, `defined`, integer arithmetic and comparison as the C preprocessor evaluates them.
- Unknown, so never dimmed: `canImport()`, `hasFeature()`, `hasAttribute()`, `__has_include()` and other function-like macros, a macro the file itself `#define`s or `#undef`s, and a name that no target in no configuration of the project sets (it may come from a header, a package or a script). A name that some target or configuration sets is false where it is not set: `DEBUG` is false in Release.
- Three values: `false && unknown` is false and `true || unknown` true. A branch whose truth depends on an unknown stays lit; so does an `#elseif` or `#else` after one, unless its own condition is false or an earlier branch is surely taken. A false branch inside an unknown one is still dimmed: it is compiled in neither case. A condition that does not parse dims nothing.

Directives inside block comments (nested in Swift), multi-line and raw strings are not directives. The directive lines themselves stay lit, as in clangd.

### Objective-C and clangd

clangd (the bundled `llvm-vs-code-extensions.vscode-clangd`) has inactive regions of its own (`textDocument/inactiveRegions`, settings `clangd.inactiveRegions.opacity` and `clangd.inactiveRegions.useBackgroundHighlight`), from the flags of a compilation database. It serves an Objective-C file only when the nearest marker is `compile_commands.json` (also in `build` or `out`), `compile_flags.txt` or `.clangd` (port/tools/build/c-family-owner.js); in an Xcode project with SweetPad's `buildServer.json`, sourcekit-lsp serves it, and sourcekit-lsp has no inactive regions (its `initialize` answer has no `inactiveRegionsProvider`, Xcode 27.2). So this extension dims Objective-C files sourcekit-lsp serves and leaves alone the ones clangd serves, whose flags are those of the compilation database, so of whatever target it was generated for. The hover still lists the targets there.

## Cost

- The build settings come from `xcodebuild -showBuildSettings -json -project <project> -alltargets -configuration <configuration> [-sdk <sdk>]`: one run of about 2 s per project, configuration and SDK for all targets, in a child process, one at a time. The chosen configuration is read first, the others next (they decide which names are known). Each entry keeps only the fields above, is stamped with the modification times of `project.pbxproj` and of every `.xcconfig` in the workspace (CocoaPods' included), is kept in workspace state across windows and is read again only when the stamp changed. `xcrun swift --version` runs once per Xcode version.
- Targets, configurations and target ids come from `project.pbxproj`, read once per modification. Which targets compile a file comes from the Xcode extension's `targetsForFile`, once per file until the project changes.
- An edit renders after 150 ms of quiet, only in visible editors, with no I/O: the text is scanned for directives (a native regex jumps from one `/`, `"` or `#` to the next, a comment or string is skipped whole), each directive is evaluated once for the chosen target, and `setDecorations` is called only when the ranges changed. A 10 000-line Swift file with 200 directives and a string and a comment on every line takes about 2 ms (`test/perf.test.ts`).

## Settings

| Setting | Default | |
|---|---|---|
| `rscode.targetConditions.enabled` | `true` | Dim the branches the chosen target does not compile |
| `rscode.targetConditions.opacity` | `0.55` | The opacity of the dimmed lines |

## Commands

- Target Conditions: Select Target and Configuration... (also the status bar item)
- Target Conditions: Show Active Compilation Conditions: the Swift conditions, the C macros and the platform facts of the current choice
- Target Conditions: Reload Build Settings: forgets the cached settings and asks the Xcode extension again

## The Xcode extension's API

Used: `selection({ ask: false })`, `targetsForFile(file, containerPath)`, `observeDestination(listener)` and `tool(name)`. Three gaps, worked around here:

- `selection()` runs `xcodebuild -list` on every call, and there is no event when the scheme or configuration changes. This extension asks once, again when `sweetpad.build` settings or the destination change, at most every 30 s when the window gets focus, and on Reload Build Settings. Proposed: `observeSelection(listener)` that calls back with `{ container, scheme, configuration, destination }` whenever one changes, without running anything.
- `targetsForFile()` gives `<project>:<target id>` only. This extension reads the target names and configurations from `project.pbxproj` itself (`lib/project.js`). Proposed: `projectTargets(projectPath)` returning `[{ id, name, productType }]` and the project's configurations, from the model the Xcode extension already keeps.
- The scheme's application target is read from its `.xcscheme` file here. Proposed: `selection()` could include `appTarget: { project, id, name }`.

## Design notes

Read before writing it, as AGENTS.md asks:

- clangd's inactive regions (`clang-tools-extra/clangd/SemanticHighlighting.cpp`, `getInactiveRegions`, and the `textDocument/inactiveRegions` notification) with vscode-clangd's `src/inactive-regions.ts`: the server knows the regions from the preprocessor; the client keeps them per file, applies them to visible editors when they change or become visible, and draws a whole-line `TextEditorDecorationType` with `opacity` (default 0.55) or a theme background color. Taken: whole-line decorations with reduced opacity and the same default, directive lines left lit, decorations for visible editors only, rebuilt when the setting changes. Not taken: the background color option, which needs a contributed theme color; one style is enough for now.
- Microsoft's C/C++ extension (`vscode-cpptools`, `C_Cpp.dimInactiveRegions`, `C_Cpp.inactiveRegionOpacity` 0.55, `C_Cpp.inactiveRegionForegroundColor`, `C_Cpp.inactiveRegionBackgroundColor`): the same idea, regions from its own IntelliSense engine for the configuration chosen in its status bar item. Taken: a status bar item naming the configuration, which is also the picker. Not taken: per-color settings.
- swift-syntax's `SwiftIfConfig` (`IfConfigDeclSyntax`, `ConfiguredRegions.swift`, `BuildConfiguration`): a clause is `active`, `inactive` or `unparsed`; once a clause is active the later ones are not evaluated; inside an inactive region nothing is active; a condition that cannot be evaluated is an error and the clause inactive. Taken: the clause rules and the build configuration's questions (`isCustomConditionSet`, `canImport`, `isActiveTargetOS`, `isActiveTargetArchitecture`, `isActiveTargetEnvironment`, `languageVersion`, `compilerVersion`, `endianness`, `targetPointerBitWidth`). Different on purpose: what cannot be decided (`canImport`, a name no target sets) is unknown and stays lit, because an editor that greys out code that compiles misleads more than one that does not grey out enough; and the conditions are evaluated in JavaScript from directive lines, not by parsing the file with swift-syntax, which would cost a parse of the whole document per edit.

Rejected: semantic tokens with a modifier for inactive code (the theme decides the color, and sourcekit-lsp's semantic tokens for the same file would compete with them); a native editor feature (the port matches upstream, which has none; an extension can be turned off).

## Tests

`bun test port/extensions/target-conditions`: the expression parser and evaluator with unknowns, the directive scanner (nesting, comments, strings, `#elseif`, C directives), the ranges, the extraction of settings from recorded `xcodebuild -showBuildSettings -json` output of a made-up project with two application targets (Alpha, Beta) and a test target in two configurations and two SDKs (`test/fixtures/settings`), the cache and its invalidation, the hover text, the status bar choice and its persistence, the timing of a 10 000-line file, and the extension end to end against a fake `vscode`, a fake Xcode extension API and scripts in place of `xcodebuild` and `xcrun`.
