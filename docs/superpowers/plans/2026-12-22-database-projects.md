# Database Projects Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A database or an Ozma CRM opens as a project of its own, in a project tab, with its objects where the files are, and the built-in agents work with it without any setup.

**Architecture:** A database project is a folder that IsleCode manages, marked by `.islecode/database.json`. So tabs, recent projects, restore, trust, boards and agents work as for any folder. The `databases` extension owns the connection, the tree and the tabs. The workbench makes the project, puts the tree in the Project slot and attaches the database to each chat.

**Tech Stack:** Rust and GPUI (`native/crates/app`), a Node extension (`port/extensions/databases`), `node:test`, `port/tools/checks/cargo-test`.

**Spec:** none, by the owner's choice. The agreed design is in "Decisions".

## Decisions

- The owner chose this over a full-window Databases panel (nothing opens side by side, weaker agents) and a virtual file system (agents and boards need files).
- `.islecode/database.json` holds `{ "version": 1, "connections": [profile] }`: the profiles the extension already keeps, never a password. In a database project it replaces the `connections` key of the workspace state.
- New projects are made in `<user data>/DatabaseProjects/<name>`. The folder's name is the project's label. IsleCode made the folder, so it is trusted.
- Only the name is asked natively. The connection uses the form of the Databases panel, which already validates every engine.
- A password is kept only when "Remember Password" is on, in the extension's secret storage (Keychain). Its key is a hash of the engine, address, user and database, so an edited project file cannot send it to another server.
- Object tabs read through the read-only connection agents use, so a tab never waits for the panel. A statement that writes asks first and runs on the panel's connection.
- An agent never writes by itself. A change is shown in full and runs after Apply.

## Global Constraints

- Work in `rscode-worktrees/database-projects` on branch `database-projects`, based on `agent-data`. Never touch other worktrees.
- The repository is public: no credentials, host names or personal data.
- UI labels are in title-style capitalization. Commits are one English line without attribution.
- No I/O in a render path. The marker is read once, when the workbench opens.
- Nothing given to a provider holds a host, user, password or path.

## Review Focus

- A project file that is broken or edited by hand: the project opens, says so, and never overwrites the file.
- A saved password that the server no longer accepts: it is forgotten and asked for again, with no loop.
- A project file that keeps the id but points to another host: the saved password is not used.
- A name with `/`, `..`, only spaces, or one already taken: a safe, free folder name, or a reason in the input.
- A connection lost while tabs are open: tabs keep their rows and say how to reconnect.

---

## Part 1: the project

### Task 1: Project file and password vault

**Files:** create `port/extensions/databases/project.js`, `vault.js`, `test/project.test.js`; modify `extension.js`, `panel.html`, `panel.js`, `package.json`.

**Produces:** `project.open(folder) -> undefined | { get(key, fallback), update(key, value), problem }`, a stand-in for `workspaceState`; `vault.create(secrets) -> { get(profile), keep(profile, password), forget(profile) }`; `profile.remember: boolean`.

- [ ] Tests: `connections survive in the project file and hold no password`; `a broken file is reported and never overwritten`; `a password belongs to one address`; `a refused saved password is forgotten and asked for once`; `a project connects on its own when it can`.
- [ ] Implement, run `node --test port/extensions/databases/test`, commit.

### Task 2: Create and open

**Files:** create `native/crates/app/src/workbench/database_project.rs` and its `tests.rs`; modify `project_picker.rs`, `workbench.rs`, `keyboard.rs`.

**Produces:** `database_project::{MARKER, is_project(&Path) -> bool, folder_name(&str) -> Option<String>, create(root: &Path, name: &str) -> io::Result<PathBuf>}`; `Workbench::database_project() -> bool`; context key `rscode.databaseProject`; command `rscode.projects.newDatabase`.

- [ ] Tests: `a_name_becomes_a_safe_folder`; `a_taken_name_gets_a_number`; `the_picker_offers_a_database_project`.
- [ ] Implement, run `port/tools/checks/cargo-test -p app database_project project_picker`, commit.

### Task 3: The tree in the Project slot

**Files:** create `port/extensions/databases/tree.js`, `test/tree.test.js`; modify `islands.rs`, `view_panes.rs`, `view_visibility.rs`, `view_containers.rs`, `tree_view.rs`, `search_actions.rs`.

**Produces:** view `rscode.databases.project` with `when: rscode.databaseProject`; `Workbench::project_navigator() -> Option<&'static str>`, the Xcode view or this one. Groups in order: UserViews, Tables (Entities, Collections), Views, Actions, Triggers, Modules, Queries. A table expands to its columns.

- [ ] Tests: `objects are grouped by kind and schema`; `a table lists its columns when opened`; `a project without a connection offers one`; native `the_database_tree_takes_the_project_slot`.
- [ ] Implement, commit.

## Part 2: tabs

### Task 4: Object and query tabs

**Files:** create `tabs.js`, `tab.html`, `tab.js`, `test/object-tabs.test.js`; modify `extension.js`, `package.json`.

**Produces:** `rscode.databases.openObject({ session, item })`, `rscode.databases.newQuery`, `rscode.databases.runQuery` (Cmd+Enter in `queries/*`). A tab has Data and Structure, filter, sort, copy, refresh and Ask Agent. A UserView opens in the native editor.

- [ ] Tests: `each object has one tab`; `two tabs load at the same time`; `a statement that writes asks first`; `a tab keeps its rows when the connection ends`.
- [ ] Implement, commit.

## Part 3: agents that read

### Task 5: Attached from the start

**Files:** `app/src/workbench/agent_chat/source.rs`, `app/src/workbench/agent_chat.rs`, `app/src/workbench/agent_chat/data.rs`, `app/src/workbench/agent_runtime/data.rs`, `app/src/workbench/agent_runtime.rs`, with tests.

**Produces:** a new chat in a database project has its connection attached; the prompt names the open object; actions `open` (path `db1:schema.name`) and `save` (path is a file name, text is the query, into `queries/`); "Always Allow Reading in This Project", stored per connection, never offered for production.

- [ ] Tests: `a_new_chat_has_the_projects_database`; `the_agent_learns_what_is_open`; `an_allowed_project_runs_reads_without_asking`; `production_always_asks`; `save_stays_inside_queries`.
- [ ] Implement, commit.

## Part 4: agents that propose changes

### Task 6: Changes with Apply

**Files:** `app/src/workbench/agent_runtime/data.rs`, `app/src/workbench/agent_chat/data.rs`, `port/extensions/databases/extension.js`, with tests.

**Produces:** actions `change` (one writing statement) and, for Ozma, `source` and `publish` (UserView, Action, Trigger, Module, shown as a diff). Contract requests `apply`, `source`, `publish`.

- [ ] Tests: `a_change_waits_for_apply`; `a_read_grant_never_applies_a_change`; `one statement at a time`; `publish refuses a source that changed on the server`.
- [ ] Implement, commit.

### Task 7: Check in the application

- [ ] Run with a separate user data folder and a synthetic SQLite database: create, connect, restart, browse, query, ask, apply.
- [ ] `cargo gc clippy -p app --all-targets --locked -- -D warnings`, extension tests, `bun port/tools/ci/docs-check.ts`.
- [ ] Update `docs/agent-workspace.md` and `port/notes.md`, commit.
