'use strict';
// The CI Runs tree: runs, their jobs, the jobs' steps. A tree, not a webview: the workbench draws it natively, with
// keyboard, context menus and the expanded rows kept across refreshes, and no web process.
const vscode = require('vscode');
const { runDuration, spanDuration, formatAge, STATE_ICON, STATE_LABEL } = require('./model');

const COLORS = { success: 'testing.iconPassed', failure: 'testing.iconFailed', queued: 'testing.iconQueued', cancelled: 'testing.iconSkipped' };

function icon(state) {
	const color = COLORS[state];
	return new vscode.ThemeIcon(STATE_ICON[state], color ? new vscode.ThemeColor(color) : undefined);
}

const join = parts => parts.filter(Boolean).join(' \u00b7 ');

const CAUSE_ICONS = { compile: 'error', test: 'beaker', lint: 'law', warning: 'warning', annotation: 'error', log: 'output' };

const causeIcon = cause => new vscode.ThemeIcon(CAUSE_ICONS[cause.kind], new vscode.ThemeColor(cause.kind === 'warning' ? 'list.warningForeground' : COLORS.failure));

/** `file:line` of a cause as the row shows it: where the line is in the working tree. */
function causePlace(cause) {
	const file = cause.location?.repoPath ?? cause.file?.replace(/^.*[/\\]/, '');
	return file ? `${file.split('/').slice(-2).join('/')}:${cause.location?.line ?? cause.line}` : '';
}

/**
 * The row of a node: `{ type: 'run', run }`, `{ type: 'job', run, job, label }`, `{ type: 'step', run, job, step }` or
 * `{ type: 'cause', run, job, cause, index, label }`.
 */
function treeItem(node, now) {
	const { Collapsed, None } = vscode.TreeItemCollapsibleState;
	if (node.type === 'run') {
		const { run } = node;
		const item = new vscode.TreeItem(run.title || `${run.workflow} #${run.number}`, Collapsed);
		item.id = `run:${run.id}`;
		item.description = join([`${run.workflow} #${run.number}`, run.branch, run.event, run.actor, runDuration(run, now), formatAge(now - run.createdAt)]);
		item.tooltip = [
			`${run.workflow} #${run.number}${run.attempt > 1 ? `, attempt ${run.attempt}` : ''}: ${STATE_LABEL[run.state]}${run.conclusion && run.state !== 'success' ? ` (${run.conclusion})` : ''}`,
			run.title,
			`Branch: ${run.branch}`,
			`Event: ${run.event}`,
			`Commit: ${run.sha.slice(0, 7)}`,
			`Actor: ${run.actor}`,
			`Duration: ${runDuration(run, now)}`,
			`Started: ${formatAge(now - run.createdAt)}`,
		].join('\n');
		item.iconPath = icon(run.state);
		item.contextValue = `run-${run.state}`;
		return item;
	}
	if (node.type === 'job') {
		const { job } = node;
		const item = new vscode.TreeItem(job.name, job.steps.length ? Collapsed : None);
		item.id = `job:${job.id}`;
		item.description = join([STATE_LABEL[job.state], spanDuration(job, now), node.label]);
		item.iconPath = icon(job.state);
		item.contextValue = `job-${job.state}`;
		return item;
	}
	if (node.type === 'cause') {
		const { job, cause } = node;
		const item = new vscode.TreeItem(cause.message, None);
		item.id = `cause:${job.id}:${node.index}`;
		const gone = cause.location?.status === 'gone' ? 'line is gone' : cause.location?.status === 'changed' ? 'line changed' : '';
		item.description = join([causePlace(cause), gone, node.label]);
		// Plain text: the log is not Markdown.
		item.tooltip = [cause.message, causePlace(cause) && `${cause.file}:${cause.line}`, cause.location?.note, node.label].filter(Boolean).join('\n');
		item.iconPath = causeIcon(cause);
		item.contextValue = 'cause';
		item.command = { command: 'rscode.ciStatus.openCause', title: 'Open', arguments: [node] };
		return item;
	}
	if (node.type === 'step') {
		const { job, step } = node;
		const item = new vscode.TreeItem(`${step.number}. ${step.name}`, None);
		item.id = `step:${job.id}:${step.number}`;
		item.description = spanDuration(step, now);
		item.iconPath = icon(step.state);
		item.contextValue = `step-${job.state}`;
		return item;
	}
	const item = new vscode.TreeItem(node.label, None);
	item.iconPath = new vscode.ThemeIcon(node.icon ?? 'info');
	item.contextValue = 'message';
	return item;
}

class RunsProvider {
	/** `failures` explains a failed job: `get(jobId)`, and `analyze(repo, run, job)` when its row is opened. */
	constructor(controller, now = Date.now, failures = undefined) {
		this.failures = failures;
		this.controller = controller;
		this.now = now;
		this.emitter = new vscode.EventEmitter();
		this.onDidChangeTreeData = this.emitter.event;
	}

	refresh() {
		this.emitter.fire(undefined);
	}

	getTreeItem(node) {
		return treeItem(node, this.now());
	}

	async getChildren(node) {
		const controller = this.controller;
		if (!node) {
			if (!controller.repo || controller.problem && !controller.loaded) {
				// The view's message and welcome content say why.
				return [];
			}
			if (!controller.loaded) {
				return [{ type: 'message', label: 'Loading...', icon: 'loading~spin' }];
			}
			if (controller.scope === 'branch' && !controller.branch) {
				return [{ type: 'message', label: 'No branch is checked out (detached HEAD).' }];
			}
			if (!controller.runs.length) {
				return [{ type: 'message', label: controller.scope === 'branch' ? `No workflow runs on ${controller.branch}.` : 'No workflow runs in this repository.' }];
			}
			return controller.runs.map(run => ({ type: 'run', run }));
		}
		if (node.type === 'run') {
			try {
				const jobs = await controller.jobs(node.run);
				return jobs.length ? jobs.map(job => ({ type: 'job', run: node.run, job, label: this.failures?.get(job.id)?.label })) : [{ type: 'message', label: 'No jobs.' }];
			} catch (error) {
				return [{ type: 'message', label: `Could not load the jobs: ${error.message}`, icon: 'warning' }];
			}
		}
		if (node.type === 'job') {
			const steps = node.job.steps.map(step => ({ type: 'step', run: node.run, job: node.job, step }));
			return node.job.state === 'failure' && this.failures ? [...this.causes(node), ...steps] : steps;
		}
		return [];
	}

	/** The causes of a failed job; while its log is read, a row that says so, and a refresh follows. */
	causes({ run, job }) {
		const analysis = this.failures.get(job.id);
		if (!analysis) {
			// The store's onChange redraws; a cancelled read says nothing.
			this.failures.analyze(this.controller.repo, run, job).catch(() => {});
			return [{ type: 'message', label: 'Reading the log...', icon: 'loading~spin' }];
		}
		if (analysis.error) {
			return [{ type: 'message', label: analysis.error, icon: 'warning' }];
		}
		return analysis.causes.map((cause, index) => ({ type: 'cause', run, job, cause, index, label: analysis.label }));
	}
}

module.exports = { RunsProvider, treeItem, causePlace, causeIcon };
