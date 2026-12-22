# Link Errors and Binary Size Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A failed link names the missing or duplicate symbol in Build Reports, Issues and Problems, and Analyze Binary Size shows what takes the space in the built app.

**Architecture:** Both parts live in `port/extensions/xcode` and work with Apple's linker. A line parser turns ld's blocks into issues of the existing report log; a resolver finds the source behind an object file afterwards, off the log's path. The size page builds with `LD_GENERATE_MAP_FILE=YES`, which only relinks, streams the link maps and shows them in a webview.

**Tech Stack:** Node (CommonJS) in the extension host, `bun test`, the shared `webview/ui/islands.css`.

**Not in scope:** LLVM IR and assembly views, LLD as the linker (owner, 2026-12-22).

## Global Constraints

- No path outside the workspace and no string literal of the binary reaches a report or the page.
- Labels use title-style capitalization. Webview pages keep the nonce policy of `lib/webview-page.js` and build the DOM with `textContent`.
- A link map can be hundreds of megabytes: read it as a stream, keep at most 100 symbols per object file.

## Review Focus

- The same undefined symbol for two architectures: one issue.
- Two files of one name in different folders: no guess, the issue goes to the project file.
- A new build starts while a source is being looked up: the late answer is dropped.
- Zero-fill sections (`__bss`): not part of the size.
- A map left by a deleted target: skipped, its binary is gone.

### Task 1: Linker lines to issues

**Files:** create `lib/link-errors.js`; modify `lib/report-log.js`; test `test/link-errors.test.ts`.

**Interfaces:** `createLinkParser().feed(line) -> undefined | issue[]`, where an issue is `{ severity, message, link: { kind: 'undefined' | 'duplicate' | 'missing', name, objects } }`. `log.locate(id, source)` sets the source of a row and its issue and counts `log.located`.

- [ ] Tests from real ld output (Xcode 27.3): undefined C, Objective-C class and Swift symbols, duplicates, a missing library and framework, `ld: warning:` behind xcodebuild's `<project>: <target>:` prefix, `linker command failed` only when nothing better was reported.
- [ ] Implement, run `bun test port/extensions/xcode/test/link-errors.test.ts port/extensions/xcode/test/report-log.test.ts`, commit.

### Task 2: The source behind an object file

**Files:** create `lib/link-source.js`; modify `lib/issues.js`, `reports.js`; test `test/link-source.test.ts`, `test/issues.test.ts`.

**Interfaces:** `identifier(symbol) -> string | undefined`, `sourceOf(object, roots) -> path | undefined`, `locate(link, roots) -> source | undefined`, `anchor(link, issue, scope) -> source | undefined` (the line of `project.pbxproj`).

- [ ] Tests: the marker lands on the line that uses the symbol; an ambiguous name and a missing library go to `project.pbxproj`; a late answer after a new build is dropped.
- [ ] Implement, run the two files, commit.

### Task 3: Link map reader

**Files:** create `lib/link-map.js`; test `test/link-map.test.ts` with the fixture `test/fixtures/link-map.txt`.

**Interfaces:** `readLinkMap(file, signal) -> { path, arch, total, sections: [{ name, size }], groups: [{ name, kind, size, files: [{ name, size, symbols: [{ name, size }], more }] }] }`, largest first.

- [ ] Tests: totals equal the sections without zero-fill, groups for a target, a static library, dynamic libraries and the linker, literals folded, overlapping symbols counted once, dead-stripped lines ignored.
- [ ] Implement, run, commit.

### Task 4: Analyze Binary Size

**Files:** create `size.js`, `webview/size.js`, `webview/size.css`; modify `build.js` (`perform(env, action, { flags, configuration, done })`), `package.json`, `extension.js`; test `test/size.test.ts`.

- [ ] Tests: the build gets the flag and the archive configuration when chosen, maps are found under OBJROOT, a message from the page is checked, a file opens its source.
- [ ] Implement, run, commit.

### Task 5: Proof and documents

- [ ] Run the parser and the reader over a real failing and a real passing build of `port/fixtures/swift/ios-app`; open the page in a browser with real data.
- [ ] `docs/xcode.md`, `port/notes.md`; `bun port/tools/ci/docs-check.ts`; `bun test port/extensions/xcode`.
