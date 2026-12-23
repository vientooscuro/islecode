# CI Status

The GitHub Actions runs of the workspace's repository: a status bar item with the state of the chosen scope, the CI Runs view under Source Control with each run's jobs and steps, why a failed job failed, job and run logs in read-only editors, Re-run Failed Jobs and Cancel Run. GitHub is reached only through the GitHub CLI (`gh`), which keeps the token: the extension never reads, logs or stores one.

## Scope

- Current Branch: the runs of the checked-out branch, from the built-in git extension's API (`vscode.git`), else `git rev-parse --abbrev-ref HEAD`. A detached HEAD has no branch runs.
- Whole Repository: the latest runs of every branch. The status bar shows the default branch (does it build?) and how many runs are going anywhere. A second call for the default branch's runs is made only when none is among the latest.

The choice is kept per workspace (`workspaceState`). The view's title buttons and CI Status: Select Scope switch it.

The state of a scope is that of the latest run of each workflow, the most important first: Failing, In Progress, Queued, Passing, Cancelled, else No Runs. An old failure of a workflow that passed since does not count, and a cancelled run does not fail the branch.

## Why It Failed

Expanding a failed job in the view, or CI Status: Show CI Failure (also on the failure notification), reads that job's log and shows one to five causes: the message and `file:line`. A click opens the file at the line, carried from the run's commit to the working tree through `git diff`, and says so when the line changed, is gone, or the commit is not in this clone. Only files inside the workspace folder are opened.

- Recognized: rustc, cargo and clippy (and tools printing the same `-->` form, such as ruff), Rust panics and nextest, tsc and tstyche, gcc, clang, swiftc, javac, Maven, kotlinc, go build, go test and golangci-lint, eslint, ruff, flake8, mypy, pytest, jest, vitest, XCTest, Swift Testing, Gradle and Surefire JUnit reports, and `##[error]` annotations. Without any of these, the last meaningful line before the exit, with progress, retries and group markers left out. Warnings are causes only when there is no error.
- A row says "also fails on main" when the same job fails in the latest finished run of the default branch, "passed on rerun" or "passed on this commit" when the workflow's last 30 runs show the job likely flaky, and "new, passes on main" otherwise. A job is matched by its name, not by the error.
- The causes of the checked-out commit show in Problems as `CI` (`rscode.ciStatus.problems`), and go when the branch or commit moves on or the run is re-run. The status bar tooltip names the first cause once the failure was read.
- Copy Failure Summary writes Markdown with the job, step, errors, links to the files at the commit and, when the workflow step's `run:` is plain (no expressions, secrets or default working directory), the command to reproduce it. Send to Agent attaches the same to a chat with a question, and sends nothing. Both leave out secrets of a known form (`lib/mask.js`), a net under what GitHub masks already.
- The log is streamed through `gh api` and never written to disk or to an output channel; only the found lines and a short tail stay in memory. Closing the job's row, or cancelling the notification, stops the download.

## Repository

The repository comes from `git config --get-regexp ^remote\.`: a repository the user picked with CI Status: Select Repository, then the remote `gh repo set-default` marked (gh writes `remote.<name>.gh-resolved`), then `origin`, then the only remote on GitHub; with several and none of these, the view and the status bar ask for a pick. GitHub Enterprise Server hosts are read when listed in `rscode.ciStatus.enterpriseHosts`. A folder with no remote on GitHub gets no view, no status item and no polling.

## Cost

- Polling runs only while the window is focused and the CI Runs view or the status bar item shows: every `rscode.ciStatus.pollIntervalInProgress` seconds (30) while a run is queued or going, every `rscode.ciStatus.pollIntervalIdle` seconds (120) otherwise. Errors back off from 30 s, doubling to 15 minutes; a rate limit (HTTP 403 or 429) waits at least 10 minutes. A branch switch, a scope change or Refresh asks at once; refreshes asked while one runs coalesce into one.
- `gh api` answers only the fields the view reads (`--jq`) and leaves out the pull request lists. Jobs are asked when a run is expanded, again only while the run changes.
- Logs stream into the document, which updates at most every 400 ms, and stop at `rscode.ciStatus.logMaxSizeMB` (10) at a line end with a note. Closing the document stops the download and frees the text. No synchronous I/O: git and gh run as child processes.

## Settings

| Setting | Default | |
|---|---|---|
| `rscode.ciStatus.statusBar` | `true` | Show the state in the status bar |
| `rscode.ciStatus.pollIntervalInProgress` | `30` | Seconds between refreshes while a run is going |
| `rscode.ciStatus.pollIntervalIdle` | `120` | Seconds between refreshes otherwise |
| `rscode.ciStatus.maxRuns` | `20` | Runs listed |
| `rscode.ciStatus.logMaxSizeMB` | `10` | The size cap of a log document |
| `rscode.ciStatus.notifyOnFailure` | `true` | Notify when a run of the current branch that was in progress fails |
| `rscode.ciStatus.problems` | `true` | List the errors of the checked-out commit's failed run in Problems |
| `rscode.ciStatus.enterpriseHosts` | `[]` | GitHub Enterprise Server hosts |
| `rscode.ciStatus.ghPath` | `""` | The gh program (machine setting) |

## Design notes

Read before writing it, as AGENTS.md asks:

- GitHub's own GitHub Actions extension (`github/vscode-github-actions`, `src/treeViews/currentBranch.ts`, `src/store/store.ts`, `src/logs/fileProvider.ts`, `src/treeViews/icons.ts`): tree views (Current Branch, Workflows) in their own container, Octokit with the token of VS Code's GitHub authentication, a `setInterval` per run that polls it a fixed number of times, and a job log downloaded whole into a `TextDocumentContentProvider` document. Taken: the tree of runs, jobs and steps, the status-to-icon mapping, a content provider for logs. Not taken: the authentication provider (gh keeps the token and works for GitHub Enterprise too), the per-run timers (one poller for the view, paused when nothing shows), the unbounded log.
- The GitHub CLI (`cli/cli`, `pkg/cmd/run/watch/watch.go`, `pkg/cmd/run/view/view.go`): `gh run watch` re-fetches the run every 3 s while it is going; `gh run view --log` downloads the run's log archive once into a cache and prints `<job>\t<step>\t<line>`, refusing a run still in progress. Taken: gh as the client for logs, re-run and cancel, its log format (parsed into a header per step, without timestamps, colors and group markers), its in-progress message shown in the document. Not taken: the 3 s interval, too costly for an editor that stays open all day.
- The editor's own Pull Requests view (`native/crates/app/src/pull_requests.rs`): one GraphQL query with the token of `gh auth token`, the check rollup of a pull request's last commit, remotes ordered `upstream`, `origin`, then the rest. Taken: gh as the source of credentials. Not taken: reading the token in the extension (gh calls GitHub itself), and `upstream` first: CI Status follows `gh repo set-default`, which is what `gh run` itself uses.

The view is a tree, not a webview: the workbench draws it natively with keyboard, context menus and the expanded rows kept across refreshes, at no web process and no HTML to keep in memory. It sits under Source Control, next to the branch it reports on, so it needs no activity bar container of its own.

`gh run list --json` has no actor field (gh 2.106), so runs and jobs come from `gh api` (the REST endpoints `gh run` itself calls); logs, re-run and cancel use `gh run`.

## Tests

`bun test port/extensions/ci-status`: recorded `gh` output with made-up repositories and runs in `test/fixtures`, a fake `spawn` for gh, fake timers for the poller, an end-to-end run of the extension against a fake `vscode`, real git in a scratch repository and a gh script, synthetic logs per tool, line mapping in real git, and the failure flow over a local fake GitHub API (403, 404, 410, a 100 MB log, ETags).
