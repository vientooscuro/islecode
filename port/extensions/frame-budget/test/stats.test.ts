import { expect, test } from 'bun:test';

const { SortedSeries, summarize, median, mannWhitney, bootstrapMedianDifference, compareSamples, verdict, random, normalCdf } = require('../lib/stats');
const { FrameBudgetModel } = require('../lib/model');
const { makeBaseline, parseBaseline, compare } = require('../lib/baseline');
const { report } = require('../lib/report');

const nearestRank = (values: number[], p: number) => {
	const sorted = [...values].sort((a, b) => a - b);
	return sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)];
};

test('a sorted series answers the nearest-rank percentiles of a rolling window as values come and go', () => {
	const next = random(7);
	const series = new SortedSeries(4);
	const window: number[] = [];
	for (let index = 0; index < 3000; index++) {
		const value = Math.round(next() * 400) / 10;
		series.insert(value);
		window.push(value);
		if (window.length > 120) expect(series.remove(window.shift()!)).toBe(true);
		if (index % 97 === 0) {
			for (const p of [0.5, 0.9, 0.99]) expect(series.percentile(p)).toBe(nearestRank(window, p));
			expect(series.max).toBe(Math.max(...window));
			expect(series.mean).toBeCloseTo(window.reduce((a, b) => a + b, 0) / window.length, 9);
		}
	}
	expect(series.size).toBe(120);
	expect(series.remove(-1)).toBe(false);
	expect(new SortedSeries().percentile(0.5)).toBeUndefined();
	expect(summarize([3, 1, 2, 10])).toEqual({ count: 4, p50: 2, p90: 10, p99: 10, max: 10, mean: 4 });
	expect(median(Float64Array.from([1, 2, 3, 10]))).toBe(2.5);
});

test('Mann-Whitney matches a hand-computed case, and the bootstrap interval brackets a known shift', () => {
	// a = [1, 2, 3], b = [4, 5]: every a is below every b, so U(a) = 0, U(b) = 6.
	expect(mannWhitney([1, 2, 3], [4, 5]).u).toBe(0);
	expect(mannWhitney([4, 5], [1, 2, 3]).u).toBe(6);
	expect(mannWhitney([1, 1, 1], [1, 1, 1]).p).toBe(1);
	expect(normalCdf(0)).toBeCloseTo(0.5, 7);
	expect(normalCdf(1.959964)).toBeCloseTo(0.975, 6);
	const next = random(3);
	const noise = () => (next() + next() + next() - 1.5) * 2;
	const before = Array.from({ length: 300 }, () => 30 + noise());
	const faster = Array.from({ length: 300 }, () => 28 + noise());
	const same = Array.from({ length: 300 }, () => 30 + noise());
	const shift = compareSamples(before, faster);
	expect(shift.verdict).toBe('faster');
	expect(shift.delta).toBeCloseTo(-2, 0);
	expect(shift.ci.low).toBeLessThan(-1.5);
	expect(shift.ci.high).toBeGreaterThan(-2.5);
	expect(shift.ci.high).toBeLessThan(0);
	expect(shift.p).toBeLessThan(0.001);
	expect(compareSamples(before, faster.map(value => value + 4)).verdict).toBe('slower');
	const none = compareSamples(before, same);
	expect(none.verdict).toBe('unclear');
	expect(none.ci.low).toBeLessThan(0);
	expect(none.ci.high).toBeGreaterThan(0);
	// The same data gives the same interval.
	expect(bootstrapMedianDifference(before, faster)).toEqual(bootstrapMedianDifference(before, faster));
	// The bootstrap median of an even resample is the mean of the two middle values.
	expect(bootstrapMedianDifference([1, 3], [1, 3], { resamples: 2000 }).low).toBeLessThanOrEqual(0);
	expect(compareSamples([], [1])).toBeUndefined();
});

test('the verdict is the p90 of the frame time against the budget', () => {
	expect(verdict({ count: 10, p90: 33.3 }, 33.3)).toEqual({ pass: true, text: 'Within Budget' });
	expect(verdict({ count: 10, p90: 33.4 }, 33.3)).toEqual({ pass: false, text: 'Over Budget' });
	expect(verdict({ count: 0 }, 33.3).pass).toBeUndefined();
});

function fakeTimers() {
	const timers = new Map<number, () => void>();
	let id = 0;
	return {
		timers,
		setTimer: (callback: () => void) => (timers.set(++id, callback), id),
		clearTimer: (handle: number) => void timers.delete(handle),
		run() {
			const due = [...timers.entries()];
			timers.clear();
			for (const [, callback] of due) callback();
		},
	};
}

test('the model keeps a rolling window of frames with incremental statistics, and the frame stage as the total', () => {
	const posted: any[] = [];
	const clock = fakeTimers();
	const model = new FrameBudgetModel({ capacity: 4, budgetMs: 30, post: (message: any) => posted.push(message), setTimer: clock.setTimer, clearTimer: clock.clearTimer });
	const frame = (index: number, detector: number, inference: number) => model.add([{ stage: 'detector', ms: detector }, { stage: 'inference', ms: inference }], index * 33);
	frame(0, 10, 10);
	frame(1, 12, 25);
	frame(2, 10, 10);
	frame(3, 10, 11);
	frame(4, 9, 9);
	const stats = model.stats();
	expect(stats.frames).toBe(4);
	expect(stats.sessionFrames).toBe(5);
	expect(stats.over).toBe(1);
	expect(stats.stages.map((stage: any) => [stage.name, stage.p50, stage.max])).toEqual([['detector', 10, 12], ['inference', 10, 25]]);
	expect(stats.total).toMatchObject({ p50: 20, p90: 37, max: 37 });
	expect(stats.stages[0].share).toBeCloseTo((12 + 10 + 10 + 9) / 4 / 30, 9);
	expect(stats.fps).toBeCloseTo(1000 / 33, 6);
	expect(stats.verdict).toEqual({ pass: false, text: 'Over Budget' });
	// Nothing reaches a page that is not shown.
	expect(posted).toEqual([]);
	expect(clock.timers.size).toBe(0);
	model.configure({ totalStage: 'detector' });
	expect(model.stats().total).toMatchObject({ p50: 10, max: 12 });
	expect(model.stats().stages.map((stage: any) => stage.name)).toEqual(['inference']);
	model.configure({ totalStage: '' });
	expect(model.stats().total.max).toBe(37);
	model.configure({ budgetMs: 40, capacity: 2 });
	expect(model.stats()).toMatchObject({ frames: 2, over: 0, budgetMs: 40 });
	expect(model.values()).toEqual({ stages: { detector: [10, 9], inference: [11, 9] }, total: [21, 18] });
});

test('while shown and running the page gets at most one message per interval; hidden or paused it gets none', () => {
	const posted: any[] = [];
	const clock = fakeTimers();
	let time = 0;
	const model = new FrameBudgetModel({ capacity: 100, post: (message: any) => posted.push(message), setTimer: clock.setTimer, clearTimer: clock.clearTimer, now: () => time });
	model.setVisible(true);
	expect(posted.map(message => message.type)).toEqual(['reset']);
	for (let index = 0; index < 50; index++) model.add([{ stage: 's', ms: 1 }, { stage: 't', ms: 2 }], index);
	expect(posted).toHaveLength(1);
	expect(clock.timers.size).toBe(1);
	clock.run();
	expect(posted).toHaveLength(2);
	expect(posted[1]).toMatchObject({ type: 'frames' });
	expect(posted[1].frames).toHaveLength(50);
	expect(posted[1].stats.frames).toBe(50);
	model.setVisible(false);
	for (let index = 0; index < 50; index++) model.add([{ stage: 's', ms: 1 }, { stage: 't', ms: 2 }], index);
	expect(clock.timers.size).toBe(0);
	expect(posted).toHaveLength(2);
	model.setVisible(true);
	expect(posted.at(-1)).toMatchObject({ type: 'reset', capacity: 100 });
	expect(posted.at(-1).frames).toHaveLength(100);
	model.setPaused(true);
	model.add([{ stage: 's', ms: 1 }, { stage: 't', ms: 2 }], 1);
	expect(clock.timers.size).toBe(0);
	expect(model.stats().sessionFrames).toBe(100);
	model.setPaused(false);
	// Single anonymous stages wait for the frame to complete: an idle flush closes it.
	model.add([{ stage: 'a', ms: 5 }], 0);
	expect(clock.timers.size).toBe(1);
	time = 1000;
	clock.run();
	expect(model.stats().sessionFrames).toBe(101);
	clock.run();
	expect(posted.at(-1).frames.at(-1).parts).toEqual([['a', 5]]);
	model.dispose();
});

test('a baseline round-trips through JSON, rejects malformed input and compares stage by stage', () => {
	const next = random(11);
	const values = (shift: number) => {
		const stages: any = { detector: [], inference: [] };
		const total: number[] = [];
		for (let index = 0; index < 200; index++) {
			const detector = 10 + next() * 2;
			const inference = 12 + shift + next() * 2;
			stages.detector.push(detector);
			stages.inference.push(inference);
			total.push(detector + inference);
		}
		return { stages, total };
	};
	const saved = makeBaseline({ name: 'Before', values: values(0), budgetMs: 30, source: { label: 'Run Output', device: 'Phone' }, date: new Date(Date.UTC(2026, 0, 1)) });
	const baseline = parseBaseline(JSON.stringify(saved));
	expect(baseline).toMatchObject({ name: 'Before', savedAt: '2026-01-01T00:00:00.000Z', frames: 200, budgetMs: 30, source: { device: 'Phone' } });
	expect(parseBaseline('nope')).toBeInstanceOf(Error);
	expect(parseBaseline('{"format":"other"}').message).toBe('not a Frame Budget baseline');
	expect(parseBaseline(JSON.stringify({ ...saved, total: [1, 'x'] })).message).toContain('"total"');
	expect(parseBaseline(JSON.stringify({ ...saved, stages: { a: [-1] } })).message).toContain('stage "a"');
	const proto = parseBaseline(JSON.stringify(saved).replace('"detector"', '"__proto__"'));
	expect(Object.keys(proto.stages)).toEqual(['__proto__', 'inference']);
	const after = values(-3);
	after.stages.extra = [1, 2];
	const result = compare(baseline, after);
	expect(result.stages.map((row: any) => [row.name, row.verdict ?? row.missing])).toEqual([['detector', 'unclear'], ['inference', 'faster'], ['extra', 'baseline']]);
	expect(result.total.verdict).toBe('faster');
	expect(result.total.delta).toBeCloseTo(-3, 0);
});

test('the Markdown report has the run, the verdict, the stage table and the comparison, with table text escaped', () => {
	const model = new FrameBudgetModel({ capacity: 10, budgetMs: 30 });
	for (let index = 0; index < 10; index++) model.add([{ stage: 'det|ector', ms: 10 + index }, { stage: 'inference', ms: 12 }], index * 33.3);
	const stats = model.stats();
	const comparison = compare(parseBaseline(JSON.stringify(makeBaseline({ name: 'Old', values: model.values(), budgetMs: 30 }))), model.values());
	const text = report({ stats, source: { label: 'Run Output', device: 'iPhone, iOS 26' }, comparison, date: new Date(Date.UTC(2026, 0, 2, 3, 4, 5)) });
	const lines = text.split('\n');
	expect(lines.slice(0, 11)).toEqual([
		'# Frame Budget Report', '',
		'- Date: 2026-01-02T03:04:05.000Z',
		'- Device: iPhone, iOS 26',
		'- Source: Run Output',
		'- Budget: 30.00 ms per frame (33.3 fps)',
		'- Frames: 10 in the window, 10 since the last Clear, from 20 samples',
		'- Frame rate: 30.0 fps',
		'- Over budget: 1 of 10 frames (10.0%)',
		'- Verdict: **Within Budget**: the p90 frame time is 30.00 ms, at or under the budget of 30.00 ms',
		'',
	]);
	expect(lines).toContain('| det\\|ector | 14.00 | 18.00 | 19.00 | 19.00 | 14.50 | 48.3% |');
	expect(lines).toContain('| **Frame** | **26.00** | **30.00** | **31.00** | **31.00** | **26.50** | **88.3%** |');
	expect(text).toContain('## Compared with Old');
	expect(lines).toContain('| **Frame** | 26.50 | 26.50 | ±0.00 | ±0.0% | ' + lines.find((line: string) => line.startsWith('| **Frame** | 26.50'))!.split(' | ')[5] + ' | 1.000 | No Clear Change |');
	expect(report({ stats: new FrameBudgetModel().stats() })).toContain('- Verdict: No frames');
});
