import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fakeSpawn, enoent, SIGNED_OUT, RATE_LIMITED, type Answer } from './fake-gh';
const { createGh } = require('../lib/gh');
const { Controller, SCOPE_KEY, REPO_KEY } = require('../lib/controller');

const fixture = (name: string) => readFileSync(join(import.meta.dir, 'fixtures', name), 'utf8');
const ORIGIN = 'remote.origin.url git@github.com:example-org/widgets.git\nremote.origin.fetch +refs/heads/*:refs/remotes/origin/*\n';

function storage(initial: Record<string, unknown> = {}) {
	const values = new Map(Object.entries(initial));
	return { get: (key: string) => values.get(key), update: async (key: string, value: unknown) => void values.set(key, value), values };
}

function setup({ config = ORIGIN, branch = 'feature/login', answer, state = storage() }: { config?: string; branch?: string; answer: (args: string[]) => Answer; state?: any }) {
	const fake = fakeSpawn(answer);
	const failures: any[] = [];
	let changes = 0;
	const controller = new Controller({
		gh: createGh({ spawn: fake.spawn }),
		git: async (args: string[]) => {
			expect(args).toEqual(['config', '--get-regexp', '^remote\\.']);
			if (!config) throw Object.assign(new Error('exit 1'), { code: 1 });
			return config;
		},
		currentBranch: async () => branch,
		storage: state,
		settings: () => ({ hosts: ['github.com'], maxRuns: 20 }),
		onChange: () => changes++,
		onFailure: (run: any) => failures.push(run),
	});
	return { controller, fake, failures, changes: () => changes, state };
}

test('a folder without a GitHub remote does no work: no gh call, nothing to show', async () => {
	for (const config of ['', 'remote.origin.url https://gitlab.com/example-org/widgets.git\n']) {
		const { controller, fake } = setup({ config, answer: () => ({ stdout: '[]' }) });
		expect((await controller.discover()).kind).toBe('none');
		expect(await controller.refresh()).toEqual({ ok: true, inProgress: false });
		expect(fake.calls).toEqual([]);
	}
});

test('the current branch scope asks for that branch\'s runs and reports a run in progress', async () => {
	const { controller, fake } = setup({ answer: () => ({ stdout: fixture('runs-branch.json') }) });
	await controller.discover();
	expect(await controller.refresh()).toEqual({ ok: true, inProgress: true });
	expect(fake.calls.length).toBe(1);
	expect(fake.calls[0].args[1]).toContain('branch=feature%2Flogin');
	expect(controller.summary()).toMatchObject({ state: 'inProgress', workflow: 'CI', branch: 'feature/login' });
});

test('a detached HEAD in the current branch scope asks GitHub nothing', async () => {
	const { controller, fake } = setup({ branch: '', answer: () => ({ stdout: '[]' }) });
	await controller.discover();
	expect(await controller.refresh()).toEqual({ ok: true, inProgress: false });
	expect([fake.calls.length, controller.summary().state]).toEqual([0, 'none']);
});

test('the whole repository scope reads the default branch once and asks for its runs only when the latest have none', async () => {
	let runs = fixture('runs-repository.json');
	const { controller, fake } = setup({
		answer: args => {
			if (args.includes('.default_branch')) return { stdout: 'main\n' };
			return { stdout: args[1].includes('branch=main') ? fixture('runs-default-branch.json') : runs };
		},
		state: storage({ [SCOPE_KEY]: 'repository' }),
	});
	await controller.discover();
	expect(controller.scope).toBe('repository');
	await controller.refresh();
	expect(fake.calls.map(call => call.args[1])).toEqual(['repos/example-org/widgets', 'repos/example-org/widgets/actions/runs?per_page=20&exclude_pull_requests=true']);
	expect(controller.summary()).toMatchObject({ state: 'failure', branch: 'main', running: 2 });
	runs = fixture('runs-branch.json');
	await controller.refresh();
	expect(fake.calls.slice(2).map(call => call.args[1])).toEqual(['repos/example-org/widgets/actions/runs?per_page=20&exclude_pull_requests=true', 'repos/example-org/widgets/actions/runs?per_page=10&exclude_pull_requests=true&branch=main']);
	expect(controller.summary()).toMatchObject({ state: 'success', branch: 'main', running: 1 });
});

test('the scope persists per workspace', async () => {
	const state = storage();
	const { controller } = setup({ answer: () => ({ stdout: '[]' }), state });
	await controller.setScope('repository');
	expect(state.values.get(SCOPE_KEY)).toBe('repository');
	await controller.setScope('nonsense');
	expect(controller.scope).toBe('repository');
	expect(setup({ answer: () => ({}), state }).controller.scope).toBe('repository');
});

test('a run of the current branch that goes from in progress to failure is told once', async () => {
	let runs = fixture('runs-branch.json');
	const { controller, failures } = setup({ answer: () => ({ stdout: runs }) });
	await controller.discover();
	await controller.refresh();
	expect(failures).toEqual([]);
	runs = fixture('runs-branch-failed.json');
	expect(await controller.refresh()).toEqual({ ok: true, inProgress: false });
	expect(failures.map(run => [run.id, run.workflow, run.branch])).toEqual([[9003, 'CI', 'feature/login']]);
	await controller.refresh();
	expect(failures.length).toBe(1);
});

test('a missing gh and a signed-out gh become the view\'s message, a rate limit asks the poller to back off', async () => {
	const cases: [Answer, string, string][] = [
		[{ error: enoent() }, 'missing', 'GitHub CLI (gh) was not found. Install it to see CI runs.'],
		[SIGNED_OUT, 'signedOut', 'GitHub CLI is not signed in. Sign in to see CI runs.'],
		[RATE_LIMITED, 'rateLimited', 'GitHub API rate limit reached. CI runs will refresh later.'],
	];
	for (const [answer, kind, message] of cases) {
		const { controller } = setup({ answer: () => answer });
		await controller.discover();
		expect(await controller.refresh()).toEqual({ ok: false, rateLimited: kind === 'rateLimited' });
		expect(controller.problem).toEqual({ kind, message });
		expect(controller.loaded).toBe(false);
	}
});

test('runs stay on screen after a later error, which clears on the next success', async () => {
	let answer: Answer = { stdout: fixture('runs-branch.json') };
	const { controller } = setup({ answer: () => answer });
	await controller.discover();
	await controller.refresh();
	answer = RATE_LIMITED;
	await controller.refresh();
	expect([controller.loaded, controller.runs.length, controller.problem.kind]).toEqual([true, 3, 'rateLimited']);
	answer = { stdout: fixture('runs-branch.json') };
	await controller.refresh();
	expect(controller.problem).toBeUndefined();
});

test('several GitHub remotes without origin wait for a pick, which persists', async () => {
	const config = 'remote.fork.url https://github.com/someone/widgets.git\nremote.upstream.url https://github.com/example-org/widgets.git\n';
	const { controller, fake, state } = setup({ config, answer: () => ({ stdout: '[]' }) });
	expect((await controller.discover()).kind).toBe('ask');
	expect(controller.candidates().map((repo: any) => repo.remote)).toEqual(['fork', 'upstream']);
	await controller.refresh();
	expect(fake.calls).toEqual([]);
	await controller.pickRepository('example-org/widgets');
	expect(state.values.get(REPO_KEY)).toBe('example-org/widgets');
	expect(controller.repo).toMatchObject({ remote: 'upstream' });
});

test('jobs are asked again only while their run changes', async () => {
	const { controller, fake } = setup({ answer: args => ({ stdout: args[1].includes('/jobs') ? fixture('jobs.json') : fixture('runs-branch.json') }) });
	await controller.discover();
	await controller.refresh();
	const [running, , done] = controller.runs;
	expect((await controller.jobs(done)).map((job: any) => job.name)).toEqual(['build (macos)', 'lint']);
	await controller.jobs(done);
	await controller.jobs(running);
	await controller.jobs(running);
	expect(fake.calls.filter(call => call.args[1].includes('/jobs')).length).toBe(3);
});

test('a new scope drops the runs of the old one until its refresh', async () => {
	const { controller } = setup({ answer: args => ({ stdout: args.includes('.default_branch') ? 'main\n' : fixture('runs-branch.json') }) });
	await controller.discover();
	await controller.refresh();
	expect([controller.loaded, controller.runs.length]).toEqual([true, 3]);
	await controller.setScope('repository');
	expect([controller.loaded, controller.runs.length, controller.summary().state]).toEqual([false, 0, 'none']);
	await controller.refresh();
	expect([controller.loaded, controller.defaultBranch]).toEqual([true, 'main']);
});
