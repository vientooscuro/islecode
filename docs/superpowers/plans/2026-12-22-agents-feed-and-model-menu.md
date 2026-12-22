# Agents: the model menu and a feed that reads by meaning

**Goal:** the model menu hangs from its button and says what each model is for. A turn shows what the agent thought and did, grouped by meaning, before its answer. Answers are Markdown while they stream, with highlighted code, tables and task lists.

**What the providers send** (checked with codex-cli 0.179.0 and Claude Code 2.1.355):

- Claude Code sends `thinking_delta` with `estimated_tokens`. Its text is empty unless `--settings {"showThinkingSummaries":true}` is passed. An unknown settings key is ignored by an older CLI, an unknown flag is an error, so the setting is used and not `--thinking-display`.
- Codex sends `item.completed` with `item.type` `reasoning` when `model_reasoning_summary` is set, and only when the model wrote a summary. `turn.completed` always has `reasoning_output_tokens`.
- `codex debug models --bundled` has `display_name`, `description`, `priority` and `supported_reasoning_levels`. Claude Code has no catalog: aliases `fable`, `opus`, `sonnet`, `haiku` and `--effort`.

## Tasks

1. `app/src/workbench/agent_runtime.rs`: `Event::Thinking`, `Event::Round`, `Event::Step(Step)`, `Event::StepDone`, reasoning tokens in `Event::Usage`, the effort of a request, a catalog entry per model.
2. `app/src/workbench/agent_chat/trail.rs`: the steps of a turn. Consecutive steps of one meaning are one group: thinking, exploring, editing, commands, data, the other agent. Unit tests for grouping, time, outcomes and the summary.
3. `app/src/markdown.rs::parse_answer`: tables and task lists. The other callers keep their parse.
4. `app/src/workbench/agent_chat/answer.rs`: the blocks of an answer, code blocks with a language, Copy and Insert at Cursor. The tokens of a block are kept, and a growing block tokenizes its new lines only.
5. `app/src/workbench/agent_chat/feed.rs`: a turn as the question, the trail, the cards, the answer and its actions. A finished trail folds to one line. The full answer is rendered and selectable.
6. `app/src/workbench/agent_chat/models.rs` and `app/src/workbench/popover.rs`: `Look::Models`, sections, two-line rows, the reasoning effort under the list. "Agents: Select Reasoning Effort..." does the same by keyboard.
7. `app/src/workbench/fields.rs`: the owner's addition on the way. Text fields of the whole app without a line at rest, fields that belong together as one.
8. Requests of the agent under the conversation, the changed lines in color.
9. Tests, clippy, the guide, the notes, a look at the app in dark, light and a narrow panel.

**Not stored:** thinking and steps stay in memory, as the cards do. A saved chat keeps the question and the answer.
