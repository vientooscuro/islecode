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

Queries: SQL for the SQL engines, FunQL for Ozma, an EJSON filter with `item` for MongoDB. An agent query uses its own connection, so it cannot join a transaction the user opened in the panel, and it runs beside the panel's requests.

### Actions for the agent

The structured schema of `agent_runtime.rs` gains `tables` (text: filter), `describe` (path: `schema.name`, several separated by commas) and `query` (path: source name when there are several, text: the query, replacement: a JSON object `{ title, view: "table"|"bar"|"line"|"stat", x?, y?: [] }`). A chat with a source and no worktree gets only these and `answer`.

### Tasks

1. `port/extensions/databases`, `port/extensions/ozma/driver.js`: the contract, with tests against SQLite and fakes for the rest.
2. `native/crates/app/src/workbench/agent_runtime*`, `agent_chat*`: sources, actions, approval, cards, with tests.
3. A live check in a separate user data folder with a synthetic SQLite database, with screenshots, then `port/notes.md`.
