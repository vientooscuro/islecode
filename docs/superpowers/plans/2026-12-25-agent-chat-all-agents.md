# One Chat for All Agents Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** One Agents chat in which the user switches between Claude Code, Codex, Cursor and local models with one press, calls any of them for help, sends pictures of any size, and always sees why something failed and what to do.

**Architecture:** The chat keeps its key, worktree, sources and messages, and only `Session::provider` changes: turns of the earlier agent become guest turns in place, as "Continue With..." does it in a copy today. A helper is one more action of the window (`HostTool::Ask`), so its question, its limit and its step come from the existing loop. Pictures travel as the original bytes without their metadata, and a small preview is what the window draws.

**Tech Stack:** Rust, GPUI, the `image` crate, the provider CLIs, the chat completions API of local servers.

**Spec:** the owner's request of 2026-12-25: the agent chat as convenient, simple, clear, beautiful and functional as possible; no limit on the size of pictures, a provider that refuses one says so and the chat handles it; Cursor CLI and local models easy to use, easy switching between all agents in one chat, agents easy to call for help.

## Global Constraints

- UI labels in title-style capitalization, as upstream's. Documents and code in English, one paragraph per source line in Markdown.
- `unsafe` only in `app` and `exthost`; nothing here needs it.
- No I/O on the main thread in a render path. Pictures are read, cleaned and scaled off the main thread.
- What a local model was asked or said goes to no other agent unless the user shares it. A database's rows go to another agent only after a question that names the database.
- Nothing is sent to a provider before the user chose that provider. Finding out what is installed sends nothing off this computer.
- No new dependency.

## Decisions

- **The agent stands in the message field, not in tabs.** The tabs of the header led to another chat, so a press lost the conversation. A button in the field says who answers and with which model. Its menu has the agents on top, the models below and the effort at the foot. A press on an agent switches this chat and leaves the menu open.
- **The header is one row**: the chat's name with the history, New Chat, New Worktree Task, Manage Chat.
- **A shared chat** (its history belongs to the provider's CLI) cannot change its agent. There the switch opens a new chat with the same messages.
- **Leaving a local model** needs no question: its messages stay on this computer, and a line over the field says so, with Share.
- **Cursor and local servers show by themselves** when they are there. `rscode.agents.cursor.enabled` becomes true by default and counts only with an installed CLI. Ollama and LM Studio are found on their usual ports of this computer; `rscode.agents.detectLocalServers` turns that off. An agent that is not there stands in the menu with what to do: install, sign in or add a server.
- **Several names at the start** (`@claude @codex ...`) ask one after another; each sees what the ones before it said.
- **A name elsewhere in a message** is a permission: the chat's agent may ask that one for help without a question. Without a name IsleCode shows the text and asks.
- **Pictures**: no limit of bytes or pixels. Metadata (place, camera, texts) goes, the pixels stay as they are, and the orientation of a JPEG stays. PNG, JPEG, GIF and WebP go as they are, other formats that can be decoded become PNG. Up to 20 pictures per message.
- **A failure stands in the turn** with the provider's own words and buttons: Try Again, Ask Another Agent, and by its cause Send Smaller Pictures, Sign In, Choose Model.
- **Enter while the agent works** keeps the message and sends it when the answer is there. Editing it or a press takes that back.

## Review Focus

- A picture that is no picture, is cut off or has a header that lies about its size: attached with an error text or sent without a preview, never a crash or gigabytes of memory.
- Switching back and forth: turns of the first agent are its own again, and nothing a local model said leaks to a third agent.
- A switch while a request, rounds or a connection is under way: refused with the reason.
- A helper that fails, is denied or asks to read: the turn goes on and says so.
- A local server that is gone after a restart: the chat says which server and offers another model.

---

### Task 1: Pictures of any size

**Files:** Modify `app/src/workbench/agent_chat/media.rs`, `app/src/workbench/agent_chat/attachments.rs`, `app/src/workbench/agent_chat/message.rs`, `app/src/workbench/agent_chat/message_view.rs`, `app/src/workbench/agent_chat/view.rs`, `app/src/workbench/agent_runtime/media.rs`, `app/src/workbench/agent_runtime/local.rs`, `app/src/workbench/agent_runtime.rs`. Create `app/src/workbench/agent_chat/media/clean.rs`.

**Interfaces:** Produces `media::Picture { full: ImageAttachment, preview: Option<ImageAttachment> }`, `media::read(bytes: Vec<u8>) -> Result<Picture, &'static str>`, `media::smaller(&ImageAttachment) -> Option<ImageAttachment>`, `clean::without_metadata(format: image::ImageFormat, bytes: Vec<u8>) -> Vec<u8>`; `ContextItem::preview`.

- [ ] Tests: a 6000×3000 noise PNG keeps its bytes and has a preview of at most 1600 px; a JPEG with Exif loses GPS and keeps orientation 6; a PNG loses `tEXt` and `eXIf`; a cut or lying file stays unchanged by the cleaner and does not panic; ordinary text is refused; a BMP becomes PNG; `smaller` gives at most 2048 px and 4 MB.
- [ ] Local models take pictures as `image_url` parts with a data URL: test of `local::body`.
- [ ] Implement, run `port/tools/checks/cargo-test agent`, commit.

### Task 2: Failures that say what to do

**Files:** Modify `app/src/workbench/agent_runtime.rs`, `app/src/workbench/agent_chat.rs`, `app/src/workbench/agent_chat/feed.rs`. Create `app/src/workbench/agent_runtime/failure.rs`, `app/src/workbench/agent_chat/trouble.rs`.

**Interfaces:** Produces `failure::said(provider: Provider, event: &Value) -> Option<String>`; `Turn::trouble: Option<SharedString>`; `trouble::Remedy { SmallerPictures, SignIn, Model }`, `trouble::remedy(text: &str, pictures: bool) -> Option<Remedy>`; `Workbench::retry_agent_turn(turn: u64, provider: Option<Provider>, smaller: bool, cx)`.

- [ ] Tests on the recorded events of Claude Code 2.1.358 (`result` with `is_error` and `api_error_status`) and codex-cli 0.179.0 (`error`, `turn.failed`, also JSON inside of `message`); the remedy of "image exceeds 5 MB maximum", "Invalid API key · Please run /login", "model is not supported".
- [ ] Test: Try Again sends the same question with the same pictures, Send Smaller Pictures sends scaled ones, the failed turn is replaced.
- [ ] Implement, test, commit.

### Task 3: Switch the agent of a chat

**Files:** Create `app/src/workbench/agent_chat/switch.rs`. Modify `app/src/workbench/agent_chat.rs` (`Turn::goes_to`), `app/src/workbench/agent_chat/teamwork.rs`, `app/src/workbench/agent_chat/mention.rs`, `app/src/workbench/agent_chat/review.rs`, `app/src/workbench/agent_chat/compare.rs`, `app/src/workbench/agent_chat/actions.rs`.

**Interfaces:** Produces `Workbench::switch_agent(next: Provider, window, cx)`, `Session::become_agent(next: Provider)`, `Turn::private_in(own: Provider) -> bool`.

- [ ] Tests: Codex → Claude → Codex gives the first guests back; the draft, attachments, worktree and sources stay; `remote` and `origin` go; a local chat switched to Claude replays none of the local turns until they are shared; a turn that quotes a local answer goes to no third agent after a switch; a chat with databases asks first; a shared chat opens a new one; a running chat refuses.
- [ ] A chat of a local model can now name another agent: the earlier local messages stay, and the new message goes because the user addressed it.
- [ ] Implement, test, commit.

### Task 4: The agent and model menu

**Files:** Modify `app/src/workbench/agent_chat/models.rs`, `app/src/workbench/popover.rs`, `app/src/quick_input.rs` (only what the head needs), `app/src/workbench/agent_chat/view.rs`.

**Interfaces:** Consumes `switch_agent`. Produces `Workbench::agent_bar(&self, cx) -> Div` drawn at the head of `Look::Models`, the command `islecode.agents.agent` ("Switch Agent...").

- [ ] Test: the menu lists the agents, a press switches the chat, the list shows the other models and the menu stays; left and right arrows with Alt switch by keyboard; an agent that is not set up shows its step.
- [ ] Implement, test, commit.

### Task 5: Find Cursor and local servers

**Files:** Create `app/src/workbench/agent_runtime/found.rs`, `app/src/workbench/agent_chat/setup.rs`. Modify `config/src/registry.rs`, `app/src/workbench/agent_chat.rs` (`provider_enabled`, `local_servers`), `app/src/workbench/agent_runtime/local.rs`.

**Interfaces:** Produces `found::look(ask_ports: bool) -> Found { installed: [bool; 4], servers: Vec<Server> }`, `Workbench::refresh_found_agents(cx)`, `setup::Step { Install, SignIn, AddServer }`.

- [ ] Tests: a found server joins those of the settings and one with the same address does not come twice; a chat whose model is on a usual server keeps it when the server is not found; the setting turns the search off; tests never ask a port.
- [ ] Set up: Install Cursor and Sign In put the command into a terminal and do not run it; Add Server asks for the address and writes the user setting.
- [ ] Implement, test, commit.

### Task 6: Agents that help

**Files:** Modify `app/src/workbench/agent_chat/mention.rs`, `app/src/workbench/agent_runtime/host.rs`, `app/src/workbench/agent_chat/host.rs`, `app/src/workbench/agent_chat.rs`. Create `app/src/workbench/agent_chat/host/helper.rs`, `app/src/workbench/agent_chat/relay.rs`.

**Interfaces:** Produces `HostTool::Ask`, `Plan::Agent(Provider)`, `Session::relay: VecDeque<Provider>`, `mention::named(text: &str) -> Vec<Provider>` for names anywhere, `mention::addressed(text: &str) -> (Vec<Provider>, usize)` for names at the start.

- [ ] Tests: `@claude @codex hi` asks Claude and then Codex, who gets Claude's answer; Stop ends the row; `@` completes at every word; the action `ask` shows the whole text and asks, a named agent is asked without a question unless the chat holds databases or belongs to a local model; at most four helpers per turn; a helper gets no tools that write.
- [ ] "Ask Another Agent..." under an answer sends the message of that turn to the agent the user picks.
- [ ] Implement, test, commit.

### Task 7: The message field and the feed

**Files:** Create `app/src/workbench/agent_chat/composer.rs` (out of `app/src/workbench/agent_chat/view.rs`). Modify `app/src/workbench/agent_chat/view.rs`, `app/src/workbench/agent_chat/feed.rs`, `app/src/workbench/agent_chat/start.rs`.

- [ ] One card: attachments with pictures as tiles, the text, then a row with Add Context, Attach Image, Call Another Agent, dictation, the agent button and Send. In a short panel the row stays one line high.
- [ ] Sends When Ready: test that Enter while the agent works sends after the answer, that an edit takes it back, and that a failed or stopped turn does not send.
- [ ] Paste of several pictures and of picture files from the clipboard.
- [ ] Screenshots of both themes, wide and narrow, compared before and after.
- [ ] Test, commit.

### Task 8: Documents, review, release

- [ ] `docs/agent-workspace.md`, `port/notes.md`, `README.md` and `site/` where they name what changed. `bun port/tools/ci/docs-check.ts`, clippy, the whole suite of `app`.
- [ ] Live tests with the installed CLIs: pictures over 5 MB, a switch, a helper, two names.
- [ ] Independent review of the whole branch, fixes, merge to `main`, release 2.1.0.

## Execution

The owner asked for the plan to be written and accepted without a stop. It is carried out natively in one session, because tasks 3 to 7 share `Session` and the message field, with one independent review of the whole branch at the end.
