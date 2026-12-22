# Agents and connected data

Product goal: a developer asks a question in Agents, the agent finds the tables, joins them and shows the answer as a native table or chart. Today people ask an agent to "collect it and give me the result" and get a wall of Markdown, with credentials pasted into a prompt. IsleCode already holds the connection, so the agent never needs the password, and the user decides whether the rows ever leave the machine.

## Backlog (one iteration each, order may change with what we learn)

1. Ask your data: read-only queries from a chat on the connected database or Ozma, results as cards.
2. Several sources in one question: a second connection, and joins across databases on the local machine.
3. Boards: pin a card, refresh it, keep it with the project.
4. Agent activity: what every agent did, how long it took, what it cost.
5. Turn checkpoints: see and undo what one turn changed.
6. Design: every panel that still looks like 2020, starting with the Databases webview.

## Iteration 1: Ask your data

### Acceptance

- The composer has "Add Data Source" in Add Context while a database is connected. It adds a chip with the engine icon and the connection's name. A chip belongs to its session and stays for the following turns until removed. It is never written to storage.
- The agent can list objects, describe columns and keys, and run a read-only query. It gets the engine and the dialect in its instructions. It never gets the host, the user or the password.
- Listing and describing need no approval: attaching the source is the consent. Each query asks, showing the query, with three answers: "Run and Show Me" (the agent gets column names, types and the row count only), "Run and Share Rows" (up to 100 rows, 32 KiB) and "Deny". "Share Rows This Turn" remembers the second answer for the turn.
- A write is refused in two independent ways: a statement check before the approval, and a read-only transaction or a read-only connection in the driver.
- The result is a card in the turn: title, source, row count, elapsed time, a table of the first rows that scrolls both ways, and a chart when the agent asked for one. Buttons: Table/Chart, Copy as CSV, Copy as Markdown, Show Query, Open in Editor (CSV in an untitled editor), Run Again.
- Rows are never stored with the chat. A restored chat shows the question and the answer text without the card.
- Both providers work. Disconnecting the database, losing workspace trust or Stop ends a pending query, and the agent gets a plain reason.

### Contract between the extension and the workbench

The hidden command `_isle.databases.agent` takes one object and resolves to one object. An error is `{ error: string }`, already free of credentials.

| Request | Answer |
|---|---|
| `{ type: 'sources' }` | `{ sources: [{ id, name, engine }] }`, connected ones only. `id` is new for each login |
| `{ type: 'schema', source, filter? }` | `{ items: [{ schema?, name, kind }], truncated }`, 400 at most, `filter` is a case-insensitive substring |
| `{ type: 'describe', source, items: [{ schema?, name }] }` | `{ items: [{ schema?, name, columns: [{ name, type, nullable?, key?, references? }] }] }`, 20 objects at most |
| `{ type: 'query', source, text, item?, args?, limit }` | `{ columns: [{ name, type? }], rows: (string or null)[][], truncated, elapsed }`, `limit` 1000 at most |
| `{ type: 'cancel', source, id }` | `{}`; `query` accepts an optional `id` for it |

Added after the first review:

| Request | Answer |
|---|---|
| `{ type: 'check', source, text, item? }` | `{}` or an error, without reaching the database |
| `{ type: 'sources' }` | also `saved: [{ id, name, engine, production? }]`, the project's saved connections that are not connected now, recent first |
| `{ type: 'connect', saved }` | `{ source: { id, name, engine, production? } }`, or `{ cancelled: true }`. The extension asks for the password in a native input |

Every error also has `hint`, the only text a provider may see when the rows are private: the message for errors that can only echo the query, else a fixed sentence with the engine's code.

Queries: SQL for the SQL engines, FunQL for Ozma, an EJSON filter with `item` for MongoDB. An agent query uses its own connection, so it cannot join a transaction the user opened in the panel, and it runs beside the panel's requests.

### Actions for the agent

The structured schema of `agent_runtime.rs` gains `tables` (text: filter), `describe` (path: `schema.name`, several separated by commas) and `query` (path: source name when there are several, text: the query, replacement: a JSON object `{ title, view: "table"|"bar"|"line"|"stat", x?, y?: [] }`). A chat with a source and no worktree gets only these and `answer`.

### Tasks

1. `port/extensions/databases`, `port/extensions/ozma/driver.js`: the contract, with tests against SQLite and fakes for the rest.
2. `native/crates/app/src/workbench/agent_runtime*`, `agent_chat*`: sources, actions, approval, cards, with tests.
3. A live check in a separate user data folder with a synthetic SQLite database, with screenshots, then `port/notes.md`.

## Iteration 2: a calm first screen (design)

Found with background screenshots of a small Python project on 2026-12-22.

- App Log, App State and Frame Budget are tools for Apple apps, yet their tabs show in every project and push Problems' filter off the panel. Show them only with an Xcode project or a Swift package in the workspace, or after their command was run.
- Agents opens with two lines of small print. It needs a first screen that says what it can do here: four suggestions from the project's state (uncommitted changes to review, problems to explain, a connected database to ask, a worktree task), the provider and its sign-in state, and recent chats. A click fills the draft, it never sends.
- Testing, Problems and an empty Search are a line of text or nothing. One shared empty state: an icon, one sentence, one action.
- Search: Replace is shorter than Search, so the two fields do not line up.

## Iteration 3: Databases as a data tool (design and function)

- Results: sort by a header, filter in place, column types under the names, resizable columns, numbers right-aligned, a cell inspector for JSON and long text, copy as CSV, Markdown and JSON.
- Object details: columns, keys and references of a table without writing a query, from the same `describe` the agent uses.
- "Ask Agent" on a result, a table or a failed query opens Agents with the source attached and a draft.
- Connections: a menu per connection instead of a Forget word, a visible production mark that a user sets, colored in the header, the chat chip and the approval.

## Iteration 4: several sources in one question

- More than one connection at a time, switched in the Databases header. Each has its own worker, so one slow server never blocks another.
- A chat can hold up to four sources, each a chip. The agent names the source in every action.
- A `combine` request answers a question that spans databases, with neither server knowing about the other: orders from PostgreSQL joined to people from Ozma. The rows meet in an in-memory SQLite on this machine. In private mode they never reach the provider.

| Request | Answer |
|---|---|
| `{ type: 'combine', inputs: [{ name, source, text, item?, args? }], text, limit, id? }` | as `query`, plus `inputs: [{ name, rows, truncated }]` with the row counts |

Two to six inputs, each a read-only query with the same checks as `query`, up to 50,000 rows and 32 MiB in all. `name` is an identifier and becomes a table; `text` is one SQLite SELECT over these tables. A truncated input is reported, because a total over it would be wrong. `check` takes the same shape without running anything.

Decided while building the workbench side:

- The provider learns aliases (db1, db2) with the engines. The alias goes before a colon in `path`. A chat with one source may leave it out.
- `combine` puts its inputs as JSON into `text`, so the response schema keeps its shape for Codex and Claude Code.
- "Share Rows This Turn" on a join covers each of its sources. One production source removes that answer.
- A source that is attached twice under one name and engine is the same source with a new login.

## Iteration 5: boards

- "Pin to Board" on a card. A board is a file in the project, `.islecode/boards/<name>.json`, with queries, titles, views and source names, never rows or credentials, so it can be reviewed and shared in Git.
- A board opens as an editor tab with a grid of the same cards, refreshes on open and by a button, and asks to connect a missing source.

Decided while building it:

- The approval is a fingerprint per query, not per file, so only new and changed queries are asked about. The question is a page of the board that shows the queries, not a dialog.
- Opening an approved board reads the connected sources except production. A board restored with the window reads nothing.
- A new board is written at once and each edit saves, so a board is never dirty. An edit over a file that changed meanwhile is refused.
- A connection whose name holds an address cannot be pinned until it is renamed.
- Up to 24 cards on a board. They share the budget for rows of one chat.

## Iteration 6: agent activity and turn checkpoints

- One view of every agent on the machine that worked in this project (IsleCode chats, Claude Code and Codex logs): state, time, tokens, files changed.
- A checkpoint before each turn that writes, "Show Changes of This Turn" and "Restore".
