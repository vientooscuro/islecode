# Source control

Source control is the model of the repositories that extensions register, the three views that draw it (Changes, Graph, Repositories), and the quick diff in the editor gutter. This file goes one level under [ARCHITECTURE.md](../ARCHITECTURE.md). Upstream is `src/vs/workbench/contrib/scm` with `src/vs/workbench/api/browser/mainThreadSCM.ts` and `mainThreadQuickDiff.ts`. The diff editor, the multi diff editor and the merge editor have their notes in `port/notes.md`, "Milestone 14: source control and diff".

## What is where

- `app/src/scm.rs`: the model. `app/src/scm.rs::Scm` is the list of `Provider`s in registration order, each with its `Input`, its `Group`s and their `Resource`s. No GPUI.
- `app/src/scm_history.rs`: the graph of scmHistory.ts. `to_history_item_view_models` is upstream's `toISCMHistoryItemViewModelArray`: history items in, swimlanes and colors out. No GPUI, upstream's tests beside it in `app/src/scm_history/tests.rs`.
- `app/src/workbench/scm_view.rs`: `ScmView` (the model plus the view's state, the `scm` field of the workbench), `handle_scm_request`, the Changes view, the status bar entries and the activity badge.
- `app/src/workbench/scm_tree.rs`: list and tree mode of the Changes view. `app/src/workbench/scm_actions.rs`: the input history and the title menus. `app/src/workbench/scm_repositories_view.rs`: the Repositories view and the artifacts. `app/src/workbench/scm_graph_view.rs`: the Graph view and its requests.
- `app/src/workbench/editor_view/quick_diff.rs`: the quick diff model per file and its gutter, ruler and minimap marks. `app/src/workbench/editor_view/quick_diff_widget.rs`: the peek under a change.

## Who owns what

The extension (git) runs in the extension host and owns the truth: which repositories exist, which files changed, the history. The app holds a mirror and never computes a repository's state itself. Only the islands design's tool windows run git themselves (below). Upstream's `MainThreadGitExtension`, `platform/git` and `contrib/git` are removed, because they serve chat and agent sessions.

The mirror keeps the host's DTOs as `serde_json::Value` wherever the app only hands them back: a resource's `uri` and `command`, a provider's `root_uri`, `action_button` and `status_bar_commands`, a history item ref. Only what a view reads is a typed field.

The app owns the view state, which the host learns of in three calls: the selected repository (`$setSelectedSourceControl`), the input box text (`$onInputBoxValueChange`) and a clicked resource (`$executeResourceCommand`).

## From a provider to the view

1. The extension calls a `MainThreadSCM` method. The session forwards it to the main thread ([extension-host.md](extension-host.md)), and `app/src/main_thread_commands.rs::handle_host_request` hands it to `app/src/workbench/scm_view.rs::handle_scm_request`.
2. `app/src/scm.rs::apply` changes the model and returns a `ScmChange`: `None` (unknown provider or method), `Registered` or `Changed`.
3. `handle_scm_request` does what upstream's listeners do for that method: it bumps the quick diff generation, opens or drops the input box model, moves the shown and focused repository, refreshes the status bar entries, and calls `cx.notify()`.

Two methods never reach `apply`, because they carry no state, only "ask again": `$onDidChangeHistoryProviderHistoryItemRefs` refreshes the Graph (a silent change of a scrolled Graph only marks it outdated) and `$onDidChangeArtifacts` reloads the artifacts.

The Graph, the artifacts and the quick diff originals are pulled, not pushed: the app asks `ExtHostSCM` (`$provideHistoryItems`, `$provideHistoryItemChanges`, `$provideArtifacts`, `$provideOriginalResource`) and draws the answer. The Graph reloads when `app/src/workbench/scm_graph_view.rs::update_scm_graph` sees another active repository or other current refs, and only while its pane is expanded.

**Invariant:** `$spliceResourceStates` carries several splices per group, whose indices all refer to the list before the call. `app/src/scm.rs::splice_resource_states` applies them last first. Applied in order, the second splice lands on the wrong rows.

**Invariant:** a late answer checks `generation` of `app/src/workbench/scm_graph_view.rs::ScmGraph` before it writes. `reset` bumps it, so a page asked for the repository of before is dropped.

## Three repositories

scmViewService.ts has three notions, and the port keeps them apart in `app/src/workbench/scm_view.rs::ScmView`:

- `visible`: the repositories the Changes view shows, picked in the Repositories view.
- `focused`: the repository whose input the input box edits. The host hears of it as the selected source control.
- `active`: the repository of the active editor or the focused one, whichever changed last (`active_scm_provider`). The Graph and the status bar entries follow it.

Which repositories show after a restart is `scm:view:visibleRepositories` in workspace storage. `store_scm_view_state` writes it only after `finished_loading` turned true, 5 s after the last repository came or went, as upstream's `eventuallyFinishLoading`. Stored earlier, a window that closes while git still registers repositories forgets the ones not yet there.

## The editor and the diff

**The input box is a text model.** `$registerSourceControl` carries `inputBoxDocumentUri`, and `scm_registered` opens a text model there with language `scminput`, so the host sees the commit message as a document. The model has no tab and no host reference: `app/src/workbench/host_requests.rs::release_host_models` keeps the ones `scm_input_models` lists. Without that it dropped them on its first run and the next commit panicked. A change of the input goes through `edit_scm_input`, which updates the provider, the host and the model together.

**A clicked resource.** A resource whose command is `_workbench.open` or `_workbench.diff` runs it in the app. Any other command goes back to the host with `$executeResourceCommand`. A history item's change opens `_workbench.diff` with both sides. The multi diff editor of a resource group (`_workbench.openScmMultiDiffEditor`) takes the group's new files on every `$spliceResourceStates` through `app/src/workbench/editor_view/multi_diff_editor_view.rs::scm_group_resources_changed`.

**The quick diff.** For each visible file, `app/src/workbench/editor_view/quick_diff.rs::update_quick_diff` asks every provider whose root holds the file for an original URI, loads the original through the host's `resolveTextContent` as a text model, and diffs the two models with the `diff` crate (`diff/src/computer.rs`). The source controls' primary and secondary quick diffs and the providers of `MainThreadQuickDiff` go through the same path.

- `update_quick_diff` runs in the workbench's `render`. It asks the host only when `QuickDiffs::generation` moved or an original's model is gone, and diffs only when a model version moved. A new early exit must keep both checks cheap ([performance.md](performance.md)).
- Every `MainThreadSCM` request bumps the generation, except `$setInput*`, `$showValidation*` and the two that never reach `apply`: typing a commit message must not ask for every original again.
- The diff runs on the main thread, capped at 1000 ms (`MAX_COMPUTATION_TIME_MS`), without moves and without subword extension.

## The islands design's git tool windows

`app/src/git_command.rs::GitRunner` runs git for them, on the background only, without a shell, a prompt, an editor or the caller's `GIT_*` variables, and keeps the log that the Git window's Console shows. It does not check Workspace Trust: the caller does. A command that writes gets no timeout, because a killed git leaves its lock files. It returns an error when a hook leaves a program that holds git's pipes, although git succeeded, so an action that writes is judged by the repository's state.

**Git.** `app/src/git_log.rs` (references, paged log, graph, details) and `app/src/git_log/actions.rs` (what changes the repository), drawn by `app/src/workbench/git_log_view.rs`, `app/src/workbench/git_branches_view.rs` and `app/src/workbench/git_actions.rs`. History calls go through `app/src/git_log.rs::Repository`. An action that writes files first calls `require_untouched`, because git overwrites ignored files silently. Branches with slashes in their names are in folders, closed at first: a tree in the Git window, and one level at a time in the title bar's branch list (`app/src/quick_input/ref_folders.rs`), where Right opens a folder and Left goes back. A right click on a branch there opens the menu of the Git window's tree (`app/src/workbench/git_branches_view.rs::branch_menu_items`) without showing that window: `app/src/workbench/git_log_view.rs::with_active_git_references` reads the references first. Favorites stay at the top level in both.

**Expand Git.** In Islands, open Git at the bottom with Full Width enabled and choose Maximize Panel Size. Restore Panel Size brings back the editor and the previous side bars. Opening a diff or another tool window also restores them. Saving a layout while Git fills the window saves the original arrangement.

**Log layout.** `app/src/workbench/git_log_view/graph.rs::Columns` sizes the reference, graph and message columns together for the header, WIP and every visible row. The widest lane count in the loaded history determines the space reserved for the graph. Author, date and hash yield space first. Drag the edge of a heading to set a column's width, double-click it to go back to the automatic one; the message keeps its least width either way. The checked-out branch takes precedence when several names point to one commit. Hover over the count for the others. Filtering the branch tree leaves the history query alone.

**Pictures.** `app/src/workbench/avatars.rs` shows the authors' pictures in the graph, the author column, the details and the User filter, with initials until one arrives. It sends Gravatar the SHA-256 of the address. Without a picture there it takes the one of the GitHub account, which `app/src/pull_requests.rs::account` finds through a commit the GitHub remote already has. Each is asked once a week per author and the answer kept in `CachedData/avatars`. The graph shows the author of every commit but a merge. `rscode.git.avatars` turns it off; it is an application setting, so a repository cannot turn it on again.

**Working changes.** The WIP row at the top of Log opens `app/src/workbench/git_log_view/working.rs::Pane`. It uses `app/src/git_commit/working.rs::WorkingChanges` for the two sides of the index. A path with both staged and unstaged edits has two rows and counts once in the total. Path and Tree share the same file indices. Unstaged, Staged and Conflicts have fixed headers and separate virtual lists. `app/src/workbench/git_log_view/working.rs::Rows` maps their ranges into a single keyboard order. Folding one group gives its space back to the others. Stage and Unstage apply one path or a group to an index copy under lock. `app/src/git_commit/selection.rs::check_staging` compares the raw deltas from HEAD and refuses to publish changes outside the selection, including directory replacements and changes from a hook. Review both versions before replacing separate staged edits.

Log's Commit records exactly the staged tree. Unlike the Commit window, it needs no write to the real index after the commit. A hook that changes the proposed tree cancels the transaction. The summary, body and target of Amend belong to the repository, survive a visit to history and stay available on failure. A changed HEAD or branch disables a pending amend. For a merge or conflict, open the Commit window.

**Pull requests.** `app/src/pull_requests.rs` is the model: the remote, the token, the search query and paging. It takes the repository from the git extension's source control and reaches programs and the network through `app/src/pull_requests.rs::Connection`, which tests replace. A list older than a minute loads again, in place, when the view comes back.

**Invariant:** the token is in `app/src/pull_requests.rs::Token`, whose `Debug` hides it, and goes only to the API of the remote's own host with `follow_redirects: false`. Text from GitHub reaches a git command line only after `is_ref_name` or `is_object_id`.

**Invariant:** Check Out and Open Changes run no hooks: `app/src/pull_requests.rs::NoHooks` points git at an empty folder of the user's own.

### History for Selection

In a trusted Islands workspace, select text in one local file and choose Git > Show History for Selection... in the editor context menu. The palette command is `rscode.git.showHistoryForSelection`. The window compares the selected revision on the right to the preceding file revision on the left. Shift-selecting rows spans those revisions. F7 and Shift+F7 navigate differences, F4 returns to the source and Escape closes the window.

`app/src/workbench/selection_history.rs::History` filters the snapshots from `app/src/git_commit/selection_history.rs::load`. "Changes Only" hides identical blocks even if their line numbers changed. Turn it off to see the editor snapshot and every file revision on the first-parent chain, including revisions before the block appeared. The window keeps its own read-only comparison and cancels pending history queries on close or loss of trust.

### The Commit window

`app/src/workbench/commit_view.rs` with the model `app/src/git_commit.rs`. `rscode.git.push` opens its Push dialog. Cmd+W (Ctrl+W on Windows and Linux) closes the focused Commit or Push window and preserves the draft and editor tabs. The docked Commit view leaves the editor shortcut unchanged.

**Invariant:** a commit never goes through the real index. `app/src/git_commit.rs::prepare` fills a second index from HEAD and the checked files, `finish` runs `git commit` on it and then moves only the committed paths of the real index, whose lock it holds meanwhile. Use `update-index -z --stdin`, not `git add`: a pathspec also takes a folder's files.

The Commit window pins the root, branch, operation, HEAD and staging entries. It checks the size, modification time and, on Unix, identity and change time of each working file again before writing. An amend stays attached to the chosen repository and commit. Refreshing the base clears partial checks, and a retry keeps excluded hunks out. A separate staged version requires confirmation before committing a whole file from disk. A partial selection cannot replace a unique staged version.

`app/src/git_commit/selection.rs::guard_selection` checks the tree of an alternate index. The temporary `reference-transaction` hook in `app/src/git_commit/check-commit.sh` checks the final tree in the prepared phase while Git still holds the branch lock. A formatter may rewrite a whole checked file or add a new generated file. It cannot add a pre-existing change, drop a checked path or replace a partial selection. Configured hooks run alongside the check. On older Git the temporary hooks directory forwards calls to the existing hooks. The helper reads the two raw diffs and selection on stdin before startup, without opening a window or loading a profile.

**Secrets.** Every commit and push of these windows and the Log goes through `app/src/workbench/commit_check.rs`, which asks Secret Guard about the prepared tree or the commits that leave. A new way to commit or push must call `commit_checked_tree` or `check_push`. No answer is never a clean answer: pass its note to `notify_sent`.

The branch must match the transaction Git reports as committed. A background process started by a hook can keep the output pipe open after Git has finished. Push in both windows uses `app/src/git_log/actions.rs::send_push`, which sends the object ID from the preview, rechecks the remote destination and the lease, and requests an atomic update when including tags.

Rollback checks for paths occupied by untracked or ignored files and for versions found only in the index. Save or revert unsaved edits first. Stash operates on whole files and refuses a selection when Git would also capture unrelated staged content. Use `git stash pop --index` to restore staging.

**Trap:** `git checkout HEAD -- path` replaces whatever is at the path, ignored files and folders too. Call `app/src/git_commit.rs::check_restorable` first.

**Trap:** a file name can hold any byte but NUL. Read `-z` output field by field, and show names through `app/src/git_commit.rs::one_line`.

## Traps

- git names the ref in the query of a `git:` URI. A text model keys on scheme and path, so a non-file URI's query is kept after a `?` inside the model's path, which keeps two refs of one file apart. Code that needs the file's path or name calls `app/src/editor.rs::split_query` first. `files/src/lib.rs::Resource` carries the query too, because git's file system provider fails without it.
- `ScmChange::None` returns before the view refresh. A new method added to `apply` must return `Changed`, or the view keeps the old state until something else notifies.
- A provider with `hidden` set is in `Scm::providers` and in the quick diff, and left out of the views' lists. Views read `scm_repositories`, not the model's list.
- `Provider::count` is the provider's own count when it sent one, else the sum of the resources. A view that counts the resources itself disagrees with git, which leaves untracked files out of its count by setting.
- The input box value has three writers: the user (`edit_scm_input`), the host (`$setInputBoxValue`) and the stored input history at registration (`app/src/workbench/scm_actions.rs::restore_scm_input`). All end in `sync_scm_input_model`. Code that writes `provider.input.value` directly leaves the text model and the host stale.

## Check a change

- `port/tools/checks/cargo-test groups_and_splices`: the model.
- `port/tools/checks/cargo-test scm_history`: upstream's graph tests.
- `port/tools/checks/cargo-test scm`: the views, the input, the Graph requests (matches `scm_view`, `scm_actions`, `scm_graph_view`).
- `port/tools/checks/cargo-test quick_diff`: providers, changes, the peek. `port/tools/checks/cargo-test -p diff fixture` when the diff itself changed.
- `port/tools/ui/ui-pair` with `port/fixtures/ui-pair/m14/quick-diff-peek.json` for the look of the peek ([testing.md](testing.md)).
- `port/tools/extensions/extension-tests git` runs git's own tests against the port; the counts to match are in `port/results/workbench/scm.md`.
