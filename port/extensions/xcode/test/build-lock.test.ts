import { expect, test } from 'bun:test';
const { runWhenUnlocked } = require('../lib/build-lock');
const { firstError } = require('../lib/xcodebuild');

const LOCKED = 'error: unable to attach DB: error: accessing build database "/d/build.db": database is locked Possibly there are two concurrent builds running in the same filesystem location.';

/** Answers each attempt from `script`: its lines, then its exit code. */
function tool(script: { lines: string[]; code: number }[]) {
	const state = { attempts: 0 };
	const run = async ({ onStdout }: { onStdout: (line: string) => void }) => {
		const { lines, code } = script[Math.min(state.attempts++, script.length - 1)];
		lines.forEach(onStdout);
		return { code, signal: null, aborted: false };
	};
	return { state, run };
}

test('a build that finds the build database locked runs again until it is free', async () => {
	const { state, run } = tool([{ lines: [LOCKED], code: 65 }, { lines: [LOCKED], code: 65 }, { lines: ['ok'], code: 0 }]);
	const seen: string[] = [];
	let waits = 0, blocked = 0, retries = 0;
	const result = await runWhenUnlocked(run, { onStdout: (line: string) => seen.push(line) }, { delayMs: 1, onWait: () => waits++, onBlocked: () => blocked++, beforeRetry: async () => { retries++; } });
	expect([result.code, state.attempts, waits, blocked, retries]).toEqual([0, 3, 1, 2, 2]);
	expect(seen).toEqual([LOCKED, LOCKED, 'ok']);
});

test('a build that fails for another reason does not run again', async () => {
	const { state, run } = tool([{ lines: ['App.swift:1:1: error: cannot find x'], code: 65 }]);
	expect((await runWhenUnlocked(run, {}, { delayMs: 1 })).code).toBe(65);
	expect(state.attempts).toBe(1);
});

test('a successful build that only prints the words does not run again', async () => {
	const { state, run } = tool([{ lines: ['note: database is locked'], code: 0 }]);
	expect((await runWhenUnlocked(run, {}, { delayMs: 1 })).code).toBe(0);
	expect(state.attempts).toBe(1);
});

test('the wait ends with the limit, and at once when cancelled', async () => {
	const locked = tool([{ lines: [LOCKED], code: 65 }]);
	expect((await runWhenUnlocked(locked.run, {}, { delayMs: 5, limitMs: 30 })).code).toBe(65);
	expect(locked.state.attempts).toBeGreaterThan(1);

	const controller = new AbortController();
	const cancelled = tool([{ lines: [LOCKED], code: 65 }]);
	const started = performance.now();
	const pending = runWhenUnlocked(cancelled.run, { signal: controller.signal }, { delayMs: 60_000, onWait: () => controller.abort() });
	expect(await pending).toMatchObject({ aborted: true });
	expect([cancelled.state.attempts, performance.now() - started < 5000]).toEqual([1, true]);
});

test('the error shown for a failed build is its own, not the lock it waited for', () => {
	expect(firstError([LOCKED, 'App.swift:1:1: error: cannot find x'])).toBe('App.swift:1:1: error: cannot find x');
	expect(firstError([LOCKED])).toBe(LOCKED);
});
