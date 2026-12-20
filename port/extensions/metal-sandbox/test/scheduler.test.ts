import { expect, test } from 'bun:test';
const { RunScheduler } = require('../lib/scheduler');

function recorder() {
	const runs: { reasons: string[]; signal: AbortSignal }[] = [];
	const release: (() => void)[] = [];
	const run = (signal: AbortSignal, reasons: Set<string>) => {
		runs.push({ reasons: [...reasons], signal });
		return new Promise<void>(resolve => {
			release.push(resolve);
			signal.addEventListener('abort', () => resolve());
		});
	};
	return { runs, release, run };
}

test('requests within the delay merge into one run with every reason', async () => {
	const { runs, run } = recorder();
	const scheduler = new RunScheduler({ run, delay: 30 });
	scheduler.request('source');
	await Bun.sleep(10);
	scheduler.request('values');
	scheduler.request('values');
	await Bun.sleep(15);
	expect(runs).toHaveLength(0);
	await Bun.sleep(40);
	expect(runs).toHaveLength(1);
	expect(runs[0].reasons.sort()).toEqual(['source', 'values']);
	scheduler.dispose();
});

test('a newer run aborts the one in flight', async () => {
	const { runs, run } = recorder();
	const scheduler = new RunScheduler({ run, delay: 5 });
	scheduler.request('source', 0);
	await Bun.sleep(10);
	expect(runs).toHaveLength(1);
	scheduler.request('values', 0);
	await Bun.sleep(10);
	expect(runs).toHaveLength(2);
	expect(runs[0].signal.aborted).toBe(true);
	expect(runs[1].signal.aborted).toBe(false);
	scheduler.dispose();
	expect(runs[1].signal.aborted).toBe(true);
});

test('while hidden nothing runs; showing the panel runs what was asked, once', async () => {
	const { runs, run } = recorder();
	const scheduler = new RunScheduler({ run, delay: 5 });
	scheduler.setActive(false);
	scheduler.request('source');
	scheduler.request('values');
	await Bun.sleep(30);
	expect(runs).toHaveLength(0);
	scheduler.setActive(true);
	await Bun.sleep(10);
	expect(runs).toHaveLength(1);
	expect(runs[0].reasons.sort()).toEqual(['source', 'values']);
	scheduler.setActive(false);
	scheduler.setActive(true);
	await Bun.sleep(10);
	expect(runs).toHaveLength(1);
	scheduler.dispose();
});

test('a failing run does not stop the next one', async () => {
	let count = 0;
	const scheduler = new RunScheduler({ run: async () => { count++; throw new Error('boom'); }, delay: 0 });
	scheduler.request('a');
	await Bun.sleep(5);
	scheduler.request('b');
	await Bun.sleep(5);
	expect(count).toBe(2);
	scheduler.dispose();
	scheduler.request('c');
	await Bun.sleep(5);
	expect(count).toBe(2);
});
