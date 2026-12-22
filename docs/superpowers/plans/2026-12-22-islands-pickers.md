# Islands pickers, dialogs, log columns and Xcode navigation

**Goal:** the popups of the Islands design open under the button that was clicked and share one modern look, message boxes are drawn by the app, the Git log has resizable columns and Gravatar pictures, and Xcode's Cmd+Shift+J and Cmd+Shift+O work.

**Approach:** every popup stays a `QuickInput`, so its text editing, filtering, keyboard and focus are the existing ones. A new field `QuickInput::popover` names the look and the button it hangs from. `app/src/workbench/popover.rs` draws those inputs, as `app/src/workbench/xcode_navigation/picker.rs` draws the scheme list. The classic design never sets the field.

## Tasks

1. **Popover.** `quick_input.rs::Popover { look, anchor }`, `app/src/workbench/popover.rs` with the frame, the search field and the rows of each look. The centered quick input takes the same frame, radius and row height in Islands.
2. **Branches.** A click on the branch chip marks the quick inputs of the running `git.checkout`, so the branch list and the name box that may follow open under the chip.
3. **Projects.** `rscode.projects.show` (the chip) and `rscode.projects.add` ("+") list the open and the recent projects with Open Folder... first. Every row can open in a new tab; "+" does so on Enter.
4. **Save prompt.** In Islands a message box is the workbench's dialog unless `window.dialogStyle` is set by the user. When another project replaces this one, the prompt has Open in New Tab, which keeps this project and its unsaved files.
5. **Log filters.** The filter chips of the Git log open the same popover with sections and icons.
6. **Log columns.** A sash at the end of each heading; the widths are stored with the log's options, a double click restores the automatic width.
7. **Gravatar.** `app/src/workbench/avatars.rs`: SHA-256 of the email, one request per address, a disk cache, initials until the picture arrives or when there is none. `rscode.git.avatars` turns it off.
8. **Reveal in Navigator, Cmd+Shift+J.** Reveals the active file in the Xcode project tree or the Explorer and focuses it.
9. **Open Quickly, Cmd+Shift+O.** Files and workspace symbols in one list, ranked together, two lines per row.
10. Tests, documents (`docs/workbench.md`, `docs/scm.md`, `port/notes.md`), an integration run in the app.

## Checks

`port/tools/checks/cargo-test -p app popover`, `islands`, `lifecycle`, `git_log_view`, `quick_`, `avatars`, `open_quickly`; `bun test port/extensions/xcode`; clippy; `bun port/tools/ci/docs-check.ts`.
