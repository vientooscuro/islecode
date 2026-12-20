import { expect, test } from 'bun:test';

const { Batcher } = require('../lib/batcher');
const { AppLogModel, CHUNK } = require('../lib/model');
const manifest = require('../package.json');
const defaults = manifest.contributes.configuration.properties['rscode.appLog.eventPatterns'].default;

function fakeTimers() {
	const timers = new Map<number, () => void>();
	let next = 0;
	return {
		setTimer: (fn: () => void) => (timers.set(++next, fn), next),
		clearTimer: (id: number) => void timers.delete(id),
		get count() { return timers.size; },
		fire() {
			const due = [...timers.values()];
			timers.clear();
			due.forEach(fn => fn());
		},
	};
}

test('the batcher sends what arrived within one interval as one batch, and nothing while inactive', () => {
	const timers = fakeTimers();
	const batches: [number[], number][] = [];
	const batcher = new Batcher((records: number[], dropped: number) => batches.push([records, dropped]), { intervalMs: 100, ...timers });
	batcher.add(1);
	expect(timers.count).toBe(0);
	batcher.setActive(true);
	for (let index = 2; index <= 5; index++) batcher.add(index);
	expect([timers.count, batches.length]).toEqual([1, 0]);
	timers.fire();
	expect(batches).toEqual([[[2, 3, 4, 5], 0]]);
	timers.fire();
	expect(batches).toHaveLength(1);
	batcher.add(6);
	batcher.setActive(false);
	expect(timers.count).toBe(0);
	timers.fire();
	expect(batches).toHaveLength(1);
});

test('a batch larger than the page keeps sends the newest lines and the number skipped', () => {
	const timers = fakeTimers();
	const batches: [number[], number][] = [];
	const batcher = new Batcher((records: number[], dropped: number) => batches.push([records, dropped]), { limit: 3, ...timers });
	batcher.setActive(true);
	for (let index = 1; index <= 10; index++) batcher.add(index);
	timers.fire();
	expect(batches).toEqual([[[8, 9, 10], 7]]);
	expect(batcher.pending.length).toBe(0);
});

function harness(options: any = {}) {
	const posted: any[] = [];
	const deferred: (() => void)[] = [];
	const timers = fakeTimers();
	let time = 1000;
	const model = new AppLogModel({
		maxLines: 5, patterns: defaults, post: (message: any) => posted.push(message), now: () => ++time,
		defer: (fn: () => void) => deferred.push(fn), batch: timers, state: () => ({ filters: { mode: 'events' } }), ...options,
	});
	const drain = () => {
		while (deferred.length) deferred.shift()!();
	};
	return { model, posted, deferred, timers, drain };
}

test('while the view is hidden a line is only buffered: no classification, no timer, no message', () => {
	const { model, posted, timers } = harness();
	const record = model.ingest('run', 'stdout', '[Analytics] tap');
	expect(record.event).toBeUndefined();
	expect([posted.length, timers.count]).toEqual([0, 0]);
	expect(model.ring.size).toBe(1);
});

test('showing the view sends the kept lines classified, with the saved filters, then live batches', () => {
	const { model, posted, timers } = harness();
	for (let index = 1; index <= 7; index++) model.ingest('debug', 'stdout', index % 2 ? `[Analytics] e${index}` : `plain ${index}`);
	model.setVisible(true);
	expect(posted).toHaveLength(1);
	const [reset] = posted;
	expect([reset.type, reset.maxLines, reset.paused, reset.filters]).toEqual(['reset', 5, false, { mode: 'events' }]);
	expect(reset.records.map((record: any) => [record.seq, record.event])).toEqual([[3, 'e3'], [4, null], [5, 'e5'], [6, null], [7, 'e7']]);
	model.ingest('stream', 'stderr', 'late');
	model.ingest('stream', 'stdout', '{"event":"json_one"}');
	expect(posted).toHaveLength(1);
	timers.fire();
	expect(posted[1].type).toBe('append');
	expect(posted[1].records.map((record: any) => [record.source, record.stream, record.event])).toEqual([['stream', 'stderr', null], ['stream', 'stdout', 'json_one']]);
	model.setVisible(false);
	model.ingest('run', 'stdout', 'hidden again');
	expect([timers.count, posted.length]).toEqual([0, 2]);
});

test('a full buffer reaches the page in chunks, and lines that arrive meanwhile follow in order', () => {
	const { model, posted, deferred, timers, drain } = harness({ maxLines: CHUNK * 2 + 10 });
	for (let index = 0; index < CHUNK * 2 + 10; index++) model.ingest('run', 'stdout', `line ${index}`);
	model.setVisible(true);
	expect([posted.length, posted[0].records.length, deferred.length]).toEqual([1, CHUNK, 1]);
	model.ingest('run', 'stdout', 'meanwhile');
	expect(timers.count).toBe(0);
	drain();
	const seqs = posted.flatMap(message => message.records.map((record: any) => record.seq));
	expect(seqs).toEqual(Array.from({ length: CHUNK * 2 + 11 }, (_, index) => index + 1));
	expect(posted.at(-1).records.at(-1).text).toBe('meanwhile');
	model.ingest('run', 'stdout', 'live');
	timers.fire();
	expect(posted.at(-1).records.map((record: any) => record.text)).toEqual(['live']);
});

test('a newer snapshot cancels the chunks of an older one', () => {
	const { model, posted, deferred, drain } = harness({ maxLines: CHUNK * 3 });
	for (let index = 0; index < CHUNK * 3; index++) model.ingest('run', 'stdout', 'x');
	model.setVisible(true);
	const stale = deferred.shift()!;
	model.setVisible(true);
	stale();
	drain();
	const resets = posted.filter(message => message.type === 'reset').length;
	const sent = posted.reduce((sum, message) => sum + message.records.length, 0);
	expect([resets, sent]).toEqual([2, CHUNK * 4]);
});

test('pause stops the batches; a snapshot while paused stops at the lines so far; resume and clear send the buffer again', () => {
	const { model, posted, timers, drain } = harness();
	model.setVisible(true);
	model.setPaused(true);
	model.ingest('run', 'stdout', 'while paused');
	expect([timers.count, posted.length]).toEqual([0, 1]);
	model.setVisible(true);
	model.ingest('run', 'stdout', 'after the snapshot');
	drain();
	expect(posted.at(-1)).toMatchObject({ type: 'reset', paused: true });
	expect(posted.at(-1).records.map((record: any) => record.text)).toEqual(['while paused']);
	expect(timers.count).toBe(0);
	model.setPaused(false);
	drain();
	expect(posted.at(-1)).toMatchObject({ type: 'reset', paused: false });
	expect(posted.at(-1).records.map((record: any) => record.text)).toEqual(['while paused', 'after the snapshot']);
	model.clear();
	expect(model.ring.size).toBe(0);
	expect(posted.at(-1)).toMatchObject({ type: 'reset', records: [] });
});

test('new patterns classify the kept lines again and report the patterns that do not compile', () => {
	const { model, posted } = harness();
	model.ingest('run', 'stdout', 'custom:hello');
	model.setVisible(true);
	expect(posted.at(-1).records[0].event).toBeNull();
	const errors = model.setPatterns([{ pattern: '^custom:(?<event>\\w+)' }, { pattern: '(' }]);
	expect(errors).toHaveLength(1);
	expect(posted.at(-1)).toMatchObject({ type: 'reset', errors });
	expect(posted.at(-1).records[0].event).toBe('hello');
});

test('a smaller maximum keeps the newest lines, and a very long line is cut', () => {
	const { model } = harness({ maxLines: 10 });
	for (let index = 0; index < 10; index++) model.ingest('run', 'stdout', String(index));
	model.setMaxLines(3);
	expect(model.ring.toArray().map((record: any) => record.text)).toEqual(['7', '8', '9']);
	expect(model.batcher.limit).toBe(3);
	expect(model.ingest('run', 'stdout', 'x'.repeat(100 * 1024)).text.length).toBe(64 * 1024);
});

test('continuation lines reach the page as the body of their event, also when they arrive in a later batch', () => {
	const { model, posted, timers } = harness({ maxLines: 50, patterns: [{ pattern: '^EVENT (?<event>\\w+)$', continuation: '^\\s*[{}"]' }] });
	model.ingest('run', 'stdout', 'EVENT purchase');
	model.ingest('run', 'stdout', '{');
	model.setVisible(true);
	expect(posted[0].records.map((record: any) => [record.text, record.body])).toEqual([['EVENT purchase', '{']]);
	expect(posted[0].bodies).toBeUndefined();
	model.ingest('run', 'stdout', '  "price": 1');
	model.ingest('run', 'stdout', '}');
	model.ingest('run', 'stdout', 'next line');
	timers.fire();
	expect(posted[1].records.map((record: any) => record.text)).toEqual(['next line']);
	expect(posted[1].bodies).toEqual([{ seq: 1, body: '{\n  "price": 1\n}' }]);
	// A new snapshot sends the whole group in the event record, and the records carry no internal fields.
	model.setVisible(true);
	expect(posted[2].records).toEqual([
		{ seq: 1, time: 1001, source: 'run', stream: 'stdout', text: 'EVENT purchase', event: 'purchase', body: '{\n  "price": 1\n}' },
		{ seq: 5, time: 1005, source: 'run', stream: 'stdout', text: 'next line', event: null },
	]);
	expect(posted[2].bodies).toBeUndefined();
});
