import { beforeAll, expect, test } from 'bun:test';

// As in exec.test.ts: the first child of bun test can go unreported.
beforeAll(async () => {
	const child = require('node:child_process').spawn('/usr/bin/true');
	await Promise.race([new Promise(resolve => child.on('close', resolve)), Bun.sleep(500)]);
});
const { Background, descendants } = require('../lib/background');
const { share } = require('../lib/shared-run');
const { run } = require('../lib/exec');

const priority = (pid: number) => Number(Bun.spawnSync(['/bin/ps', '-o', 'pri=', '-p', String(pid)]).stdout.toString());

test('the processes below one are found at every depth', () => {
	expect(descendants('  1 0\n 10 1\n 11 10\n 12 11\n 13 1\n', 10).sort()).toEqual([11, 12]);
});

test.if(process.platform === 'darwin')('a tool runs in the background with its children until somebody waits', async () => {
	const background = new Background();
	const stop = new AbortController();
	const pids: number[] = [];
	const done = run('/bin/sh', ['-c', 'sleep 0.5; sleep 60 & echo $$ $!; wait'], {
		background, signal: stop.signal, onStdout: (line: string) => pids.push(...line.split(' ').map(Number)),
	});
	try {
		while (!pids.length) await Bun.sleep(20);
		expect(pids.map(priority)).toEqual([4, 4]);
		await background.raise();
		for (const pid of pids) expect(priority(pid)).toBeGreaterThan(4);
	} finally {
		stop.abort();
		await done;
	}
}, 60_000);

/** Runs that end when told to. */
function runs() {
	const started: { signal: AbortSignal; background: any; end: PromiseWithResolvers<string> }[] = [];
	const map = new Map();
	const ask = (options: object = {}) => share(map, 'list', options, (signal: AbortSignal, background: any) => {
		const end = Promise.withResolvers<string>();
		started.push({ signal, background, end });
		return end.promise;
	});
	return { started, ask };
}

test('the same question at the same time runs the tool once, and a later one runs it again', async () => {
	const { started, ask } = runs();
	const both = Promise.all([ask(), ask()]);
	expect(started).toHaveLength(1);
	started[0].end.resolve('schemes');
	expect(await both).toEqual(['schemes', 'schemes']);
	void ask();
	expect(started).toHaveLength(2);
});

test('a caller that gives up leaves the run to the others, and the last one stops it', async () => {
	const { started, ask } = runs();
	const [first, second] = [new AbortController(), new AbortController()];
	const one = ask({ signal: first.signal }), two = ask({ signal: second.signal });
	first.abort();
	await expect(one).rejects.toThrow();
	expect(started[0].signal.aborted).toBe(false);
	second.abort();
	await expect(two).rejects.toThrow();
	expect(started[0].signal.aborted).toBe(true);
	// The stopped run is not for the next caller.
	void ask();
	expect(started).toHaveLength(2);
});

test('a shared run leaves the background with its first caller that waits', async () => {
	const { started, ask } = runs();
	const [quiet, other] = [new Background(), new Background()];
	void ask({ background: quiet });
	void ask({ background: other });
	expect(started[0].background.raised).toBe(false);
	await other.raise();
	expect(started[0].background.raised).toBe(true);
	expect(quiet.raised).toBe(false);
});

test('a failure reaches every caller', async () => {
	const { started, ask } = runs();
	const all = Promise.allSettled([ask(), ask()]);
	started[0].end.reject(new Error('no'));
	expect((await all).map(result => result.status)).toEqual(['rejected', 'rejected']);
});
