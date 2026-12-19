# Islands design and semantic highlighting

**Goal:** RSCode looks and behaves like PyCharm with the Islands Dark theme: a color of its own for each parameter and variable, separate panels on a tinted window, two tool windows on the left, a run widget and a Pull Requests tool window.

**Decision:** a deliberate departure from the 1:1 rule, by the owner of this fork. The built-in extension `port/extensions/islands` contributes the theme, the settings and their defaults. Code reads each setting and treats a missing value as off (`rscode.design` missing is `classic`), so tests and anyone who disables the extension keep the upstream look. Every changed size, color or element sits behind `Workbench::islands_design()`.

**Reference:** the owner's three PyCharm screenshots (settings page, whole window, left side).

## Global constraints

- AGENTS.md holds: no work in proportion to the document on the main thread, `unsafe` only where allowed, title-style UI labels, Markdown without hard wraps, no line numbers in documents.
- `port/extensions/islands/package.json` is the settings contract. Change it only where a task says so.
- Existing tests stay green without edits to their expected upstream values.
- Comments are short and say why. Commits are one English line, Conventional Commits, no trailers.

## Task 1: semantic highlighting

Files: new `native/crates/app/src/rainbow.rs` (model) and `native/crates/app/src/workbench/rainbow.rs` (wiring), `workbench/editor_view.rs`, `treesitter` as needed, package file lists for the grammars.

- `Spectrum::new(stops)` puts 4 blended colors between neighbouring stops: 5 stops give 21 colors, in the order of the settings page screenshot.
- Each name starts from a stable hash; within one function scope a name whose color is taken moves to the least used one. One name in one scope has one color, across edits of other lines too.
- Colored: parameters, local variables and variables assigned at module level, at the declaration and each use. Not colored: imports, functions, classes, attributes, keyword argument names, `self`, `cls`, `this`.
- Roles come from the language server's semantic tokens (`parameter`, `variable` without `readonly`+`defaultLibrary`) when the model has them, else from a tree-sitter parse on the background. Languages: Python, JavaScript, TypeScript, TSX, Rust. A document over the tree-sitter limits gets none.
- A result is applied only at the model's version; between results, edits move the ranges as `ModelSemanticTokens::accept_edit` does. Drawing a line costs a search plus that line's ranges.
- A change of either setting recolors open editors at once.

Done when: model tests for the spectrum, scopes, shadowing, the exclusions and stability under edits pass for each language; a workbench test shows the colors in a line's highlights, off in `classic` defaults and after the setting is off; the typing gate has before and after numbers.

## Task 2: theme and window chrome

Files: `port/extensions/islands/themes/islands-dark-color-theme.json`, `workbench.rs`, `workbench/layout.rs`, `workbench/part_grid.rs`, `workbench/side_bar.rs`, `workbench/panel.rs`, `workbench/editor_groups.rs`, `workbench/status_entries.rs`, new `workbench/islands.rs`.

- Theme: colors sampled from the screenshots. Editor, side bar and panel `#191A1C`-like, the shell lighter, selection blue, Python as drawn: orange keywords, green strings, blue function names, yellow decorators, orange-red keyword arguments, teal numbers. Workbench colors for lists, inputs, tabs, menus, terminal, diff and git complete enough that no view falls back to a clashing default.
- `islands_design()` in `workbench/islands.rs` is the only reader of `rscode.design`.
- The activity bar is a 40px stripe directly on the shell without a card: 18px icons in 30px rounded cells, the active one filled with accent blue while its tool window has focus, else gray. Containers at the top; Run, Terminal, Problems and Git at the bottom, opening their panel view.
- Side bar, editor and panel are separate cards: 10px radius, 6px gaps, no seam lines.
- Title bar: 40px, a gradient from a color derived from the workspace name at the left into the shell; project badge with initials and name, then the branch with its icon, each opening upstream's matching picker (recent, branches); command center replaced by a search icon on the right, beside settings. A slot for Task 4's widget before them.
- Pill tabs, no breadcrumbs row; the status bar shows the file's path with chevrons on the left and the caret, line ending, encoding and indentation on the right.

Done when: layout and workbench tests cover both designs, and screenshots of the app match the reference side by side.

## Task 3: two tool windows and Structure (after Task 2)

Files: `workbench/side_bar.rs`, `workbench/islands.rs`, `workbench/activity.rs`, new `workbench/tool_windows.rs`.

- The side bar part holds a top and a bottom card with a sash between them; sizes and the open tool window of each slot persist per workspace.
- Structure is a stripe item below a separator. It opens the Outline in the bottom slot with round symbol badges (`f`, `v`, `c`), and the Explorer drops its Outline section then. A click on an open item closes its slot; with one slot open it takes the full height.
- Keyboard focus, context keys and commands of the Outline work in the slot.

Done when: workbench tests cover open, close, resize, restart and `split` off.

## Task 4: run widget (after Task 2)

Files: new `workbench/run_widget.rs`, the slot in the title bar.

- Shows the selected launch configuration with a chevron, Run (start without debugging) and Debug buttons; with a running session, Restart and Stop.
- The chevron opens a menu with the configurations of every folder, the recent dynamic ones and Edit Configurations. Everything goes through the commands and state the Run and Debug view uses; no second copy of the selection.

Done when: workbench tests cover no configuration, selecting, running, debugging and stopping.

## Task 5: Pull Requests tool window

Files: new `native/crates/app/src/pull_requests.rs` (model and GitHub client), new `workbench/pull_requests_view.rs`, registration as a view container.

- Lists the pull requests of the repository's GitHub remote: search field, filters State, Author, Label, Assignee, Review and Sort as chips, rows with number, title, author, age, review and check state, "No Pull Requests Matching Filters" with Clear Filters.
- A click opens the pull request's changes in the multi diff editor, with fetch of its head; the row menu has Check Out, Open in Browser and Copy Link.
- Sign-in: the token of the GitHub CLI (`gh auth token`), else of git's credential helper, read on the background, sent only to the remote's GitHub API host, never logged or stored. Without one, public repositories work anonymously and the view says how to sign in.
- Requests run on the background, only while the view is visible, with a manual refresh and paging.

Done when: model tests cover remote parsing, the query, paging and errors against recorded answers; workbench tests cover the list, the filters, the empty and signed-out states.

## Task 6: integration

- Merge the branches, resolve, run the crate tests, clippy with `-D warnings`, `ledger-check.ts` and `docs-check.ts`.
- Build the release app and compare it with the screenshots in OzmaBot-like Python code; measure typing and scroll gates against the base.
- Record the decision in `port/notes.md`, update `docs/workbench.md`, `docs/editor.md` and `README.md`.
