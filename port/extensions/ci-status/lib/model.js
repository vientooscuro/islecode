'use strict';
// Workflow runs and jobs as GitHub's REST API returns them (`gh api .../actions/runs`, `.../runs/<id>/jobs`), reduced to
// what the view shows, and the one state a scope sums up to.

/** The bucket of a run, a job or a step: what its icon and the status bar show. */
function stateOf({ status, conclusion }) {
	if (status === 'in_progress') {
		return 'inProgress';
	}
	if (status !== 'completed') {
		// queued, waiting, requested, pending.
		return 'queued';
	}
	switch (conclusion) {
		case 'success':
		case 'neutral':
		case 'skipped':
			return 'success';
		case 'failure':
		case 'timed_out':
		case 'startup_failure':
		case 'action_required':
			return 'failure';
		default:
			// cancelled, stale, or none.
			return 'cancelled';
	}
}

const time = value => (value ? Date.parse(value) : NaN);

function parseRun(raw) {
	return {
		id: raw.id,
		workflow: raw.name ?? '',
		workflowId: raw.workflow_id ?? raw.name,
		title: raw.display_title ?? raw.head_commit?.message?.split('\n')[0] ?? '',
		number: raw.run_number,
		attempt: raw.run_attempt ?? 1,
		event: raw.event ?? '',
		// The workflow file; GitHub appends `@<ref>` for a reusable one.
		path: (raw.path ?? '').split('@')[0],
		status: raw.status,
		conclusion: raw.conclusion ?? null,
		state: stateOf(raw),
		branch: raw.head_branch ?? '',
		sha: raw.head_sha ?? '',
		url: raw.html_url ?? '',
		actor: typeof raw.actor === 'string' ? raw.actor : (raw.actor?.login ?? ''),
		createdAt: time(raw.created_at),
		updatedAt: time(raw.updated_at),
		startedAt: time(raw.run_started_at ?? raw.created_at),
	};
}

/** `gh api .../actions/runs` with or without the extension's `--jq`: the page object or the trimmed array. */
function parseRuns(json) {
	const data = typeof json === 'string' ? JSON.parse(json) : json;
	const list = Array.isArray(data) ? data : (data?.workflow_runs ?? []);
	return list.map(parseRun).sort((a, b) => b.createdAt - a.createdAt || b.id - a.id);
}

function parseStep(raw) {
	return { number: raw.number, name: raw.name ?? '', status: raw.status, conclusion: raw.conclusion ?? null, state: stateOf(raw), startedAt: time(raw.started_at), completedAt: time(raw.completed_at) };
}

function parseJobs(json) {
	const data = typeof json === 'string' ? JSON.parse(json) : json;
	const list = Array.isArray(data) ? data : (data?.jobs ?? []);
	return list.map(raw => ({
		id: raw.id,
		runId: raw.run_id,
		attempt: raw.run_attempt ?? 1,
		name: raw.name ?? '',
		status: raw.status,
		conclusion: raw.conclusion ?? null,
		state: stateOf(raw),
		url: raw.html_url ?? '',
		startedAt: time(raw.started_at),
		completedAt: time(raw.completed_at),
		steps: (raw.steps ?? []).map(parseStep),
	}));
}

/** The latest run of each workflow: an older failure of a workflow that passed since does not count. */
function latestPerWorkflow(runs) {
	const latest = new Map();
	for (const run of runs) {
		const current = latest.get(run.workflowId);
		if (!current || run.createdAt > current.createdAt) {
			latest.set(run.workflowId, run);
		}
	}
	return [...latest.values()].sort((a, b) => b.createdAt - a.createdAt);
}

// A failure outranks a run still going: it stays until that workflow runs again.
const RANK = ['failure', 'inProgress', 'queued', 'success', 'cancelled'];

/**
 * What a set of runs sums up to: the state of the most important latest run per workflow, that workflow's name, and
 * how many runs are still going. No run is `none`.
 */
function summarize(runs) {
	const latest = latestPerWorkflow(runs);
	const running = runs.filter(run => run.state === 'inProgress' || run.state === 'queued').length;
	for (const state of RANK) {
		const run = latest.find(item => item.state === state);
		if (run) {
			return { state, workflow: run.workflow, run, running, latest };
		}
	}
	return { state: 'none', workflow: '', run: undefined, running: 0, latest };
}

/** The status of the chosen scope: the checked-out branch's runs, or the default branch's with the whole repository's running count. */
function scopeSummary(scope, { runs, branch, defaultBranch, defaultRuns }) {
	if (scope === 'repository') {
		const onDefault = (defaultRuns ?? runs).filter(run => run.branch === defaultBranch);
		const summary = summarize(onDefault);
		const running = runs.filter(run => run.state === 'inProgress' || run.state === 'queued').length;
		return { ...summary, running, branch: defaultBranch };
	}
	return { ...summarize(branch ? runs.filter(run => run.branch === branch) : []), branch };
}

/** Runs of `branch` that were in progress or queued at the last refresh and failed since. */
function newFailures(previous, runs, branch) {
	return runs.filter(run => run.branch === branch && run.state === 'failure' && ['inProgress', 'queued'].includes(previous.get(run.id)));
}

function formatDuration(ms) {
	if (!Number.isFinite(ms) || ms < 0) {
		return '';
	}
	const seconds = Math.round(ms / 1000);
	if (seconds < 60) {
		return `${seconds}s`;
	}
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) {
		return `${minutes}m ${seconds % 60}s`;
	}
	return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

function formatAge(ms) {
	if (!Number.isFinite(ms)) {
		return '';
	}
	const minutes = Math.floor(ms / 60000);
	if (minutes < 1) {
		return 'just now';
	}
	if (minutes < 60) {
		return `${minutes} min ago`;
	}
	const hours = Math.floor(minutes / 60);
	if (hours < 24) {
		return `${hours} h ago`;
	}
	const days = Math.floor(hours / 24);
	return days === 1 ? '1 day ago' : `${days} days ago`;
}

/** A run's time so far, or its whole time once completed. */
function runDuration(run, now) {
	return formatDuration((run.state === 'inProgress' || run.state === 'queued' ? now : run.updatedAt) - run.startedAt);
}

function spanDuration(item, now) {
	if (!Number.isFinite(item.startedAt)) {
		return '';
	}
	return formatDuration((Number.isFinite(item.completedAt) ? item.completedAt : now) - item.startedAt);
}

const STATE_LABEL = { success: 'Passing', failure: 'Failing', inProgress: 'In Progress', queued: 'Queued', cancelled: 'Cancelled', none: 'No Runs' };
const STATE_ICON = { success: 'pass', failure: 'error', inProgress: 'sync~spin', queued: 'clock', cancelled: 'circle-slash', none: 'circle-outline' };

/** The status bar item's text and tooltip for a scope summary. */
function statusText(scope, summary) {
	const icon = `$(${STATE_ICON[summary.state]})`;
	const where = summary.branch ?? '';
	const name = summary.state === 'none' ? STATE_LABEL.none : summary.workflow;
	let text = `${icon} ${where ? `${where}: ` : ''}${name}`;
	if (summary.running > 0 && summary.state !== 'inProgress' && summary.state !== 'queued') {
		text += ` $(sync) ${summary.running}`;
	}
	const scopeName = scope === 'repository' ? `Whole Repository, default branch ${where}` : `Current Branch ${where}`;
	const lines = [`CI: ${STATE_LABEL[summary.state]} (${scopeName})`];
	for (const run of summary.latest ?? []) {
		lines.push(`${STATE_LABEL[run.state]}: ${run.workflow} #${run.number}`);
	}
	if (summary.running > 0) {
		lines.push(`${summary.running} running`);
	}
	return { text, tooltip: lines.join('\n') };
}

module.exports = { stateOf, parseRun, parseRuns, parseJobs, latestPerWorkflow, summarize, scopeSummary, newFailures, formatDuration, formatAge, runDuration, spanDuration, statusText, STATE_LABEL, STATE_ICON };
