'use strict';
// The failure in the editor: a cause opens its line, the current commit's causes show in Problems, and the summary
// goes to the clipboard or to an agent's chat. lib/failures.js reads the logs.
const vscode = require('vscode');
const { FailureStore } = require('./failures');
const { createLocator } = require('./locate');
const { maskText } = require('./mask');
const { failureSummary } = require('./summary');
const { latestPerWorkflow } = require('./model');
const { causePlace, causeIcon } = require('./view');
const { guarded, plain } = require('../../agent-workspace/lib/notify');

const say = guarded(vscode.window);

const AGENTS = 'islecode.agents.focus';
const MAX_RUNS = 3;
const MAX_JOBS = 5;

/**
 * `head()` resolves the checked-out commit; `ready()` resolves once the runs were asked for; `openLog(node)` opens the
 * full log; `onChange()` redraws after a job was read.
 */
function createExplain({ gh, git, folder, controller, settings, head, ready, openLog, onChange }) {
	const locator = createLocator({ git, folder });
	const failures = new FailureStore({
		gh,
		git,
		locator,
		onChange: () => {
			onChange();
			void sync();
		},
	});
	const problems = vscode.languages.createDiagnosticCollection('CI');
	let shown = '';
	let generation = 0;

	/** Problems of the read jobs that ran the checked-out commit, and of nothing else. */
	async function sync() {
		const mine = ++generation;
		let entries = settings().problems ? failures.all() : [];
		const commit = entries.length ? await head() : undefined;
		if (mine !== generation) {
			return;
		}
		entries = entries.filter(({ run }) => {
			const now = controller.runs.find(item => item.id === run.id);
			// A re-run takes the run's problems with it.
			return run.sha === commit && run.branch === controller.branch && (!now || (now.attempt === run.attempt && now.state !== 'success'));
		});
		const signature = entries.map(({ job }) => job.id).join(' ');
		if (signature === shown) {
			return;
		}
		shown = signature;
		const files = new Map();
		for (const { job, analysis } of entries) {
			for (const cause of analysis.causes) {
				const location = cause.location;
				if (!location?.path || location.status === 'gone') {
					continue;
				}
				const line = location.line - 1;
				const column = Math.max(0, (location.column ?? 1) - 1);
				const diagnostic = new vscode.Diagnostic(new vscode.Range(line, column, line, location.column ? column + 1 : Number.MAX_SAFE_INTEGER), `${cause.message} (${job.name})`, vscode.DiagnosticSeverity.Error);
				diagnostic.source = 'CI';
				const list = files.get(location.path) ?? [];
				list.push(diagnostic);
				files.set(location.path, list);
			}
		}
		problems.clear();
		for (const [file, list] of files) {
			problems.set(vscode.Uri.file(file), list);
		}
	}

	async function openCause(node) {
		if (!node?.cause) {
			return;
		}
		// Located again: the working tree moves on while the row stays.
		const location = await locator.locate(node.cause, node.run.sha).catch(() => ({ status: 'unknown' }));
		if (location.path) {
			const line = location.line - 1;
			const column = Math.max(0, (location.column ?? 1) - 1);
			await vscode.window.showTextDocument(vscode.Uri.file(location.path), { preview: true, selection: new vscode.Range(line, column, line, column) });
			if (location.note) {
				void say.showInformationMessage(location.note);
			}
			return;
		}
		const why = location.note ?? (node.cause.file ? `${node.cause.file} is not a file of this folder.` : 'The log names no file for this error.');
		if ((await say.showInformationMessage(why, 'Open Full Log')) === 'Open Full Log') {
			await openLog(node);
		}
	}

	const failedJobs = async run => (await controller.jobs(run)).filter(job => job.state === 'failure').map(job => ({ run, job }));

	/**
	 * The failed jobs of the branch's latest runs, those of the checked-out commit first of all; a run still going
	 * counts once one of its jobs failed.
	 */
	async function currentFailures() {
		await ready();
		const latest = latestPerWorkflow(controller.runs.filter(run => run.branch === controller.branch)).filter(run => run.state === 'failure' || run.state === 'inProgress');
		const commit = await head();
		const current = latest.filter(run => run.sha === commit);
		for (const runs of [current, latest.filter(run => run.sha !== commit)]) {
			const targets = [];
			for (const run of runs.slice(0, MAX_RUNS)) {
				targets.push(...(await failedJobs(run)));
			}
			if (targets.length) {
				return { targets, stale: runs !== current };
			}
		}
		return { targets: [], stale: false };
	}

	/** Reads the targets' logs under a cancellable progress; undefined when the person cancels. */
	function read(targets) {
		return vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Reading the CI failure', cancellable: true }, async (progress, token) => {
			const results = [];
			for (const { run, job } of targets) {
				if (token.isCancellationRequested) {
					return undefined;
				}
				progress.report({ message: plain(job.name) });
				const listener = token.onCancellationRequested(() => failures.cancel({ jobId: job.id }));
				try {
					results.push({ run, job, analysis: await failures.analyze(controller.repo, run, job) });
				} catch (error) {
					if (token.isCancellationRequested) {
						return undefined;
					}
					throw error;
				} finally {
					listener.dispose();
				}
			}
			return results;
		});
	}

	/** The read jobs of a row (a run, a job or a cause), or of the branch's failure without one. */
	async function resultsFor(node) {
		let targets;
		let stale = false;
		if (node?.job) {
			targets = [{ run: node.run, job: node.job }];
		} else if (node?.run) {
			targets = await failedJobs(node.run);
		} else {
			({ targets, stale } = await currentFailures());
		}
		if (!targets.length) {
			await say.showInformationMessage(controller.problem?.message ?? `No failed run on ${controller.branch ?? 'the checked-out commit'}.`);
			return undefined;
		}
		const results = await read(targets.slice(0, MAX_JOBS));
		return results && { results, stale };
	}

	const failed = async task => {
		try {
			return await task();
		} catch (error) {
			await say.showErrorMessage(error.message);
		}
	};

	function markdown(results) {
		const runs = new Map();
		for (const result of results) {
			const list = runs.get(result.run.id) ?? [];
			list.push(result);
			runs.set(result.run.id, list);
		}
		return maskText([...runs.values()].map(jobs => failureSummary({ repo: controller.repo, run: jobs[0].run, jobs })).join('\n'));
	}

	async function copySummary(node, found) {
		const data = found ?? (await resultsFor(node));
		if (data) {
			await vscode.env.clipboard.writeText(markdown(data.results));
			vscode.window.setStatusBarMessage('Failure summary copied', 4000);
		}
	}

	const hasAgents = async () => (await vscode.commands.getCommands(true)).includes(AGENTS);

	async function sendToAgents(node, found) {
		const data = found ?? (await resultsFor(node));
		if (!data || !(await hasAgents())) {
			return;
		}
		const [{ run, job }] = data.results;
		const more = data.results.length > 1 ? ` and ${data.results.length - 1} more` : '';
		await vscode.commands.executeCommand('_isle.agents.attach', {
			label: `CI: ${run.workflow} #${run.number} · ${job.name}${more}`.slice(0, 120),
			text: markdown(data.results),
			draft: 'Why did this CI run fail? Suggest a fix.',
		});
	}

	async function showFailure() {
		const data = await resultsFor();
		if (!data) {
			return;
		}
		const items = [];
		const separator = label => items.push({ label, kind: vscode.QuickPickItemKind.Separator });
		for (const { run, job, analysis } of data.results) {
			separator(`${run.workflow} #${run.number} \u00b7 ${job.name}`);
			if (analysis.error) {
				items.push({ label: analysis.error, iconPath: new vscode.ThemeIcon('warning'), run: () => openLog({ run, job }) });
			}
			for (const cause of analysis.causes) {
				// A `$(` in a log line would draw an icon.
				const label = cause.message.replace(/\$\(/g, '$\u200b(');
				items.push({ label, iconPath: causeIcon(cause), description: causePlace(cause), detail: analysis.label || undefined, run: () => openCause({ run, job, cause }) });
			}
		}
		separator('Actions');
		if (await hasAgents()) {
			items.push({ label: 'Send to Agent', iconPath: new vscode.ThemeIcon('comment-discussion'), run: () => sendToAgents(undefined, data) });
		}
		items.push({ label: 'Copy Failure Summary', iconPath: new vscode.ThemeIcon('copy'), run: () => copySummary(undefined, data) });
		const first = data.results[0];
		items.push({ label: 'Open Full Log', iconPath: new vscode.ThemeIcon('output'), run: () => openLog({ run: first.run, job: first.job }) });
		const commit = data.stale ? ` (commit ${first.run.sha.slice(0, 7)}, not the checked-out one)` : '';
		const picked = await vscode.window.showQuickPick(items, { placeHolder: `Why ${first.run.workflow} failed${commit}`, matchOnDescription: true });
		await picked?.run?.();
	}

	/** The first cause of a run as far as it was read, for the status bar. */
	function firstCause(runId) {
		const cause = failures.all().find(entry => entry.run.id === runId && entry.analysis.causes.length)?.analysis.causes[0];
		return cause && [cause.message, causePlace(cause)].filter(Boolean).join(' - ');
	}

	return {
		failures,
		sync,
		firstCause,
		openCause: node => failed(() => openCause(node)),
		showFailure: () => failed(showFailure),
		copySummary: node => failed(() => copySummary(node)),
		sendToAgents: node => failed(() => sendToAgents(node)),
		hasAgents,
		dispose() {
			failures.clear();
			problems.dispose();
		},
	};
}

module.exports = { createExplain };
