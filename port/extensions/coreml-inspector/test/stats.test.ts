import { expect, test } from 'bun:test';

const { summarize, summarizeRuns, percentile } = require('../lib/stats');
const { summarizePlan } = require('../lib/plan');

test('median, nearest-rank p90, mean, min, max and deviation of latency samples', () => {
	const stats = summarize([5, 1, 4, 2, 3, 10, 6, 7, 8, 9]);
	expect(stats).toMatchObject({ count: 10, min: 1, max: 10, mean: 5.5, median: 5.5, p90: 9 });
	expect(stats.stdev).toBeCloseTo(2.8723, 4);
	expect(summarize([3, 1, 2])).toMatchObject({ median: 2, p90: 3 });
	expect(summarize([7])).toMatchObject({ count: 1, median: 7, p90: 7, stdev: 0 });
	expect(summarize([])).toEqual({ count: 0 });
	expect(summarize([1, Number.NaN, -1, 2]).count).toBe(2);
	const hundred = Array.from({ length: 100 }, (_, index) => index + 1);
	expect(percentile(hundred, 90)).toBe(90);
	expect(percentile(hundred, 100)).toBe(100);
	expect(percentile(hundred, 0)).toBe(1);
});

test('runs keep their load, first prediction and error and drop the samples', () => {
	const result = summarizeRuns({ iterations: 3, warmup: 1, runs: [{ computeUnits: 'cpuOnly', loadMs: 12, firstMs: 4, samples: [3, 1, 2] }, { computeUnits: 'all', error: 'Unable to load model.' }] });
	expect(result).toEqual({
		iterations: 3,
		warmup: 1,
		runs: [
			{ computeUnits: 'cpuOnly', loadMs: 12, firstMs: 4, inputs: undefined, error: undefined, stats: { count: 3, min: 1, max: 3, mean: 2, median: 2, p90: 3, stdev: Math.sqrt(2 / 3) } },
			{ computeUnits: 'all', loadMs: undefined, firstMs: undefined, inputs: undefined, error: 'Unable to load model.', stats: { count: 0 } },
		],
	});
});

test('the compute plan shares count operations without constants and weigh the estimated cost', () => {
	const rows = [
		['const', 'cpu', ['cpu'], 0, 'w', 'main'],
		['conv', 'neuralEngine', ['cpu', 'gpu', 'neuralEngine'], 0.5, 'c1', 'main'],
		['conv', 'neuralEngine', ['cpu', 'gpu', 'neuralEngine'], 0.2, 'c2', 'main'],
		['gather', 'cpu', ['cpu'], 0.2, 'g', 'main'],
		['custom_op', 'gpu', ['cpu', 'gpu'], 0.05, 'x', 'main'],
		['relu', 'gpu', ['cpu', 'gpu', 'neuralEngine'], 0.05, 'r', 'main'],
	];
	const summary = summarizePlan({ structure: 'program', loadMs: 30, rows });
	expect(summary).toMatchObject({ operations: 5, constants: 1, hasCost: true, supportedOnNeuralEngineElsewhere: 1 });
	expect(summary.devices.neuralEngine).toEqual({ count: 2, share: 0.4, costShare: 0.7 });
	expect(summary.devices.gpu.count).toBe(2);
	expect(summary.devices.gpu.costShare).toBeCloseTo(0.1);
	expect(summary.devices.cpu).toEqual({ count: 1, share: 0.2, costShare: 0.2 });
	expect(summary.notOnNeuralEngine.count).toBe(2);
	expect(summary.notOnNeuralEngine.cost).toBeCloseTo(0.25);
	expect(summary.notOnNeuralEngine.listed.map((item: any) => [item.type, item.name, item.preferred])).toEqual([['gather', 'g', 'cpu'], ['custom_op', 'x', 'gpu']]);
	expect(summary.notOnNeuralEngineByType.map((group: any) => group.type)).toEqual(['gather', 'custom_op']);
});

test('a neural network plan has no cost; layers without a usage count as unknown', () => {
	const summary = summarizePlan({ structure: 'pipeline', rows: [['activation', null, [], null, 'a', 'first/'], ['activation', 'neuralEngine', ['cpu', 'gpu', 'neuralEngine'], null, 'b', 'second/'], ['custom', 'cpu', ['cpu'], null, 'c', 'second/']] });
	expect(summary.hasCost).toBe(false);
	expect(summary.devices.unknown).toEqual({ count: 1, share: 1 / 3, costShare: undefined });
	expect(summary.notOnNeuralEngine.listed).toEqual([{ type: 'custom', name: 'c', function: 'second/', preferred: 'cpu', supported: ['cpu'], cost: undefined, costShare: undefined }]);
	expect(summarizePlan({ rows: [] })).toMatchObject({ operations: 0, notOnNeuralEngine: { count: 0 } });
	const many = summarizePlan({ rows: Array.from({ length: 300 }, (_, index) => ['gather', 'cpu', ['cpu'], 1 / 300, `g${index}`, 'main']) }, { maxListed: 10 });
	expect(many.notOnNeuralEngine.count).toBe(300);
	expect(many.notOnNeuralEngine.listed).toHaveLength(10);
});
