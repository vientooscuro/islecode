import { expect, test } from 'bun:test';
const { Poller, nextDelay, MAX_BACKOFF_MS, RATE_LIMIT_MS } = require('../lib/poller');

/** Timers on a clock that moves only when the test says. */
class FakeClock {
	time = 0;
	next = 1;
	timers = new Map<number, { at: number; fn: () => void }>();
	setTimeout = (fn: () => void, ms: number) => (this.timers.set(this.next, { at: this.time + ms, fn }), this.next++);
	clearTimeout = (id: number) => void this.timers.delete(id);
	now = () => this.time;
	/** The delay of the one pending timer. */
	pending() {
		const list = [...this.timers.values()];
		return list.length === 1 ? list[0].at - this.time : list.length;
	}
	async advance(ms: number) {
		const end = this.time + ms;
		for (;;) {
			const due = [...this.timers.entries()].filter(([, timer]) => timer.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
			if (!due) break;
			this.timers.delete(due[0]);
			this.time = due[1].at;
			due[1].fn();
			await flush();
		}
		this.time = end;
	}
}
const flush = () => new Promise(resolve => setTimeout(resolve, 0));
const intervals = () => ({ activeMs: 30_000, idleMs: 120_000 });

function setup(results: any[]) {
	const clock = new FakeClock();
	let calls = 0;
	const poller = new Poller({ refresh: async () => results[Math.min(calls++, results.length - 1)], intervals, timers: clock, now: clock.now });
	return { clock, poller, calls: () => calls };
}

test('a run in progress is asked about every 30 s, otherwise every 120 s', async () => {
	const { clock, poller, calls } = setup([{ ok: true, inProgress: true }, { ok: true, inProgress: false }]);
	poller.setActive(true);
	await flush();
	expect([calls(), clock.pending()]).toEqual([1, 30_000]);
	await clock.advance(30_000);
	expect([calls(), clock.pending()]).toEqual([2, 120_000]);
	await clock.advance(119_999);
	expect(calls()).toBe(2);
	await clock.advance(1);
	expect(calls()).toBe(3);
});

test('errors back off by doubling from 30 s up to 15 min, and a success resets it', async () => {
	const failures = Array.from({ length: 8 }, () => ({ ok: false }));
	const { clock, poller } = setup([...failures, { ok: true, inProgress: false }]);
	poller.setActive(true);
	await flush();
	const delays = [];
	for (let i = 0; i < 8; i++) {
		delays.push(clock.pending());
		await clock.advance(clock.pending() as number);
	}
	expect(delays).toEqual([30_000, 60_000, 120_000, 240_000, 480_000, MAX_BACKOFF_MS, MAX_BACKOFF_MS, MAX_BACKOFF_MS]);
	expect(clock.pending()).toBe(120_000);
});

test('a rate limit waits at least 10 minutes, and a refresh asked meanwhile does not repeat it', async () => {
	expect(nextDelay({ ok: false, rateLimited: true }, 1, intervals())).toBe(RATE_LIMIT_MS);
	expect(nextDelay({ ok: false, rateLimited: true }, 7, intervals())).toBe(MAX_BACKOFF_MS);
	let release: (value: any) => void = () => {};
	const clock = new FakeClock();
	let calls = 0;
	const poller = new Poller({ refresh: () => (calls++, new Promise(resolve => (release = resolve))), intervals, timers: clock, now: clock.now });
	poller.setActive(true);
	void poller.refreshNow();
	release({ ok: false, rateLimited: true });
	await flush();
	expect([calls, clock.pending()]).toEqual([1, RATE_LIMIT_MS]);
});

test('nothing is asked while inactive; coming back refreshes at once when due, else waits the rest', async () => {
	const { clock, poller, calls } = setup([{ ok: true, inProgress: false }]);
	await clock.advance(600_000);
	expect(calls()).toBe(0);
	poller.setActive(true);
	await flush();
	expect(calls()).toBe(1);
	await clock.advance(50_000);
	poller.setActive(false);
	expect(clock.pending()).toBe(0);
	await clock.advance(30_000);
	poller.setActive(true);
	// 80 s of 120 s passed.
	expect([calls(), clock.pending()]).toEqual([1, 40_000]);
	poller.setActive(false);
	await clock.advance(500_000);
	expect(calls()).toBe(1);
	poller.setActive(true);
	await flush();
	expect(calls()).toBe(2);
});

test('refreshes asked while one runs coalesce into one more', async () => {
	const clock = new FakeClock();
	let calls = 0;
	const releases: ((value: any) => void)[] = [];
	const poller = new Poller({ refresh: () => (calls++, new Promise(resolve => releases.push(resolve))), intervals, timers: clock, now: clock.now });
	void poller.refreshNow();
	void poller.refreshNow();
	void poller.refreshNow();
	expect(calls).toBe(1);
	releases[0]({ ok: true });
	await flush();
	expect(calls).toBe(2);
	releases[1]({ ok: true });
	await flush();
	expect(calls).toBe(2);
	// Inactive: no timer after a manual refresh.
	expect(clock.pending()).toBe(0);
});

test('new intervals from the settings apply to the wait already running', async () => {
	let settings = intervals();
	const clock = new FakeClock();
	const poller = new Poller({ refresh: async () => ({ ok: true, inProgress: false }), intervals: () => settings, timers: clock, now: clock.now });
	poller.setActive(true);
	await flush();
	await clock.advance(20_000);
	settings = { activeMs: 30_000, idleMs: 60_000 };
	poller.reschedule();
	expect(clock.pending()).toBe(40_000);
	poller.dispose();
	expect(clock.pending()).toBe(0);
});
