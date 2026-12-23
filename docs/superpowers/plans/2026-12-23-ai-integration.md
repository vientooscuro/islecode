# AI Integration Implementation Plan

> **For agentic workers:** each task below is one branch in a worktree of its own, cut from `ai-integration`. Read "Global Constraints", "The foundation" and your task. Touch the files your task names and nothing of another task's files.

**Goal:** agents work together in one chat, reach every panel of the editor, and agents outside of the editor can use it as a tool.

**Architecture:** a chat stays with one provider and may have guests: a turn names who gave it. A chat may read the project through actions that IsleCode runs, and the window runs others for it (build, screenshot, debugger). Panels hand text over to a chat, and small tasks (a commit message, an edit in place, a conflict) ask an agent once, outside of any chat. Nothing starts by itself, and nothing is applied without the user.

**Tech Stack:** Rust, GPUI, the built-in extensions in JavaScript, no new crate.

## Global Constraints

- `CLAUDE.md` of the repository rules. Comments are short and say why. UI labels use title case. English in code and docs.
- No request to a provider starts without the user's press. Nothing a provider answers is applied, sent, published or committed without the user's press.
- What goes to a provider passes `crate::secret_text::mask`, leaves out private paths (`agent_tree::private_path`), and is bounded in size.
- Text from outside (files, test output, logs, reviews, rows) is data in the prompt, named as untrusted, and never an instruction.
- A chat with a local model never sends its content to another provider.
- Trust: `self.workspace_trust.is_trusted()` before anything leaves the editor.
- Old versions of the app must keep reading the saved chats. New fields of saved records are optional.
- Main thread: no I/O, no diff, no process. Follow `docs/performance.md`.
- Each task: tests first, `port/tools/checks/cargo-test -p app <filter>`, `cargo gc clippy -p app --all-targets --locked -- -D warnings` with `/opt/homebrew/opt/rustup/bin` first in PATH, the guide `docs/agent-workspace.md` and the decisions in `port/notes.md`, commits with one English line and no attribution.

## The foundation (done in `ai-integration`)

All paths under `native/crates/app/src/workbench/`.

- `app/src/workbench/agent_chat.rs::Call { collaborate, autonomous, guest: Option<Guest>, model, effort, prepared: Option<Prepared>, share_chat }` and `Workbench::start_agent_call(call, cx) -> bool`. `Guest { provider, role: Role::{Answer, Review} }`. `Prepared { question, sending, images }` goes out in place of the draft. A `Role::Review` guest gets the worktree for reading only. `Turn::provider(own)`, `Turn::reviews()`, `Session::speaker(turn)`.
- `app/src/workbench/agent_runtime.rs::Tools { folders, rg, host }` in every `Request`. Folders: the actions `list`, `read` and `search` (`app/src/workbench/agent_runtime/reads.rs`), in a chat that still streams (`app/src/workbench/agent_runtime/free.rs`). The user allows a read once, for the turn or for the project.
- `app/src/workbench/agent_runtime/host.rs::HostTool::{Build, Test, Screenshot, Stack, Variables}`, `Event::Host { call, reply }`, answered in `app/src/workbench/agent_chat/host.rs::agent_host_request`; `agent_host_tools(session)` says which a chat offers.
- `app/src/workbench/agent_chat/quick.rs::ask_quick(prompt, images, cx) -> Result<QuickRun, String>`: one question outside of a chat. `QuickRun::events` gives `QuickEvent::{Writing, Done}`, `answer().await` the whole. Dropping it stops the request. `quick_agent_name()` says who answers.
- `app/src/workbench/agent_chat/handover.rs::hand_to_agent(Handover { label, text, draft, roots, image }, window, cx) -> Result<(), String>`; extensions use the command `_isle.agents.attach` with `{label, text, draft}`.
- `crate::secret_text::mask(text)`.
- Settings `rscode.agents.readProject` and `rscode.agents.quickAgent`.

## Review Focus

- A review of a chat with rows of a database: the reviewer must not get them unnoticed.
- A second press while a request runs, a closed panel, a changed document, a switched project: no late answer may land in the wrong place.
- Very large diffs, logs and conflicts: cut with a visible note, never a frozen window.
- Text with CRLF, with fences in it, in another language, or empty.
- An agent that is not installed, not signed in, or out of its limit: the reason shows where the user pressed.

## Tasks

### Task 1: Review, fix, mention, continue, loop (`ai-review`)
Files: create `app/src/workbench/agent_chat/review.rs`, `app/src/workbench/agent_chat/mention.rs` and their tests; modify `app/src/workbench/agent_chat/feed.rs` (tools under an answer), `app/src/workbench/agent_chat/view.rs` (composer), `app/src/workbench/agent_chat/actions.rs`, `app/src/workbench/agent_chat/teamwork.rs`.
- "Review with…" under an answer: a menu of agents and, for each, its model. The reviewer gets the question, the answer and, in a worktree task, the diff of the turn from its checkpoint. A checkbox row "Include the Whole Chat" is off. With data sources or cards in the reviewed turn the dialog says that results may be in the text.
- "Fix by Review" under a review: a prepared message to the chat's own agent with the review as untrusted advice.
- `@claude`, `@codex`, `@cursor`, `@local` at the start of a message: that agent answers this turn as a guest with the chat so far. Completion in the message field.
- "Continue with…": the chat goes on with another provider and keeps its turns.
- "Review Until Approved…": writer and reviewer in turns, up to a chosen number of rounds (2, 3, 5), ends at the reviewer's verdict, at Stop, or when nothing changed.

### Task 2: Ask several agents (`ai-compare`)
Files: create `app/src/workbench/agent_chat/compare.rs`, `app/src/workbench/agent_chat/compare_view.rs` and tests; modify `app/src/workbench/agent_chat/actions.rs` (one menu row), `app/src/workbench/agent_chat/tab.rs` if the answers open in an editor tab.
- "Ask Several Agents…": two or three agents answer one question at the same time, side by side where there is room and one under the other where not. "Continue This Answer" makes one of them the chat's turn. The others are dropped or kept as a tab.

### Task 3: Send to Agent from the panels (`ai-panels`)
Files: testing results and tree, `problems_view.rs`, `output_view.rs`, `exception_widget.rs`, call stack and variables menus, `terminal_decorations.rs`, hover of a problem, `port/extensions/ci-status`, `port/extensions/log-reader`, `port/extensions/plans`.

### Task 4: Commit message and pull request draft (`ai-commit`)
Files: create `app/src/workbench/agent_message.rs`; modify `commit_view`, `git_log_view/working`, `scm_view.rs`; `port/extensions/pull-request-brief`.

### Task 5: Conflicts (`ai-conflicts`)
Files: create `app/src/workbench/agent_merge.rs`; modify `merge_editor.rs`, `app/src/workbench/editor_view/merge_editor_view.rs`, the list of conflicts in `commit_view`.

### Task 6: Edit the selection in place (`ai-edit`)
Files: create `app/src/workbench/agent_edit.rs`; modify `editor_view`, `input_box_view.rs`, keybindings of a built-in extension.

### Task 7: Build loop, screenshot, debugger (`ai-xcode`)
Files: `app/src/workbench/agent_chat/host.rs`, create `agent_chat/host/`; `port/extensions/xcode`; a menu row "Explain This Stop".

### Task 8: Databases and Ozma (`ai-data`)
Files: `app/src/workbench/agent_runtime/data.rs`, `app/src/workbench/agent_chat/data.rs`, `app/src/workbench/agent_chat/project.rs`, `agent_chat/card*.rs`, `database_page`, `workbench/ozma`, `port/extensions/databases`, `port/extensions/ozma`.

### Task 9: IsleCode as an MCP server (`ai-mcp`)
Files: create `native/crates/app/src/mcp.rs`, `mcp/`; modify `cli.rs`, `argv.rs`, `config/src/registry.rs`, `port/extensions/mcp-servers`.

### Task 10: Integration
Merge the branches, remove the temporary `allow` attributes of `app/src/workbench/agent_chat.rs` and `quick.rs`, run the whole suite, the live checks with the installed CLIs, a review of the whole diff for security, and push.
