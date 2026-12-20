import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
const { parseRuns, parseJobs, stateOf, summarize, scopeSummary, newFailures, formatDuration, formatAge, runDuration, statusText } = require('../lib/model');

const fixture = (name: string) => readFileSync(join(import.meta.dir, 'fixtures', name), 'utf8');
const NOW = Date.parse('2026-03-02T10:25:00Z');

test('runs parse from the trimmed gh api output, newest first, with every field the view shows', () => {
	const runs = parseRuns(fixture('runs-branch.json'));
	expect(runs.map((run: any) => run.id)).toEqual([9003, 9002, 9001]);
	expect(runs[2]).toMatchObject({ workflow: 'CI', workflowId: 101, title: 'Start login screen', number: 57, event: 'pull_request', branch: 'feature/login', actor: 'other-dev', state: 'failure', url: 'https://github.com/example-org/widgets/actions/runs/9001' });
	expect(runs[0].state).toBe('inProgress');
	expect(runDuration(runs[2], NOW)).toBe('7m 30s');
	expect(runDuration(runs[0], NOW)).toBe('4m 55s');
});

test('runs parse from the page GitHub sends without --jq: actor object, commit title as fallback', () => {
	const [run] = parseRuns(fixture('runs-page.json'));
	expect(run).toMatchObject({ id: 9201, actor: 'octo-dev', title: 'Fix typo', state: 'cancelled', attempt: 1 });
	const [untitled] = parseRuns({ workflow_runs: [{ id: 1, name: 'CI', head_commit: { message: 'First line\n\nbody' }, status: 'completed', conclusion: 'success' }] });
	expect(untitled.title).toBe('First line');
	expect(parseRuns('{"total_count":0,"workflow_runs":[]}')).toEqual([]);
});

test('jobs parse with their steps, a step that never ran has no duration', () => {
	const jobs = parseJobs(fixture('jobs.json'));
	expect(jobs.map((job: any) => [job.name, job.state, job.steps.length])).toEqual([['build (macos)', 'failure', 3], ['lint', 'success', 0]]);
	expect(jobs[0].steps.map((step: any) => step.state)).toEqual(['success', 'failure', 'success']);
	expect(Number.isNaN(jobs[0].steps[2].startedAt)).toBe(true);
});

test('status and conclusion fall into the buckets of the status bar', () => {
	const cases: [string, string | null, string][] = [
		['in_progress', null, 'inProgress'],
		['queued', null, 'queued'],
		['waiting', null, 'queued'],
		['pending', null, 'queued'],
		['completed', 'success', 'success'],
		['completed', 'skipped', 'success'],
		['completed', 'neutral', 'success'],
		['completed', 'failure', 'failure'],
		['completed', 'timed_out', 'failure'],
		['completed', 'startup_failure', 'failure'],
		['completed', 'action_required', 'failure'],
		['completed', 'cancelled', 'cancelled'],
		['completed', 'stale', 'cancelled'],
	];
	expect(cases.map(([status, conclusion]) => stateOf({ status, conclusion }))).toEqual(cases.map(item => item[2]));
});

test('the current branch sums up to its most important latest run per workflow', () => {
	const runs = parseRuns(fixture('runs-branch.json'));
	// CI #58 is in progress and replaces the failed #57: the branch is in progress, not failing.
	const summary = scopeSummary('branch', { runs, branch: 'feature/login' });
	expect([summary.state, summary.workflow, summary.running, summary.branch]).toEqual(['inProgress', 'CI', 1, 'feature/login']);
	expect(summary.latest.map((run: any) => run.id)).toEqual([9003, 9002]);
	const failed = scopeSummary('branch', { runs: parseRuns(fixture('runs-branch-failed.json')), branch: 'feature/login' });
	expect([failed.state, failed.workflow, failed.running]).toEqual(['failure', 'CI', 0]);
	expect(scopeSummary('branch', { runs, branch: 'other' }).state).toBe('none');
	expect(scopeSummary('branch', { runs, branch: undefined }).state).toBe('none');
});

test('the whole repository sums up the default branch and counts the runs going on every branch', () => {
	const runs = parseRuns(fixture('runs-repository.json'));
	const summary = scopeSummary('repository', { runs, defaultBranch: 'main' });
	expect([summary.state, summary.workflow, summary.running, summary.branch]).toEqual(['failure', 'CI', 2, 'main']);
	const defaultRuns = parseRuns(fixture('runs-default-branch.json'));
	const fromSecondCall = scopeSummary('repository', { runs: parseRuns(fixture('runs-branch.json')), defaultBranch: 'main', defaultRuns });
	expect([fromSecondCall.state, fromSecondCall.running]).toEqual(['success', 1]);
});

test('a failure outranks a run in progress, and only cancelled runs sum up to cancelled', () => {
	const run = (id: number, workflow_id: number, status: string, conclusion: string | null) => ({ id, name: `W${workflow_id}`, workflow_id, status, conclusion, head_branch: 'b', created_at: `2026-01-0${id}T00:00:00Z` });
	expect(summarize(parseRuns([run(1, 1, 'completed', 'failure'), run(2, 2, 'in_progress', null)])).state).toBe('failure');
	expect(summarize(parseRuns([run(1, 1, 'completed', 'cancelled')])).state).toBe('cancelled');
	expect(summarize(parseRuns([run(1, 1, 'completed', 'cancelled'), run(2, 2, 'completed', 'success')])).state).toBe('success');
	expect(summarize([]).state).toBe('none');
});

test('a run of the current branch that was in progress and failed is a new failure, once', () => {
	const before = parseRuns(fixture('runs-branch.json'));
	const after = parseRuns(fixture('runs-branch-failed.json'));
	const previous = new Map(before.map((run: any) => [run.id, run.state]));
	expect(newFailures(previous, after, 'feature/login').map((run: any) => run.id)).toEqual([9003]);
	// 9001 failed before this refresh, a first refresh knows nothing, another branch does not count.
	expect(newFailures(new Map(after.map((run: any) => [run.id, run.state])), after, 'feature/login')).toEqual([]);
	expect(newFailures(new Map(), after, 'feature/login')).toEqual([]);
	expect(newFailures(previous, after, 'main')).toEqual([]);
});

test('the status bar text names the state, the branch and the workflow', () => {
	const runs = parseRuns(fixture('runs-branch-failed.json'));
	expect(statusText('branch', scopeSummary('branch', { runs, branch: 'feature/login' })).text).toBe('$(error) feature/login: CI');
	const repository = statusText('repository', scopeSummary('repository', { runs: parseRuns(fixture('runs-repository.json')), defaultBranch: 'main' }));
	expect(repository.text).toBe('$(error) main: CI $(sync) 2');
	expect(repository.tooltip.split('\n')).toEqual(['CI: Failing (Whole Repository, default branch main)', 'Passing: Lint #30', 'Failing: CI #56', '2 running']);
	expect(statusText('branch', scopeSummary('branch', { runs: [], branch: 'x' })).text).toBe('$(circle-outline) x: No Runs');
	expect(statusText('branch', scopeSummary('branch', { runs: parseRuns(fixture('runs-branch.json')), branch: 'feature/login' })).text).toBe('$(sync~spin) feature/login: CI');
});

test('durations and ages read short', () => {
	expect([formatDuration(4000), formatDuration(90_000), formatDuration(3_725_000), formatDuration(-1), formatDuration(NaN)]).toEqual(['4s', '1m 30s', '1h 2m', '', '']);
	expect([formatAge(10_000), formatAge(5 * 60_000), formatAge(3 * 3600_000), formatAge(26 * 3600_000), formatAge(50 * 3600_000)]).toEqual(['just now', '5 min ago', '3 h ago', '1 day ago', '2 days ago']);
});
