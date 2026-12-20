# Handoff: finish the islands design and IsleCode

State of 2026-12-20, work paused by the owner. This file is enough to continue without the earlier conversation. The original plan, with what each part must do, is `docs/superpowers/plans/2026-12-20-islands-design.md`; the decisions and their reasons are in `port/notes.md`, "Islands design, IsleCode and the git tool windows". Where this file disagrees with the original plan, this file is right.

## What the owner asked for

- PyCharm's look and behavior, after the owner's screenshots: the Islands Dark theme, separate panels, a tool window stripe, Project and Structure on the left, a run widget, Pull Requests, a Git window at the bottom and a Commit window on Cmd+K, "with all the functions of IDEA".
- Semantic highlighting: each parameter and variable has its own color, with the spectrum of IDEA's settings page.
- The IntelliJ IDEA keymap as an option and as the default.
- The full width of the bottom panel is optional; it is on by default.
- On macOS the app is called IsleCode, for macOS and iOS development first, with the island icon. Linux and Windows stay RSCode.
- The owner writes Russian: answer in Russian, with `"` quotes, the short dash and "кэш". Code, commits and documents are English.

## Where everything is

| What | Where |
|---|---|
| Everything merged so far | branch `islands-design`, the main checkout, 60 commits over `main`, nothing pushed |
| The fixes of the Git window review | branch `islands-git-log`, worktree `../rscode-worktrees/git-log`, merges into `islands-design` without conflicts |
| Toolchain | `. ~/.local/opt/rscode-env.sh` puts Rust 1.100, cargo-gc, Bun 1.4.5, Zig 0.17.1 and Node 24 on the PATH |
| Upstream VS Code 1.151.0 | `upstream/`, installed and compiled; the worktree has a symlink to it |
| A packaged app, out of date | `native/target/IsleCode.app`: without the Commit window, the IDEA keymap and the Git fixes |

Worktrees and branches named `swift-*` belong to another session of the owner. Do not touch, merge or clean them, nor the untracked files you did not make.

## Done and merged

Each part passed the full `app` suite on its own branch. The counts are from the last run of that branch.

| Part | Code | Last full run |
|---|---|---|
| Semantic highlighting (Python, JS, TS, TSX, Rust) | `native/crates/app/src/rainbow.rs`, `native/crates/app/src/workbench/rainbow.rs` | 4709 passed |
| Theme, chrome, Project, Structure, run widget | `port/extensions/islands`, `native/crates/app/src/workbench/islands.rs`, `native/crates/app/src/workbench/tool_windows.rs`, `native/crates/app/src/workbench/run_widget.rs` | 4766 passed |
| Pull Requests, with a security review and its fixes | `native/crates/app/src/pull_requests.rs`, `native/crates/app/src/workbench/pull_requests_view.rs` | 4768 passed |
| Git window: Log, Console, Worktrees, full-width panel | `native/crates/app/src/git_log.rs`, `native/crates/app/src/git_log/actions.rs`, `native/crates/app/src/workbench/git_log_view.rs` | 4831 passed |
| IntelliJ IDEA keymap | `port/extensions/idea-keymap`, `port/tools/generate/idea-keymap/mapping.ts`, `native/crates/app/src/workbench/keymap_picker.rs` | 4870 passed |
| Commit window and Push dialog | `native/crates/app/src/git_commit.rs`, `native/crates/app/src/workbench/commit_view.rs` | 4892 passed, then one small commit with narrow tests only |
| IsleCode name, icon, first-start copy | `port/product.darwin.json`, `port/macos/AppIcon.icon`, `native/crates/app/src/rscode_data.rs` | 4791 passed, 1 stale test fixed after |

**Not proven:** the merged tip `a83d40fa155` of `islands-design` has not been compiled or tested in Rust. Its run was stopped by the pause. It merges the Commit window with the keymap and adds the Commit keys and the test `the_commit_keys_follow_the_design`. The Bun tests of `port/tools/generate` and `port/tools/package` and `docs-check` passed on it.

## To do, in this order

### 1. Prove the merged tip

Run on `islands-design`, fix what fails, and change no expected upstream value to make a test pass:

```bash
port/tools/infra/build-slot port/tools/checks/cargo-test -p app
port/tools/infra/build-slot port/tools/checks/cargo-test -p exthost
port/tools/infra/build-slot port/tools/checks/cargo-test -p config
port/tools/infra/build-slot bash -c 'cd native && cargo gc clippy --workspace --all-targets --locked -- -D warnings'
bun test port/tools port/extensions
bun port/tools/ledger/ledger-check.ts
bun port/tools/ci/docs-check.ts
```

Done when all exit 0. Clippy had dead-code errors in `native/crates/app/src/git_command.rs` until the Git window used it; they must be gone without an `allow`.

### 2. Finish the fixes of the Git window review

An independent review found 7 serious and 7 lesser ways to lose files or commits. The branch `islands-git-log` has:

- `5ea3aaa0d5e`: the fixes of all 14 items and most of the minor ones in the model, in a new file guards.rs beside actions.rs, with 22 tests on real repositories. The model tests passed (44 of 44, in a scratch crate outside the repository). In the app one test had failed before that commit, at the `expect` helper of `native/crates/app/src/git_log/tests.rs`, and no later run in the app is recorded.
- `eb1c7ec805a`: the merge of `islands-design`.
- `86b9139c9aa`, marked wip: `rscode.git.push` and the other palette commands say why they cannot run when the Git window was never open (no repository, detached HEAD, no remote, Restricted Mode), with two window tests. Never compiled on the merged tree.

Steps: compile and run `git_log`, `git_actions`, `commit_view` and `push`; fix; check in the code that each item below has a test that fails without its fix; see where the branch name typed in the question "leave a detached HEAD, New Branch" goes, which the last worker was about to look at; reword the wip commit; run the full suite and clippy once; merge into `islands-design`.

| # | What was lost or wrong | Test on the branch |
|---|---|---|
| 1 | Hard reset, also Stash and Reset, destroyed untracked files where a tracked file became a folder or the reverse | `a_hard_reset_keeps_untracked_files_where_tracked_ones_were` |
| 2 | The question about lost changes left out a file after a rename of a short path | `every_changed_file_is_named_after_a_rename` |
| 3 | Reword and Squash amended a foreign commit when the picked one vanished | `a_vanished_commit_does_not_pass_its_message_or_changes_on` |
| 4 | Checkout and New Branch ran during a rebase, merge or cherry-pick | `no_branch_moves_while_an_operation_waits` |
| 5 | Ignored files were overwritten: another case of the name, a nested repository | `a_file_of_another_case_or_of_a_nested_repository_is_not_overwritten` |
| 6 | Commits made on a detached HEAD were left behind | `commits_of_a_detached_head_are_not_left_behind` |
| 7 | Removing a worktree deleted ignored files and commits without saying so | `a_worktree_is_not_removed_with_what_only_it_has` |
| 8 | Abort and Skip understated the loss | `skip_and_abort_name_what_they_discard` |
| 9 | Rebase flattened merges | `a_rebase_does_not_flatten_a_merge` |
| 10 | Rebase moved other branches with `rebase.updateRefs` | `a_rebase_moves_no_other_branch` |
| 11 | A failing hook lost the typed message | `a_failing_hook_does_not_lose_the_message` |
| 12 | Files marked assume-unchanged were overwritten | `a_file_marked_unchanged_keeps_its_content` |
| 13 | Deleting a branch counted the stash as another branch | `a_stash_or_head_does_not_count_as_a_branch` |
| 14 | A merge with a renamed folder overwrote an ignored file | `a_merge_into_a_renamed_folder_keeps_the_ignored_file_there` |

Also check that Squash names the git version it needs if it uses `fixup -C`, and what it does on an older git.

### 3. Review the Commit window for data loss

It was started and stopped before it reported anything, so do it from the start. Use a reviewer who did not write the code, read-only, with real git in temporary repositories and the same command lines as the code. Code: `native/crates/app/src/git_commit.rs`, its folder, `native/crates/app/src/workbench/commit_view.rs` and its folder. The same kind of review found serious faults in both Pull Requests and the Git window, so do not skip it.

- Does a commit ever hold something unchecked, or miss something checked? Does staged work for other paths change? Is the tree or the index different after a failure? Does the window report what is not so?
- Cases: partial staging from outside, intent-to-add, renames also by case only, a file that became a folder and the reverse, mode changes, symbolic links, submodules, CRLF and autocrlf, clean filters and LFS, no last newline, binary and non-UTF-8 files, assume-unchanged, skip-worktree, split index, a linked worktree, a first commit, a detached HEAD, an operation in progress, hooks that change files or the index (lint-staged, pre-commit), signing that fails, amend of a pushed or merge commit, an index.lock left by a crash between the steps, a file that changes between the diff and the commit, rollback of one change while the buffer differs from disk, stash of a subset, push to another name, the lease's expected hash.
- Hostile names of files, branches and remotes; writing through symbolic links; anything before Workspace Trust.

Fix what it finds, each with a test that fails first. Where the Commit window has its own copy of a guard that the Git window now has (untracked files at a path, stash, protected branches), keep one.

### 4. Build the app and look at it

```bash
port/tools/build/build-exthost
port/tools/infra/build-slot bash -c 'cd native && cargo gc build --release -p app --locked'
VSCODE_GPUI_EXTENSIONS=$PWD/upstream/extensions port/tools/macos/package-app
```

`package-app` ends with exit 3 because `spctl` rejects an ad-hoc signature; that is expected, and `codesign --verify --deep --strict` must pass. Then look at each of these in the running app, in the islands design, and compare with the owner's screenshots:

- an active window, with the traffic lights in their new place and the title's colors; menus, dialogs and the Command Palette in the theme;
- Python code with the variable colors, which no one has seen beside the reference yet;
- the Commit window, docked and on its own, the Push dialog, the Git window with Console and a stopped rebase, at full width and beside;
- Pull Requests against a real repository, read-only, with the token of `gh`: the GraphQL query has only met hand-made answers;
- the run widget starting and stopping a real debug session; the window's keys in the IDEA keymap with k--kato's keymap extension installed;
- the first start with a copy of a data folder made for the test: settings, keybindings, snippets, profiles and extensions arrive, the source is unchanged.

### 5. Measure

Only on a quiet machine: no builds, and ask the owner to pause the `swift-*` session and the Docker builds. Compare `islands-design` with its base `2756d3302f6` in release builds, as `docs/performance.md` says, and report before and after:

- typing: `typing_latency_on_a_large_file`, `typing_latency_on_a_large_file_with_tree_sitter`, and `typing_latency_with_rainbow_colors`, which prints the times with the colors off and on (under 16 ms at p95);
- scrolling: the cases of `native/crates/app/src/workbench/scroll_frame_time.rs`, with `git_log_scroll_frame_time` over 100,000 commits;
- startup and memory of the packaged app, and the key resolver's build time: in debug 5.1 ms on the main thread against 4.1 ms with VS Code's table.

```bash
cd native && cargo gc test --release -p app -- --ignored typing_latency --nocapture --test-threads=1
cd native && cargo gc test --release -p app -- --ignored scroll_frame_time --nocapture --test-threads=1
```

### 6. Close

- Update `README.md` for the fork (the islands design, the settings, the keymap, IsleCode); if it changes, AGENTS.md wants `site/` checked too. Add ledger rows where the design departs from a verified unit, and run `ledger-check`.
- Ask the owner before anything goes to `main` or is pushed. Then remove the worktree and the merged `islands-*` branches. Keep the owner's `swift-*` work apart: combining it with this is a step of its own.

## Open points that need the owner

- Releases: the updater is off on macOS because the feed belongs to the original project. A public build needs its own feed and a Developer ID, and the install script and release notes still expect the old macOS file names.
- The name IsleCode was only checked by a web search, GitHub and DNS, not in trademark registers.
- Escape in Source Control's message box goes to the editor and keeps the text; VS Code clears it. The owner was told and has not answered.

## Known limits, not planned

- Pull Requests: no ssh host aliases, `*.ghe.com` hosts or web ports other than 443; a stalled ssh fetch has no time limit.
- Git window: one repository at a time; with a text, user, date or path filter the graph shows dots only; no Maximize while the panel has the full width.
- Commit window: a stash in place of the shelf, whole files only; amending an older commit makes a `fixup!` and does not squash it; the stripe's button does not light up while the separate window is open.
- IDEA keymap: 182 of 687 actions have no counterpart, bookmarks and Recent Locations among them; Toggle Case only makes upper case; all Extract and Introduce actions open one list.
- Semantic highlighting: no color for `const f = () => …` in JS and TS, for Rust `const` and `static`, or for names in Rust format strings.
- Windows was never compiled; Linux only in `exthost`. The new labels are English only.

## Rules and traps

- Read AGENTS.md first. `rscode.design` missing means classic: that is how the upstream tests keep their values. Gate every visual change with `Workbench::islands_design()`.
- Run every cargo command through `port/tools/infra/build-slot`; it allows two builds at once for all sessions. The machine runs out of memory with more. Each target folder takes 12 to 20 GB: check `df -h .` and never make a second one.
- Never kill a process you did not start. A worker that cancelled its own queued build killed its parent too, and that was Claude Code. Never remove another session's build lock.
- The stash stack is shared by all worktrees: do not use it.
- `~/.rscode` and `/Applications/RSCode.app` are the owner's live data and app: do not read, write or quit them. Start the app only with a temporary `HOME`. Never start it first with `--extensions-dir` on the real home: that creates `~/.islecode` and the one-time copy of the owner's settings never happens.
- Starting the app, also with `--screenshot`, takes the keyboard focus. Do it only while the owner is away (`ioreg -c IOHIDSystem` gives `HIDIdleTime`), or with a local change of `native/crates/app/src/main.rs` that does not activate, reverted before the commit. An inactive window needs one forced draw before the capture. `screencapture` has no permission here: use the `screenshot` feature of the crate.
- git in tests: temporary repositories with their own config; never a write in this repository, and pushes only to bare repositories in a temp folder.
- `curl` in the shell is blocked by a hook; `git clone`, `gh api` and `bun` work.
- `port/macos/AppIcon.icon` may have four layer groups at most, or `actool` fails.
- Change the IDEA keys in `port/tools/generate/idea-keymap/mapping.ts` and run `port/tools/generate/idea-keymap/generate.ts`; never edit the keybindings of its package.json.
- Commits: one English line, Conventional Commits, no trailers and no attribution. The repository is public: no personal data in it.
