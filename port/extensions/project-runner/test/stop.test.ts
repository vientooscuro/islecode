import { expect, test } from 'bun:test';
import { disk, editor, settle } from './fake';

const { createRunner } = require('../lib/runner');

const script = '{"scripts":{"build":"x","start":"y"}}';

function fixture(files: Record<string, string> = { '/w/package.json': script }, fs = disk(files)) {
	const host = editor();
	const runner = createRunner(host.vscode, host.context, { fs, platform: 'linux', which: async (command: string) => command, capture: async () => '' });
	return { ...host, runner };
}

const two = { '/w/a/package.json': script, '/w/b/package.json': script };
const starts = (f: ReturnType<typeof fixture>) => {
	const run = new AbortController();
	return {
		build: () => f.runner.build(),
		debug: () => f.runner.resolve(undefined, {}),
		noDebug: () => f.runner.resolve(undefined, { noDebug: true }),
		run: () => f.runner.run({}, run, () => {}).then(() => 'ran', (error: Error) => error.name),
	};
};
const answers = { build: false, debug: undefined, noDebug: undefined, run: 'AbortError' };

for (const how of ['build', 'debug', 'noDebug', 'run'] as const) {
	test(`Stop closes the project question of ${how} and nothing starts`, async () => {
		const f = fixture(two);
		f.state.holdPick = true;
		const result = starts(f)[how]();
		await settle();
		expect(f.state.picks.length).toBe(1);
		f.runner.stop();
		expect(await result).toBe(answers[how] as any);
		await settle();
		expect([f.state.ran, f.state.errors, f.state.keys.at(-1)]).toEqual([[], [], false]);
	});

	test(`Stop right after ${how} starts cancels it`, async () => {
		const f = fixture();
		const result = starts(f)[how]();
		f.runner.stop();
		expect(await result).toBe(answers[how] as any);
		await settle();
		expect([f.state.ran, f.state.errors]).toEqual([[], []]);
	});
}

test('Stop does not wait for the files to be saved', async () => {
	for (const how of ['build', 'debug', 'run'] as const) {
		const f = fixture();
		f.state.holdSave = true;
		const result = starts(f)[how]();
		await settle();
		f.runner.stop();
		expect(await result).toBe(answers[how] as any);
		expect(f.state.ran).toEqual([]);
	}
});

test('a Run waits for the program of the last one to end before it builds', async () => {
	const f = fixture();
	f.state.exit = ran => ran.action === 'run' ? 'hold' : 0;
	const first = new AbortController();
	const old = f.runner.run({}, first, () => {}).catch((error: Error) => error.name);
	await settle();
	// A program that is slow to die.
	const program = f.state.running[0];
	const terminate = program.terminate;
	program.terminate = () => {};
	first.abort();
	const cancelledRun = new AbortController();
	const second = f.runner.run({}, cancelledRun, () => {}).catch((error: Error) => error.name);
	await settle();
	f.runner.stop();
	expect(await second).toBe('AbortError');
	const third = f.runner.run({}, new AbortController(), () => {});
	await settle();
	expect(f.state.ran.map(ran => ran.action)).toEqual(['build', 'run']);
	terminate();
	await settle();
	expect(await old).toBe('AbortError');
	expect(f.state.ran.map(ran => ran.action)).toEqual(['build', 'run', 'build', 'run']);
	f.finish();
	expect(await third).toBe(0);
});

test('tasks left by an earlier extension host end before the same one starts', async () => {
	const f = fixture();
	const left = (action: string, dir: string) => {
		const execution: any = { task: { definition: { type: 'rscode-project', action, dir, step: 'npm' } }, stopped: false };
		execution.terminate = () => (execution.stopped = true);
		f.state.running.push(execution);
		return execution;
	};
	const build = left('build', '/w');
	const other = left('build', '/elsewhere');
	const result = f.runner.build();
	await settle();
	expect([build.stopped, other.stopped, f.state.ran.length]).toEqual([true, false, 0]);
	f.finish();
	expect(await result).toBe(true);
	expect(f.state.ran.length).toBe(1);
	// Still cancellable while the leftover does not end.
	const stuck = left('build', '/w');
	const second = f.runner.build();
	await settle();
	f.runner.stop();
	expect(await second).toBe(false);
	expect([stuck.stopped, f.state.ran.length]).toEqual([true, 1]);
});
