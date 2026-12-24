# Work with coding agents

This guide is for people who use IsleCode with Claude Code, Codex or the built-in Agents panel. For each tool it says what problem it solves, how to open it, one example, what leaves your computer and where it stops. How the parts are built is in `port/notes.md`.

These tools need IsleCode 2.0.0 or later. With an older version, update or [build from source](../README.md#build).

Names in bold, such as **Agents: Open Agents**, are commands. Run them from the Command Palette. Keys are the defaults of the IntelliJ IDEA keymap that IsleCode starts with, unless the text says otherwise.

| You want to | Use |
|---|---|
| Choose an agent and a model and follow what it does | [Chats](#chats) |
| Switch between agents in one chat, or call one for help | [Several agents in one chat](#several-agents-in-one-chat) |
| Compare the answers of two or three agents | [Chats](#chats) |
| Change a few lines without leaving the editor | [Edit with Agent](#edit-with-agent) |
| Ask a question about a database | [Questions to databases](#questions-to-databases) |
| Keep a result and refresh it later | [Tabs and boards](#tabs-and-boards) |
| Work in a database or a CRM without a code project | [Database projects](#database-projects) |
| Ask a CSV or JSON file | [Files as data](#files-as-data) |
| Browse tables and write your own queries | [Databases panel](#databases-panel) |
| Read a large change in a useful order | [Review Map](#review-map) |
| See what comes next in a plan | [Plans](#plans) |
| Clean up worktrees, or see conflicts before a merge | [Worktrees](#worktrees) |
| Find what holds a port | [Running Services](#running-services) |
| Find out why a project does not run | [Project Setup](#project-setup) |
| Check what an agent may do, has and reads | [Permissions, MCP Servers and Instructions](#permissions-mcp-servers-and-instructions) |
| Let an agent in a terminal see what the editor sees | [Agents Outside of IsleCode](#agents-outside-of-islecode) |
| Check packages an agent added | [New Dependencies](#new-dependencies) |
| See which agent waits for you | [Agent Activity](#agent-activity) |
| Undo what an agent did in one turn | [Turn Checkpoints](#turn-checkpoints) |
| Learn why a line exists | [Why This Line](#why-this-line) |
| Let an agent write a commit message | [Commit messages](#commit-messages) |
| Resolve a merge conflict with an agent | [Merge Conflicts](#merge-conflicts) |
| Write a pull request from facts | [Pull Request Brief](#pull-request-brief) |
| Test a change, a migration, a log or an API | [Tools in the editor](#tools-in-the-editor) |

## Chats in Agents

Your messages are at the right with their files and pictures above the text; the agent's answers are at the left. Click a picture to see it larger. Pictures go out as they are, whatever their size, up to 20 with a message: PNG, JPEG, GIF and WebP keep their pixels, other formats become PNG, and the place, the camera and other notes in a file are taken out first. Paste them, drop them or press the picture button. The agent decides what it can take. When it refuses one, its reason stands in the chat with **Send Smaller Pictures**. The history lists all chats of this project from Claude Code and Codex, also those started in a terminal or another app, by the time of the last message. A chat restored after a restart shows the names of its pictures, not the pictures.

## What leaves your computer

| Tool | What is sent, and to whom |
|---|---|
| Agents | Your messages and attachments, and the project files you let the agent read, to the provider of the chat through its own CLI. After your yes also build errors, pictures of the simulator and the variables of a paused program. In a Local chat, to the address of the server you added or that runs on your computer. Another agent gets what you send it: an answer to review, a message you ask several agents, a question the chat's agent asks it with your permission, or the chat |
| Edit with Agent | Your instruction, the selected lines, up to 40 lines on each side, the language and the path in the project, to the agent named in the field |
| Merge Conflicts | When you press Resolve with Agent: both sides of the conflict and the common version, up to 20 lines above and below, the path of the file in the project, the names of the branches and the titles of the commits behind the conflict. To the agent for quick questions |
| Generate Commit Message | Nothing until you press the button. Then the diff of that commit, the subjects of the last ten commits, what you typed and the part about commits of `AGENTS.md`, `CLAUDE.md` or `CONTRIBUTING.md`, to the agent of `rscode.agents.quickAgent`. See [below](#commit-messages) |
| Write Summary with Agent in Pull Request Brief | Nothing until you press it and agree. Then the commits and the diff of the branch and the text of the brief, to the same agent |
| Questions to databases | Also the engine, table and column names, types, keys, queries and row counts. Rows, plans and Ozma code only when you share them. See [below](#what-the-provider-sees) |
| Databases panel | Your queries, to the database you connected |
| New Dependencies | Nothing until you press Check Online and agree. Then package names and versions, to their public registries and `api.osv.dev` |
| CI Status | Requests to GitHub, or to your GitHub Enterprise Server, through the GitHub CLI |
| HTTP Requests | The request you send, to its address |
| MCP Servers | Nothing until you check a server. A check starts its command or connects to its address |
| Agents Outside of IsleCode | Nothing until you turn on the setting and allow a project. Then what an agent in that project asks for, from IsleCode to the agent on this computer, and from there to its provider |
| Affected Tests, Project Setup | Nothing by themselves. The tests and the commands you run can use the network |
| Review Map, Plans, Worktrees, Running Services, Permissions, Instructions, Agent Activity, Turn Checkpoints, Why This Line, the facts of Pull Request Brief, Migration Safety, Secret Guard, Already Exists, API Contract, Translations, Readable Logs | Nothing. Check Table Size in Migration Safety asks a database you connected |

A button named Copy puts text on the clipboard. It goes to an agent only when you paste and send it. **Send to Agent** attaches text to a chat, and it goes with your next message.

## Chats

The problem: an agent works for a minute, and you want to see what it does without reading a log.

Open Agents with Cmd+8 on macOS or Alt+8 on Linux and Windows and write a message. Enter sends it, Shift+Enter starts a new line. While the agent works, Enter keeps your next message and sends it when the answer is there. A change of its words takes that back, and after a failure or a stop it waits for you.

- **The agent and the model.** The button beside Send says who answers. Its menu has the agents on top, their models below and the reasoning effort at the foot: Auto leaves it to the provider, higher levels think longer and use more tokens. A press on another agent gives it this chat, see [below](#several-agents-in-one-chat). **Agents: Switch Agent...**, **Agents: Select Model...** and **Agents: Select Reasoning Effort...** do the same from the keyboard. A chat remembers its choice.
- **An agent that is not there yet** shows in the menu too, with the steps to it: install its CLI, sign in, or add a server. A command goes into a terminal and waits for your Enter.
- **When no answer comes**, the reason stands in the chat in the provider's words, with **Try Again**, **Ask Another Agent...** and what fits the reason: smaller pictures, a sign-in or another model.
- **The work.** While the agent works you see its thoughts, the files it reads, its edits, commands and queries, grouped by kind. When the answer is there, the work folds to one line. Press the line to open it, and a group to see the patch or the output.
- **Your project.** An agent can list, search and read the files of the project when it needs them. It asks before the first look: Allow Once, Allow Reads This Turn, Always in This Project or Always for All Agents. Always in This Project holds for that agent only, Always for All Agents for every agent in this project. **Let All Agents Read the Project** in the chat's menu does the same before anyone asks, and **Ask Before Reading the Project** takes it all back. Hidden and private files, such as `.env` and keys, and what Git ignores stay out. Secrets of a known form in the other files are hidden. It cannot change anything there: for that, start a worktree task. To send only what you attach, turn off `rscode.agents.readProject`. macOS and Linux only.
- **The answer.** Code blocks have Copy and Insert at Cursor. Insert at Cursor replaces the selection of the active editor, and Undo takes it back. Show Full Answer opens the answer on its own page, where you can select text.
- **A second opinion.** Press Review With... under an answer, then choose an agent and its model. The last reviewer stands first. It gets your message, the answer and, in a worktree task, a patch of what that turn changed. Hidden and private files and secrets of a known form stay out, and a long text is cut with a note. **Include the Whole Chat** sends the earlier messages too. The review is a turn of the chat and ends with a verdict. A reviewer can ask to read the files and never changes them. **Agents: Review Last Answer...** does the same from the keyboard. Only a local model can review an answer of a local model, unless you share those.
- **Fix by Review.** The button under a review sends it to the chat's own agent as advice: it fixes what is right and says why where it disagrees. Edits ask for permission as always. If the reviewed request ran autonomously, IsleCode asks whether the fix may too.
- **Another agent for one message.** Press `@` under the message field, or start a message with `@claude`, `@codex`, `@cursor` or `@local`, and that agent answers it with the chat so far. A label over the field says who answers. Type `@` for the list: the arrows choose, Enter or Tab completes, Escape closes it. Your next message goes to the chat's own agent, which gets to know what was said. What you ask `@local` and its answer stay with the local model: no other agent gets them, unless you press Fix by Review or Continue This Answer. To let all agents have them, choose **Share @local Answers With All Agents...** in the chat's menu. It counts for this project, also for what `@local` was asked before, until you choose **Keep @local Answers Local**. That does not take back what was sent. Any other name is an ordinary part of the message. Two or more names, as in `@claude @codex`, answer one after the other, and each sees what was said before it.
- **The same message for another agent.** **Ask Another Agent...** under an answer sends your message to the agent you choose, with the chat so far.
- **Ask Several Agents...** in the chat's menu sends your draft with its attachments to two or three agents at the same time. Mark them in the list; the marks and models are remembered. Each answers with the model of its newest chat, or choose others with **Choose Other Models...**. Before anything goes out, IsleCode says who gets the message and how many requests that makes. The earlier messages stay in the chat unless you mark **Include the Chat So Far**. Secrets of a known form are hidden. The agents can ask to read the project, change nothing and get no database.
- **Several answers.** They open in an editor tab, side by side where each has room, else under a row of tabs. A question to read names its agent, and Allow Reads This Turn counts for all of them. Stop ends one answer, Stop All ends all, and one that fails leaves the others alone. Under each stand its tokens and time. **Continue This Answer** makes your message and that answer a turn of the chat, and your next message goes on from there. **Compare Differences...** shows two of them as a diff. The answers are in memory only: closing the tab ends what still runs and lets them go, so copy what you want to keep. Closing or clearing the chat ends the requests too.
- **Continue With...** in the chat's menu opens a new chat of another agent with the same messages. The first chat stays, with its worktree, its data sources and the steps of its answers.
- **Review Until Approved...** in the chat's menu: choose a reviewer and up to 2, 3 or 5 rounds. The chat's agent answers your draft, or the last answer is taken as it is. Then the other agent reviews and the chat's agent fixes, until the reviewer approves, a fix changes nothing or the rounds are used up. Before the start you see how many requests it takes at most. Every step is a turn of the chat, and a line over the message field has a button that stops it. In a worktree task edits ask for permission unless you choose Start Autonomously.
- **Another agent and your data.** Once a chat could ask a database, IsleCode names the databases and asks before another agent gets its text, be it for a review, a message, rounds or Continue With.... The other agent gets the text only, not the database. A saved chat remembers the names of its databases for this question. For one saved by an earlier version, IsleCode asks without a name if the project has a connection. **Copy Last Answer** sends nothing, so there a notice in the new chat names the databases.
- **Your message.** Point at an earlier message to copy it or to write it anew.

Example: start a worktree task with the branch button, ask for a change, and open Edited in the finished turn to read the patch.

Limits: at most four requests run at once in all chats, and each of several answers counts. How much of its thinking a model shows is up to its provider. Codex often sends only the size. Thoughts and steps are not saved: after a restart a saved chat has its messages and answers.

### Several agents in one chat

The problem: one agent is stuck or out of quota, and the other one knows nothing of the conversation.

- **Switch.** Press the agent's button in the message field and choose another one. The chat stays with its messages, draft, worktree and databases, and the next answer is from the new agent. Its first message takes the chat along. Switch back whenever you like: each agent has its own model.
- **Call for help.** Name an agent anywhere in a message, as in "Fix the parser, ask @claude if a regex is enough". The chat's agent can then ask it and goes on with its advice. You see the question and the answer among the steps. Without a name the agent can still ask for help, but IsleCode shows you the whole question first. A helper sees that question and nothing of the chat, and never changes a file. It reads the project if you allowed that agent to, or said yes to the question.
- **A local model.** What a local model was asked and said stays on your computer when another agent takes the chat. A line over the message field says so, and **Share...** lets the other agents have it. A local model can ask another agent only when you name that agent in your message, and you still see the text first.
- **Data.** A chat that can hold rows of a database names the database and asks before another agent gets it. There a helper is always asked with a question to you.

Example: ask Claude Code for a plan, switch to Codex, write "Do it", and switch back for a review.

Limits: a shared chat, whose history belongs to the provider's CLI, goes on in a new chat instead. A request has up to four questions to helpers. The agent cannot change while a request or rounds of review run.

### Builds, the simulator and the debugger

The problem: an agent says that it is done, and the build says otherwise. Or a program stops, and you copy its variables into a chat by hand.

- **Build and test.** In a worktree task the agent can build and run tests in the worktree, read the errors, fix them and build again, up to 8 times in one request. It shows the exact command and asks before the first run. A yes holds for the same command until the turn ends. A turn you started with **Run Autonomously...** does not ask. In an Xcode project it uses the scheme and the destination of the toolbar, a build folder of its own and no signing, so your own build does not wait and your account is not used. In other projects it runs the default build task of tasks.json or what Build of the title bar would run. To choose the command yourself, open Manage Chat and press **Build Command for This Task...** or **Test Command for This Task...**.
- **The simulator.** In a trusted Xcode project whose simulator runs, the agent can take a picture of its screen. It asks before the first one of a turn. **Agents: Add Simulator Screenshot to Agent Chat** puts a picture on your message, for example beside a picture of the design to compare it with.
- **The debugger.** While a program is paused, the agent can read its call stack, the exception and variables. It asks before the first look of a turn. It never evaluates an expression and opens no value that would run code of your program. **Explain This Stop**, in the menu of a row of the Call Stack and in the Command Palette, fills a message with the stop, the code around it and the variables. You send it.

Example: ask a worktree task to rename a type and to build until nothing fails. Read the command, press Allow Once, and look at the steps of the turn.

Limits: a build or a test run ends after 20 minutes. Its time does not count for the agent's 10 minutes. The build runs code of the worktree with your permissions: a worktree keeps your files apart, it does not lock the build in. Tests of an Xcode project need a simulator or My Mac that nothing else uses. A project file that a tool makes and Git ignores is not in the worktree, so the task needs a command of its own. The picture shows the app as you last ran it, not the changes of the worktree, and Local models take none. Known forms of passwords and keys are taken out of what is sent, and values whose names look secret are hidden, but look before you allow it: a value can be private without looking so. macOS and Linux only, and the simulator only on macOS.

### Send to Agent

The problem: a test fails, and you copy its message, the file and the line into the chat by hand.

**Send to Agent** attaches what a panel shows to a chat and writes a short question, such as "Why does this test fail? Suggest a fix." It sends nothing: read the attachment, change the question and press Enter. A question you began stays as it is. While the active chat works, a new one opens. The button is a speech bubble, and the Command Palette has the same as **Problems: Send to Agent** and so on.

| Where | What goes |
|---|---|
| Test Results: a row on hover, its menu, the title. The Test Explorer's menu, the peek of a failed test | The message, the expected and the actual value, the place, the stack and the end of the output. The title sends every failure of the last run, up to 20 in full and the rest by name |
| Problems: a row on hover, the title for all that the filter shows. The hover and the menu of an underlined line | The message, its source and code and the lines around it, errors first |
| The title bar after a failed build, the notification of a failed project build, the menu of a terminal and of its tab | The task with its exit code, the problems it found and the end of its terminal |
| Output: the title and the menu | What you selected, else the end of the channel through its filter |
| An exception in the debugger: the button beside Copy | Its name, description, stack and line |
| A command in the terminal: the mark at its left | The command, its folder, exit code and output |
| CI Status, Readable Logs, Plans, Translations and Already Exists | What their Copy commands put on the clipboard |

Limits: an attachment holds up to 48 KB. A longer one keeps the facts and the end of the output and says what is left out. Colors and values that look like secrets are taken out, but a mask can miss a secret, so look at the attachment. Problems of hidden and private files, such as `.env`, stay out. The workspace has to be trusted.

### Cursor

Choose Cursor in the agent menu. If its CLI is not installed, the menu has **Install Cursor...** and **Sign In...**. After that Cursor answers with the models of your Cursor account. To hide it, turn off `rscode.agents.cursor.enabled` in Settings under Agents.

In this chat Cursor answers from your message, the attachments and the project files it asked for and you allowed, as [in any chat](#chats). It runs in its read-only mode with every tool of its own denied: it answers without them, and a tool that runs all the same ends the request. A worktree task and a data source work as with the other agents: IsleCode runs each step and asks you. **Run Autonomously** in a worktree task lets IsleCode run the steps without asking. Cursor's own tools stay denied.

With **Send to Both Agents** Cursor drafts a plan, Claude Code reviews it and Cursor writes the final response. Claude Code gets the current message and the plan, not the earlier turns. **Run Both Agents Autonomously** does the same in a worktree task and lets IsleCode run the steps of the final response without asking.

The model menu has one row for each model, and the reasoning effort offers the levels that Cursor lists for it. There is no Auto, and a model with one level has nothing to choose.

Cursor's hooks, rules, skills and MCP servers on this computer, and those of Claude Code that Cursor also reads, do not run here. What your Cursor account or team adds still loads, with its tools denied.

Limits: no shared chats, and chats you had in Cursor itself do not show in the history. Images go along with the message they are attached to, so attach one again to ask more about it. The first answer takes some seconds longer while the CLI fills its cache. Checked with cursor-agent 2026.12.15 on macOS, not yet on Linux and Windows.

### Models of your own

The problem: the code must not leave your network, or you already pay for a computer with a good graphics card.

Ollama and LM Studio on this computer show up by themselves once they run: choose Local in the agent menu and one of their models. To stop IsleCode from looking for them, turn off `rscode.agents.detectLocalServers`. For another server press **Add a Server...** there, or add it to `rscode.agents.localServers` in Settings under Agents, a name and an address each:

```json
"rscode.agents.localServers": {
  "Ollama": "http://localhost:11434",
  "Team": { "url": "https://models.example.com/v1", "apiKeyVariable": "TEAM_MODELS_KEY" }
}
```

The model menu lists what every server offers. Choose a model or enter `Server Name/model-id`. **First Available** picks a server and model for a new chat and keeps that choice for subsequent messages. If you rename the server or change its address, select a model again to continue. Ollama, LM Studio, llama.cpp and vLLM work, as does any server with the chat completions API. An address without a path gets `/v1`. For a server with an API key, name the environment variable that holds it, never the key itself. **Provider Status** in the chat's menu says which servers answer.

Limits: a picture needs a model that can see, and the server says so when it cannot. Worktree tasks and data sources need a model that can answer in a given JSON form, and small ones often fail at it. Ollama gives a model a short context by default: raise it on the server when long chats lose their start. An address with `http://` sends your messages unencrypted, so use `https://` outside of your own network.

## Edit with Agent

The problem: you know what a few lines should become, and a chat with copy and paste is a long way there.

Select the lines and press Cmd+I on macOS or Ctrl+I on Linux and Windows. **Edit with Agent...** is also in the menu of the selection and in the Command Palette. A field opens above the lines and names the agent. Say what to do and press Enter. The old lines turn red, and the new ones stand below them. The file does not change yet.

- **Accept** with Cmd+Enter or Ctrl+Enter, or the button. One Undo takes the whole change back.
- **Reject** with Escape or the button. Your instruction waits in the field for the next time in this editor.
- **Try again.** Type what to do instead and press Enter. The agent gets its last answer and the new instruction.
- **Stop** ends a request and keeps the field.

Example: select a function, type "return early instead of nesting", read the change and accept it.

The agent is the one of the chat you used last. To choose another one, set `rscode.agents.quickAgent` in Settings. It works from what it is sent and reads no other files. If it answers with words, for example a question, they show under the field.

Limits: one edit at a time, whole lines only, up to 32 KiB. Without a selection it takes the line of the cursor. The edit ends when the text of the file changes or the editor closes. Private files, such as `.env`, files outside of the open folders and lines that seem to hold a secret do not go to an agent. The new lines have no syntax colors before you accept them.

## Questions to databases

The problem: an answer needs data from a database, and you do not want to paste a password or a table into a chat.

1. Open Agents with Cmd+8 on macOS or Alt+8 on Linux and Windows, or run **Agents: Open Agents**. The Codex or Claude Code CLI has to be installed and signed in, or a server of your own added.
2. Run **Agents: Add Data Source...** and choose a connected or saved database. A saved one asks for its password in a native field. With no connection yet, choose Connect a Database... to open the Databases panel.
3. Ask. Each source is a chip above the message field and stays in this chat until you remove it.

The agent can list tables and describe columns without asking. Every query waits for you and shows its full text:

- **Run and Show Me** runs the query. You see the rows, the agent does not.
- **Run and Share Rows** also sends up to 100 rows, 32 KiB at most, to the provider.
- **Share Rows This Turn** gives the same answer to the other queries of this turn on the same sources. It is not offered for a production connection.
- **Deny** refuses the query.

Example: attach a PostgreSQL database with orders and a SQLite file with customers, then ask "Which ten customers ordered the most this month?" The agent proposes one query for each database and a final query that joins their results. You approve all three at once under Join Databases. The rows meet in memory on your computer, and neither database learns about the other.

The answer is a card with a table, a chart or a few large numbers. Switch between the table and the chart, copy the rows as CSV or Markdown, open the query, or press Run Again. The line under the title says Private or Shared.

### Slow queries

The problem: a query takes seconds, and you want to know why before you change it.

A result that took over a second has **Analyze with Agent** beside it, in the Databases panel and in the tabs of a database project. The same command is in the menu of a query card and, for a UserView, in the menu of its toolbar. It opens Agents with the source attached and a draft. Nothing is sent until you send it.

The agent then asks for the plan: how the database would run the query. The database makes the plan without running the query again. With it the agent can ask for the estimated rows, the sizes and the indexes of the tables. IsleCode shows the query and waits: **Share Plan** sends the plan, **Deny** keeps it here. A database can put values into the conditions of a plan, from your query and even from a row it read while planning. In PostgreSQL, MySQL, MariaDB and Ozma each of them is replaced with `?` before the plan leaves your computer. A MongoDB plan repeats the filter of the query with its values.

Example: a report on orders takes four seconds. Press Analyze with Agent, send the draft and share the plan. The agent sees that the whole table is read and proposes an index on the day of the order.

Limits: the numbers in a plan are estimates of the database. An agent cannot run EXPLAIN ANALYZE, because that runs the slow query again. You can run it yourself. SQLite has no sizes, and counts of rows only after ANALYZE. In Ozma the login needs a role that can read all data for a plan, and root for the sizes. A join of several databases has no plan, because its rows meet on your computer.

### What the provider sees

- Always: your question, the engine of each source, the names, types and keys of the tables the agent asks about, the queries, and the column names and row count of each result. If a query fails, the provider gets an explanation that holds no row values.
- Only after you share: up to 100 rows of that result, or the plan of that query. In a database project also the Ozma code you share.
- Secrets with a known form, such as tokens and private keys, are replaced with *** in plans and code. This is a net, not a proof that nothing secret is in them.
- Never from IsleCode: the password, the host, the user name or the file path of a connection. The agent works with short names, db1 and db2.
- The name of a connection is sent when your message contains it. The suggestion "Ask <name>" on the first screen of Agents writes a draft without it.

Rows are not saved with the chat. A chat you reopen has the answer without its card.

### Limits

- Queries only read. IsleCode checks the statement first, then runs it in a read-only transaction or connection.
- A chat holds up to four sources, and a join takes two to six inputs. A card holds up to 1,000 rows.
- The inputs of one join hold up to 50,000 rows and 32 MiB together. The card says when an input was cut, because a total over it would be wrong.
- A query may take 60 seconds, a join 90.
- Older cards release their rows to save memory. Run Again reads them back.
- For MongoDB the agent can filter one collection. It cannot aggregate there.
- A shared chat, whose history the provider's CLI keeps, cannot use a data source. Start one with New Chat instead.
- The workspace has to be trusted.

## Tabs and boards

The problem: a useful result scrolls away with the chat, and tomorrow you need it with fresh numbers.

**Open in Tab** on a card opens the rows, the chart and the query as an editor tab. The tab stays when you close the chat.

**Pin to Board...** in the card's menu saves the query to a board. Open boards with **Agents: Open Board...**. Refresh All reads every card again, and Open as JSON shows the file.

Example: pin "Orders per day" and "Open invoices" to a board named Sales and commit `.islecode/boards/sales.json`. A colleague opens the board, connects a database with the same name and engine, and sees their own fresh rows.

The file holds the queries, titles, views and database names. It never holds rows, addresses, user names or passwords. Queries that did not run on your computer before are shown to you first, and nothing runs until you press Run Queries. A changed query asks again. Production databases wait for you to press Refresh.

A board holds up to 24 cards. A connection whose name is an address has to be renamed before you can pin from it.

## Database projects

The problem: you want to work in a database or a CRM, and there is no code project to open for it.

1. Press the plus beside the project's name and choose **New Database Project...**. Give it a name.
2. Choose the engine and enter the address. With Remember Password the password stays in the system keychain, and the project connects by itself next time.

Ozma signs in with an access token, with a Client ID and a Client Secret, or as a person with a Client ID, User Name and Password. For a person the Client Secret is optional: enter it when the client is confidential.

The project is a tab like any other and shows up in the recent projects. Where the files would be, it lists the tables with their columns, the views and your saved queries. An Ozma project also lists UserViews, actions, triggers and modules. Files, in the menu of the list's title, shows the folder itself.

- A click opens a table, a UserView or code in a tab of its own. A table shows up to 1,000 rows and its structure.
- An Ozma project opens on its main UserView, `user.main`, unless something else is open. **Home** in the toolbar of every UserView and in the title of the list leads back to it, and so does **Ozma: Open Main View**.
- **Filters** in the toolbar of a UserView sets the values it takes and, in a table, conditions on its columns. They cover all rows and not just the loaded ones. A UserView that needs a value asks for it before it opens. **Edit Source**, in the menu of the list and of a tab, opens the code without the view.
- **New Query** makes a file in `queries`. Cmd+Enter, or Ctrl+Enter on Linux and Windows, runs the selection or the statement at the cursor and shows the rows beside it. A statement that writes asks first.

### Agents in a database project

Every new chat has the project's databases attached, and the agent knows which table or UserView you have open. Besides reading, it can:

- open a table or a UserView for you and save a query to `queries`
- propose one statement that changes data. You see it in full and press Apply or Deny. IsleCode warns about an UPDATE or DELETE without WHERE and about statements that delete data for good
- in Ozma, read the code of a UserView, action, trigger or module and propose an edit, which you see as a difference before it is published
- in Ozma, search all code for a text and change many objects at once. See [below](#one-change-over-many-ozma-objects)

**Always in This Project** on a query lets the agent run every read and see its rows, its plans and the code without asking, up to 100 rows each. It is not offered for a production connection and never covers a change. Press Reads Allowed on the chip to take it back.

### One change over many Ozma objects

The problem: a column gets a new name, and thirty UserViews, actions and triggers use the old one.

1. Ask for the change, as in "Rename the field total to amount everywhere in crm".
2. The agent searches the code and reads the objects it found. It asks before each step that sends code. **Share Code** agrees.
3. You get one card with all objects. Each has a box, the count of its new and removed lines, and its difference under the name. Click a name to open or close it. IsleCode has checked the new code before: what the server finds wrong goes back to the agent.
4. Clear the boxes of the objects you do not want, then press **Publish Selected**, or Deny.

The chosen objects are published together. If somebody changed one of them after the agent read it, nothing is published. Afterwards IsleCode reads every object again and says for each what became of it: Published, Changed on Server, Not Published, Not Selected or Unknown. Unknown means that the answer of the server was lost. Look at the object before you do anything: IsleCode does not try again by itself.

You can choose an object only after its whole difference was on the screen. In a big change some objects say Open to Select: click the name. One that says Too Long to Show Here opens in an editor with **Open Full Difference**. In a very long line the card shows the places that change and names the size of the rest.

Secrets with a known form are masked in the code before the agent sees it. It cannot change such a place, and an edit beside it that would show the secret to the next reader is refused.

Limits: up to 50 objects in one change and 20 in one read. The agent has to read an object in the same turn before it can change it. The check of new code and the search by a regular expression need a root login. Without it the card says Not Checked, and the search looks for plain text in the code your login may read. An object that somebody saves in the very moment of publishing keeps their code, while the others are published. The card then says Changed on Server.

### Limits

- `.islecode/database.json` keeps the addresses and user names, never a password or a client secret. If you get such a project from somebody else, IsleCode shows the address and asks before it connects for the first time.
- A remembered password works only for the same address, account and project on this computer.
- MongoDB has no saved queries, and an agent cannot change it. Rows in Ozma are changed in its UserViews.

## Databases panel

The problem: you want to look at the data yourself, without another application.

Run **Databases: Open Database Explorer**, or choose Open Database Explorer in the context menu of a folder in Project. It connects to PostgreSQL, MySQL, MariaDB, MongoDB, SQLite and Ozma, up to six at a time.

Example: choose a table to preview it, open Structure for its columns and references, sort or filter the rows, then press Ask Agent. Agents opens with the source attached and a draft that you can edit. The draft contains the query and no rows, and it is not sent until you send it.

- A saved connection keeps its address and user name in this project's local state. A password is saved only with Remember Password, in the system keychain.
- **Mark as Production** in a connection's menu adds a label and asks before a statement that writes. Without the mark, SQL you type here runs as it is and can change data.
- The panel shows up to 250 rows of a result. Sorting and filtering cover only these rows.
- A connection closes after 30 minutes without a request.

### Files as data

The problem: the numbers came as a CSV file, and pasting it into a chat sends all of it away.

Choose **Open as Data** in the context menu of CSV, TSV, JSON or NDJSON files, or of a folder that holds them. Each file becomes a table. You can query it in the panel, ask an agent about it with the same approvals, and join it with a database.

Example: open `payments.csv`, attach it and a PostgreSQL database to a chat, and ask which paid invoices are missing from the file.

Limits: 200 MB, 2 million rows and 100 files for one source. The files are only read. A file that changed is loaded again with the next query.

## Agent Workspace

Agent Workspace is one tool window with the views below. Choose its button on the left, look under More Tool Windows, or run **View: Show Agent Workspace**. Each view also has its own command, such as **Agent Workspace: Focus on Plans View**. New Dependencies and Project Setup show only when they have something to say.

Most views need a trusted folder, because they run Git. Plans works without trust. Running Services, Project Setup, Permissions, MCP Servers and Instructions show a part of their list.

### Review Map

The problem: an agent changed forty files, and the three that matter are not at the top.

The view sorts changed files into Read Closely, Changed Behavior, Tests, Documentation, Probably Formatting and Mechanical, with the reason beside each file: a new network call, a removed test, a change to authentication code. Mark a file as reviewed and it stays marked until its content changes. Then you can open only what is new since your review.

Example: run **Review Map: Compare with Branch Base**, open the first file, choose Mark as Reviewed, and press Alt+Shift+N in the diff for the next one. **Review Map: Copy Review Summary** gives Markdown for a pull request.

Limits: the first workspace folder only, and up to 1,500 files. The order comes from patterns in the text. It tells you where to start, not that the rest is safe.

### Plans

The problem: agents leave Markdown plans, and nobody remembers which one is active.

The view lists Markdown files with `- [ ]` items as In Progress, Not Started, Done and Stale. A checkbox in the view changes the file.

Example: run **Plans: Send to Agent** to attach the next step to a chat, or **Plans: Copy Next Step for an Agent** to paste it into any agent. It names the file, the line and the section.

Limits: files that Git ignores are not listed, nor are files over 1 MB. A plan nobody touched for 30 days is Stale.

### Worktrees

The problem: agents leave worktrees behind. Some hold gigabytes of build output, some hold the only copy of your work.

The groups say what you can do: Has Unsaved Work, Ready to Clean, Pushed, Not Merged, In Use and Missing. **Worktrees: Clean Up...** offers only those that are ready, checks each again and lists the ignored files you would lose, such as `.env`. It never forces a removal. Branches stay unless you choose to remove them too.

**Conflicts Ahead**, in the same view, shows which branches would conflict if you merged them now, uncommitted work included. It compares them in a separate temporary repository, so yours does not change.

Example: three agents worked in three worktrees. Run **Worktrees: Suggest Merge Order** to get a list that starts with the branch that has the fewest conflicts.

Limits: the forecast needs Git 2.38 and covers the 12 most recently active branches. It finds conflicts in text, not in meaning. On Windows, IsleCode cannot tell whether a process still works in a worktree.

### Running Services

The problem: "address already in use", and you do not know which agent started the server.

The view lists what listens on a port: this project, other worktrees, other projects, then the system. It shows who started each process and marks the orphaned ones, whose starter is gone.

Example: run **Running Services: Free a Port...** and enter 3000. IsleCode names the holder and asks before it stops it.

Limits: macOS and Linux only. You can stop only your own processes. Commands are shown with secrets masked, and environment variables by name only.

### Project Setup

The problem: a new clone or worktree does not start, and the error does not say why.

Run **Check Project Setup**. It compares what the project asks for with what is there: tool versions, dependencies, variables missing from `.env`, containers, taken ports, and ignored files that the main worktree has and this one lacks.

Example: in a new worktree run **Project Setup: Copy Missing Files...** and choose `.env`. Nothing is overwritten. For a missing install, Run in Terminal types the command, and you press Enter.

Limits: the first workspace folder only. In Restricted Mode only checks that read files run.

### Permissions, MCP Servers and Instructions

The problem: each agent keeps its settings in its own files, and a repository can bring some of its own.

**Permissions** shows in plain words what Claude Code and Codex may do without asking, and the hooks, tasks and servers that come with the repository. Example: a rule allows every `git` command. Choose Tighten... to replace it with narrower ones, such as `git status` and `git diff`. Edits made here never add a permission. Limits: command line flags and policies that a company sets remotely are not read.

**MCP Servers** lists the servers of Claude Code, Codex, Cursor and VS Code in one place. Example: choose Check Server to see whether it answers, its tools and about how many tokens they cost, then Copy to Another Agent... to share it. When a check would start a command, or the server comes from a project file, IsleCode shows what it will do and asks first. Limits: it does not read the agents' sign-in tokens, so a server behind a sign-in shows only that it needs one.

**Instructions** shows what Claude Code, Codex, Cursor and Copilot load from `AGENTS.md`, `CLAUDE.md`, rules and skills for the open file, with an estimate in tokens. Example: a path that no longer exists gets a warning in the editor. **Agent Instructions: Share With Other Agents...** adds a link or an import after you confirm it. Limits: files outside the workspace are listed by size and never read.

### New Dependencies

The problem: an agent added a package, and its name is one letter away from the one you know.

The view appears when the branch or your uncommitted work adds packages or changes a major version. It flags likely typos, install scripts and sources outside a public registry. It never runs a package manager.

Example: run **Dependency Guard: Check Online** to learn whether the package exists, how old it is and whether OSV lists a vulnerability or malware. Packages from private scopes and registries are skipped, and the view says so.

Limits: the first workspace folder only. Without the online check, typos are found against a bundled list of well-known names. `bun.lockb` is not read.

## Agents Outside of IsleCode

The problem: Claude Code, Codex or Cursor works in a terminal and knows the files on the disk, but not the text you have not saved, what you selected, the problems the language server found or where the debugger stopped.

IsleCode can be an MCP server for such an agent. It is off until you turn it on.

1. Run **MCP Servers: Connect IsleCode...** and choose the agent. Local and User configurations come first. A Project file can be committed and would hold a path of your computer. IsleCode shows the difference, writes only after Write, and offers to turn on the setting `rscode.agents.mcpServer.enabled`. A repository cannot turn it on.
2. Restart the agent in the folder of a project that is open and trusted in IsleCode.
3. The first time an agent asks for the project, IsleCode asks you: Allow or Not Now. Return means Not Now, so a question that appears while you type allows nothing. After Not Now nothing asks again until you open the window anew.

What an agent gets once you allow it:

| Tool | What it gives |
|---|---|
| `editor_state` | The project folder, the active file with the cursor and the selected text, and the open files |
| `read_open_file` | The text of an open file with what is not saved yet |
| `problems` | Errors and warnings of a file or of the project |
| `test_results` | The last test run, with each failure |
| `symbols` | The outline of an open file |
| `debugger_state` | With the second switch of the question: why each thread stopped, the call stack, the type and message of an exception, and the names and types of variables. The message can hold a value of your program. Values of variables, the debugger's own texts and a printed stack stay in IsleCode |
| `query_database` | With the same switch: one query that only reads, in a [database project](#database-projects), on databases you opened with Always in This Project. Never one marked as production |

Two more tools do something, and you allow them apart, in **Agents: Outside Access...**: `open_file` shows a file at a line without taking the keyboard, and `run_tests` asks you each time with the names of the tests. No tool runs a command, edits a file or evaluates code.

**Agents: Outside Access...** shows what the project allows, switches each part on and off, and lists the last calls with the tool, the time and the name the agent gives itself. Taking access back also stops the answer of a call that runs.

Limits: the permission is for the project, not for one agent, because any program of yours can name itself Claude Code. Hidden and private files, files outside of the project and links stay out, and secrets of a known form are masked. That mask is a net and no proof, so look at what is open before you allow it. Long texts and lists are cut, and the answer says so. The project has to be open in a window, and for the two tools that do something it has to be the tab in front. An agent that does not notice new tools needs a restart. On Windows only `query_database` works, because the check of paths against links exists for macOS and Linux only.

## Agent Activity

The problem: several agents run in several terminals, and one of them has been waiting for you for ten minutes.

Run **Agents: Show Agent Activity**, or use the pulse button in the title of Agents. The tab lists Claude Code and Codex sessions of this project and its worktrees, wherever you started them, and the chats of the Agents panel. Sessions that wait for you come first. Today and Last 7 Days add up time, tokens and changed files.

Example: a session says "Waiting for You". Open it in Agents, copy its resume command for a terminal, or open its worktree in a new window.

It reads the logs that the two CLIs keep on your computer. Turn this off for a project with **Agents: Toggle Provider History Sync...**.

Limits: the logs do not record requests for approval, so some states are guesses, and their tooltip says "Probably". Files changed by shell commands are not counted. A cost shows only after you enter prices in `rscode.agentActivity.prices`.

## Turn Checkpoints

The problem: the third turn of an agent made things worse, and Git has no commit from before it.

A worktree task records the files before and after each turn. Use **Show Changes of This Turn** or **Restore...** on a finished turn in the chat, on a session in Agent Activity, or run **Agents: Undo Last Turn...**. You choose the files and see the result before anything changes. Lines you edited later are kept: a file whose same lines changed is left alone. **Undo Restore...** takes a restore back.

For Claude Code and Codex in a terminal, turn on `rscode.agentCheckpoints.enabled` first.

Limits: a Git repository is needed. Files over 5 MB, Git LFS files and files that look like secrets are left out and named. Two agents that work in one folder cannot be told apart. The checkpoints are Git references that a normal push does not send, but `git push --mirror` does.

## Why This Line

The problem: Git blame names a commit, but not what was asked for.

Put the cursor on a line, or select several, and run **Why This Line?** from the editor's context menu. A card shows the request that led to the line, the agent's explanation, the files changed in that turn and the commit. It says Exact match, Likely or No agent conversation found. **Show Agent Lines** tints the lines that agents wrote.

Example: a check for an empty list looks odd. The card shows the request "Do not fail on an empty invoice", and Copy Resume Command lets you continue that conversation in a terminal.

Limits: Claude Code and Codex only, as long as their logs are on this computer. Edits made through shell commands are not found. The file has to be in a Git repository.

## Commit messages

The problem: the change is ready, and "fix" is all that comes to mind.

Press the sparkle button: next to the message history in the Commit window, next to Commit in the Git window, or in the message field of Source Control. In the Commit window it is also the command **Commit: Generate Commit Message**. An agent reads the diff and writes a message in the style of your last commits. If you typed something first, it takes that as your wish. Press the button again to stop it. Nothing is committed: read the message, change it and commit yourself.

- **What it reads.** Exactly what the commit would take: the checked files and changes of the Commit window, the staged changes of the Git window, and in Source Control the staged changes, or all changes when nothing is staged. With Amend it reads the whole new commit. The Commit window first saves the checked files, as Commit does.
- **Your text is safe.** The message replaces what is in the field, and one Undo brings your text back. The Git window has two fields, so undo in each. If you typed or chose other files while the agent wrote, nothing is replaced: a line shows the suggestion with **Use Message**.
- **Which agent.** `rscode.agents.quickAgent` in Settings names it. Auto takes the agent of your last chat. It needs the agent's own CLI: the one inside of an extension answers in chats only. The same holds for Edit with Agent, Resolve with Agent and Write Summary with Agent.

Before the first message in a project a question says which agent gets the diff. **Don't Ask Again in This Project** remembers the answer for that agent only: when another one would answer, you are asked again.

Limits: about 60 KB of a diff is sent. All files are listed with their numbers, then the smallest patches go first. Hidden files, files that look private, lock files, generated files and binary files go by name only, and a line under the field says how many. Secrets of a known form are masked in added and removed lines alike, but no list of forms is complete, so do not send a diff that holds a secret. Rewording and squashing older commits have no button.

## Merge Conflicts

The problem: two branches changed the same lines, and you have to find out what each of them wanted before you can join them.

Press **Resolve with Agent**. It stands next to Accept Current Change above a conflict in the text editor, in the row of a conflict in the result of the merge editor, in the editor's context menu, and in the menu of a file under Merge Conflicts in the Commit window, which opens the file and asks about all of its conflicts. **Agents: Resolve All Conflicts with Agent** asks about every conflict of the open file, ten at a time, until you press Stop.

Before the first request IsleCode asks "Send the Conflict to Claude Code?", or to the agent you chose in `rscode.agents.quickAgent`. Don't Ask Again in This Project keeps your answer for this project and that agent, also for commit messages.

A card under the conflict says what each side wanted, how the agent joins them and how sure it is, and shows the proposed lines compared with the first side. Nothing in the file changes before you choose:

- **Accept** puts the lines in place of the conflict. Undo takes it back.
- **Edit** does the same and puts the cursor there.
- **Reject** removes the card.
- **Accept All** appears once every proposal was in view. It leaves out those with low confidence.

The same actions are commands for the proposal at the cursor. The file is not saved, staged or marked as resolved. Do that yourself when the result is right.

Example: one branch renamed a function and the other added an argument to it. The card says so and proposes the new name with the argument.

Limits: a conflict you edit loses its card, and an answer that comes later is dropped. Lock files are refused, because the package manager writes them anew, and so are private files, such as `.env` and keys. A secret of a known form in a conflict stays on your computer: the agent sees stars, and the proposal shows your line again. When both sides changed that secret, resolve the conflict by hand. A conflict of more than 60 KB is too large. When one side deleted the file there are no lines to merge. When both sides added it there is no common version, and the card says so. The agent does not run your tests: check the result.

## Pull Request Brief

The problem: an agent wrote a polished description, and nobody can check it.

Run **Compose Pull Request Brief**, or press its button in the title of Review Map. It opens a Markdown document made of facts: what changed, what to read closely, which tests ran on exactly this code or "Not tested on this state of the code.", new packages, migrations, API changes, conflicts and finished plan steps. A pull request template of the repository is filled in. The summary is left for you.

**Write Summary with Agent**, above the place of the summary, asks the agent of `rscode.agents.quickAgent` for one to three sentences and a title. You are asked each time before the text goes. The summary takes the place of the placeholder, the title stands in a comment on the first line, and one Undo takes both back. The agent sees the commits of the branch, not your uncommitted work. The facts below stay as they are, so you can check the summary against them.

Limits: nothing is posted. Copy the text into the pull request yourself. The bounds and the masking are those of [Commit messages](#commit-messages).

## Tools in the editor

### Affected Tests

The problem: the whole suite is slow, and "tests pass" may be about older code.

Run **Affected Tests: Run Affected Tests**, or use its button in the title of Review Map. With the VS Code keymap the key is Cmd+; T, or Ctrl+; T on Linux and Windows. The IDEA keymap has no key for it. It selects the tests that the change can break. The status bar says passed, failed, or outdated once the files change.

Example: after an agent finishes, run it and paste **Affected Tests: Copy Test Evidence** into the pull request.

Limits: the selection follows imports and declared dependencies. It misses dynamic imports and tests that reach the code over HTTP or a database. IsleCode asks before it runs a test tool for the first time in a workspace.

### Migration Safety

The problem: a migration passes on an empty test database and locks a large table in production.

Open an SQL migration. Warnings about locks, table rewrites and data loss appear in the text, and the hover explains the safe way. **Migration Safety: Check New Migrations** checks the files that differ from the default branch.

Example: `CREATE INDEX` on an existing PostgreSQL table gets a warning, because writes wait until the index is built. If that is acceptable, put a comment above the statement: `-- islecode: allow <rule> <reason>`.

Limits: `.sql` files for PostgreSQL, MySQL and MariaDB, with a few rules for any database. SQL inside code of another language is not read.

### CI failures

The problem: a check is red, and the reason is somewhere in a log of ten thousand lines.

Run **CI Status: Show CI Failure**. It reads the log of the failed step, lists the errors and opens the file and line. The errors of the commit you have checked out also appear in Problems. CI Runs, in Source Control, lists the runs.

Example: choose Send to Agent. It attaches a summary to a chat with a question. Values that look like secrets are masked, also in Copy Failure Summary.

Limits: GitHub Actions only, with the GitHub CLI installed and signed in. The log is read when you ask for it.

### Readable Logs

The problem: a JSON log has one useful line in a thousand.

Run **Readable Log: Open as Readable Log** on a file, or open the clipboard or a terminal selection the same way. Each event becomes one line. Filter with Cmd+Alt+L on macOS or Ctrl+Alt+F elsewhere, for example `level>=warn -path:/health`.

Example: **Readable Log: Send to Agent** attaches the events on screen to a chat. It merges repeated events and masks values that look like secrets. **Copy for an Agent** asks for a size and puts the same on the clipboard. Read the text before you send it, because a mask can miss a secret.

Limits: the last 50,000 matching events, or 10,000 while the view follows a file. Compressed files are not read.

### HTTP Requests

The problem: requests for an API live in another application, where neither Git nor an agent sees them.

Run **New HTTP Request**, or open an `.http` or `.rest` file. Press Cmd+Enter, or Ctrl+Enter on Linux and Windows, to send the request under the cursor:

```http
### Create an item
POST http://localhost:8080/items
Content-Type: application/json

{"name": "Lamp"}
```

The response opens beside the file, and you can compare it with the previous one. Put shared values in `http-client.env.json` and secrets in `http-client.private.env.json`, which Git should ignore.

Limits: scripts that handle responses are not run. WebSocket and gRPC are not supported. The workspace has to be trusted.

### Form Designer

The problem: a form is a long file of coordinates or markup, and the tool that draws it runs on another system or in another IDE.

Open a `.dfm`, `.fmx`, `.ui`, `.fxml` or `.form` file and the designer opens. A `.Designer.cs` or `.axaml` file opens as text: choose **Open Form Designer** in its title bar or in the Explorer menu. **New Form...** makes an empty form with its code.

| Toolkit | Files | Code |
|---|---|---|
| C++Builder VCL and FireMonkey | `.dfm`, `.fmx` | `.h`, `.cpp` |
| Qt Widgets | `.ui` | `.h`, `.cpp` |
| JavaFX | `.fxml` | the controller |
| Swing, IntelliJ IDEA's GUI Designer | `.form` | the bound class |
| Windows Forms | `.Designer.cs` | `.cs` |
| Avalonia | `.axaml` | `.axaml.cs` |

- Drag a component from the palette, or click it and then the form. Move and size components with the mouse or the arrow keys, and drop one on a panel to put it inside. In a layout the drop picks a cell or a place in the order.
- Change properties on the right. **Events** makes a handler in the code and goes to it. A double-click on a component does it for its usual event.
- A rename also changes the declaration and the uses in the class's own files.
- Every change is one text edit, so Undo, Git and the text editor work as usual. The rest of the file keeps its formatting.

A component of another vendor is drawn as the nearest standard control, found by its base class in your code or by its name. Choose another under **Draw As** in the properties. Only the picture changes: the file keeps the real component. `rscode.formDesigner.standIns` holds your choices.

Limits: the picture is an estimate, not the toolkit's own drawing. Binary `.dfm` files, NetBeans `.form` files and menu contents are not edited here. A form that inherits another shows only what it adds or changes. Components cannot be added to a Swing panel with JGoodies FormLayout. The designer builds nothing: C++Builder and Windows Forms programs still run only on Windows.

### Secret Guard

The problem: a key gets into a commit, and deleting it later does not remove it from the history.

Added lines that hold a key, a token or a password get a warning. Its quick fixes move the value to `.env`, replace it with a placeholder, or mark it as not a secret. The Commit window, the Git window and the Push dialog ask Secret Guard about exactly what leaves, and show the file and line before they go on. **Secret Guard: Scan Commits Not Pushed** checks earlier commits.

Limits: commits made in a terminal or by an agent are not stopped. Commit messages and binary files are not read. When a check fails, the window says so and the commit goes on.

### Already Exists

The problem: an agent writes a helper that the project already has.

A new function, constant or type that repeats existing code gets a note, for example "Similar to formatPrice in src/lib/money.ts (same code)", also when every name differs. Its quick fixes open both side by side, send a request to use the existing one to a chat or copy it. **Check for Existing Code** checks the whole change. It reads TypeScript, JavaScript, Python, Rust, Go, Swift, Kotlin and Java.

### API Contract

The problem: a small edit of an OpenAPI file breaks every client.

Changes that break clients are marked at their line, for example "Clients that send no "currency" now fail". **API Contract: Compare API with Base** lists all changes and also finds changed descriptions that are not open. A request of the description opens as an `.http` document.

Limits: OpenAPI 3.0 and 3.1 and Swagger 2. GraphQL is not read.

### Translations

The problem: people see `checkout.title` instead of a text.

Keys that no language has, languages that lack a key, and placeholders that differ are marked. Point at a key to see every translation. **Translations: Send to Agent** attaches what is missing to a chat, **Translations: Copy Missing for an Agent** copies it, and **Translations: Paste Translations** checks the answer before it adds anything. It reads JSON, ARB, `.xcstrings`, `.strings`, Android `strings.xml`, `.po` and simple YAML.
