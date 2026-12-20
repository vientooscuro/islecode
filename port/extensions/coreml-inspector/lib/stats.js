'use strict';
// Latency statistics of one run's samples, in milliseconds. Percentiles use the nearest-rank method (the smallest
// sample with at least p% of the samples at or below it), so p90 is always a time that was measured.

function percentile(sorted, p) {
	if (!sorted.length) return undefined;
	const rank = Math.ceil((p / 100) * sorted.length);
	return sorted[Math.min(sorted.length, Math.max(1, rank)) - 1];
}

function median(sorted) {
	if (!sorted.length) return undefined;
	const middle = Math.floor(sorted.length / 2);
	return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function summarize(samples) {
	const values = (samples ?? []).filter(value => typeof value === 'number' && Number.isFinite(value) && value >= 0);
	if (!values.length) {
		return { count: 0 };
	}
	const sorted = [...values].sort((a, b) => a - b);
	const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
	const variance = values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / values.length;
	return { count: values.length, min: sorted[0], max: sorted.at(-1), mean, median: median(sorted), p90: percentile(sorted, 90), stdev: Math.sqrt(variance) };
}

/** The helper's `measure` result with each run's statistics; samples are dropped, the page needs none. */
function summarizeRuns(result) {
	return {
		iterations: result.iterations,
		warmup: result.warmup,
		runs: (result.runs ?? []).map(run => ({
			computeUnits: run.computeUnits,
			loadMs: run.loadMs,
			firstMs: run.firstMs,
			inputs: run.inputs,
			error: run.error,
			stats: summarize(run.samples),
		})),
	};
}

module.exports = { summarize, summarizeRuns, percentile, median };
