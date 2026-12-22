# Chat History inside the Agents panel

**Goal:** the clock button of the Agents panel shows the chats in the panel itself instead of a quick pick at the top of the window.

**Approach:** a page that takes the place of the conversation and the composer while it is open. The rows come from the open chats and from the provider logs that `app/src/workbench/agent_chat/import.rs::scan_agent_history` reads in the background. The quick pick is removed, so there is one history and not two.

## Tasks

1. `import.rs`: rows with a title, a state, a provider and a time instead of quick pick labels, and a scan that belongs to the page.
2. `browse.rs`: the search field, the groups (Open, Today, Yesterday, Last 7 Days, Last 30 Days, Older), the rows and the keys.
3. `InputId::AgentHistory` for the search field.
4. The header button opens and closes the page. Focusing the composer closes it.
5. Tests, `port/notes.md`.

## Checks

`port/tools/checks/cargo-test -p app workbench::agent_`, clippy, `bun port/tools/ci/docs-check.ts`, screenshots of the panel at the bottom and in the side bar.
