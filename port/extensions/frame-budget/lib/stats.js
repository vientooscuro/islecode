'use strict';
// Statistics of frame times: a sorted series that takes one value in and one out per frame (the rolling window),
// nearest-rank percentiles, and the comparison of two runs: the median difference with a bootstrap 95% interval and
// the two-sided Mann-Whitney U test.

/** Index of the first element >= value in a sorted Float64Array prefix of `length`. */
function lowerBound(values, length, value) {
	let low = 0;
	let high = length;
	while (low < high) {
		const middle = (low + high) >>> 1;
		if (values[middle] < value) low = middle + 1;
		else high = middle;
	}
	return low;
}

/** A multiset of numbers kept sorted: insert and remove are a binary search and one move of at most `size` numbers. */
class SortedSeries {
	constructor(capacity = 64) {
		this.values = new Float64Array(Math.max(4, capacity));
		this.size = 0;
		this.sum = 0;
	}

	insert(value) {
		if (this.size === this.values.length) {
			const grown = new Float64Array(this.values.length * 2);
			grown.set(this.values);
			this.values = grown;
		}
		const at = lowerBound(this.values, this.size, value);
		this.values.copyWithin(at + 1, at, this.size);
		this.values[at] = value;
		this.size++;
		this.sum += value;
	}

	remove(value) {
		const at = lowerBound(this.values, this.size, value);
		if (at >= this.size || this.values[at] !== value) return false;
		this.values.copyWithin(at, at + 1, this.size);
		this.size--;
		this.sum = this.size ? this.sum - value : 0;
		return true;
	}

	/** Nearest rank: the smallest value with at least p of the values at or below it. */
	percentile(p) {
		if (!this.size) return undefined;
		return this.values[Math.min(this.size - 1, Math.max(0, Math.ceil(p * this.size) - 1))];
	}

	get max() {
		return this.size ? this.values[this.size - 1] : undefined;
	}

	get mean() {
		return this.size ? this.sum / this.size : undefined;
	}

	toArray() {
		return Array.from(this.values.subarray(0, this.size));
	}

	clear() {
		this.size = 0;
		this.sum = 0;
	}
}

function percentileOf(sorted, p) {
	if (!sorted.length) return undefined;
	return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))];
}

/** p50, p90, p99, max and mean of a list of numbers. */
function summarize(values) {
	const sorted = Float64Array.from(values).sort();
	let sum = 0;
	for (const value of sorted) sum += value;
	return {
		count: sorted.length,
		p50: percentileOf(sorted, 0.5),
		p90: percentileOf(sorted, 0.9),
		p99: percentileOf(sorted, 0.99),
		max: sorted.length ? sorted[sorted.length - 1] : undefined,
		mean: sorted.length ? sum / sorted.length : undefined,
	};
}

/** The median as statisticians take it: the mean of the two middle values of an even count. */
function median(sorted) {
	const n = sorted.length;
	if (!n) return undefined;
	return n % 2 ? sorted[(n - 1) / 2] : (sorted[n / 2 - 1] + sorted[n / 2]) / 2;
}

/** Standard normal CDF (Abramowitz and Stegun 7.1.26, absolute error below 1.5e-7). */
function normalCdf(z) {
	const x = Math.abs(z) / Math.SQRT2;
	const t = 1 / (1 + 0.3275911 * x);
	const erf = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x);
	return z >= 0 ? (1 + erf) / 2 : (1 - erf) / 2;
}

/**
 * Two-sided Mann-Whitney U test of `a` against `b` by the normal approximation, with the tie correction and a
 * continuity correction of 0.5. { u, p, superiority } where superiority is P(a > b) + P(a = b) / 2.
 */
function mannWhitney(a, b) {
	const n1 = a.length;
	const n2 = b.length;
	if (!n1 || !n2) return undefined;
	const all = new Array(n1 + n2);
	for (let i = 0; i < n1; i++) all[i] = [a[i], 0];
	for (let i = 0; i < n2; i++) all[n1 + i] = [b[i], 1];
	all.sort((x, y) => x[0] - y[0]);
	const n = all.length;
	let rankA = 0;
	let ties = 0;
	for (let i = 0; i < n;) {
		let j = i;
		while (j + 1 < n && all[j + 1][0] === all[i][0]) j++;
		const rank = (i + j + 2) / 2;
		const count = j - i + 1;
		if (count > 1) ties += count ** 3 - count;
		for (let k = i; k <= j; k++) if (all[k][1] === 0) rankA += rank;
		i = j + 1;
	}
	const u = rankA - (n1 * (n1 + 1)) / 2;
	const mean = (n1 * n2) / 2;
	const variance = ((n1 * n2) / 12) * ((n + 1) - ties / (n * (n - 1)));
	const p = variance > 0 ? Math.min(1, 2 * (1 - normalCdf(Math.max(0, Math.abs(u - mean) - 0.5) / Math.sqrt(variance)))) : 1;
	return { u, p, superiority: u / (n1 * n2) };
}

/** xorshift32: a seeded generator, so that a comparison gives the same interval every time it is made. */
function random(seed) {
	let state = seed >>> 0 || 0x9e3779b9;
	return () => {
		state ^= state << 13;
		state >>>= 0;
		state ^= state >>> 17;
		state ^= state << 5;
		state >>>= 0;
		return state / 0x100000000;
	};
}

/** The k-th smallest of values[0..n) (Hoare's selection), reordering `values`. */
function select(values, n, k) {
	let low = 0;
	let high = n - 1;
	while (low < high) {
		const pivot = values[(low + high) >>> 1];
		let i = low;
		let j = high;
		while (i <= j) {
			while (values[i] < pivot) i++;
			while (values[j] > pivot) j--;
			if (i <= j) {
				const swap = values[i];
				values[i] = values[j];
				values[j] = swap;
				i++;
				j--;
			}
		}
		if (k <= j) high = j;
		else if (k >= i) low = i;
		else return values[k];
	}
	return values[k];
}

function resampledMedian(source, scratch, next) {
	const n = source.length;
	for (let i = 0; i < n; i++) scratch[i] = source[(next() * n) | 0];
	if (n % 2) return select(scratch, n, (n - 1) / 2);
	const upper = select(scratch, n, n / 2);
	let lower = -Infinity;
	for (let i = 0; i < n / 2; i++) if (scratch[i] > lower) lower = scratch[i];
	return (lower + upper) / 2;
}

/** At most `limit` values, taken at an even stride, so that a long run costs the same as a short one. */
function thin(values, limit) {
	if (values.length <= limit) return Float64Array.from(values);
	const out = new Float64Array(limit);
	const step = values.length / limit;
	for (let i = 0; i < limit; i++) out[i] = values[Math.floor(i * step)];
	return out;
}

/** Percentile bootstrap 95% interval of median(b) - median(a). */
function bootstrapMedianDifference(a, b, { resamples = 1000, limit = 2000, seed = 1 } = {}) {
	if (!a.length || !b.length) return undefined;
	const left = thin(a, limit);
	const right = thin(b, limit);
	const scratchA = new Float64Array(left.length);
	const scratchB = new Float64Array(right.length);
	const next = random(seed);
	const differences = new Float64Array(resamples);
	for (let i = 0; i < resamples; i++) differences[i] = resampledMedian(right, scratchB, next) - resampledMedian(left, scratchA, next);
	differences.sort();
	return { low: percentileOf(differences, 0.025), high: percentileOf(differences, 0.975) };
}

/**
 * The change of one stage from a baseline run `before` to the current run `after`:
 * { before, after (medians), delta, percent, ci, p, verdict } where verdict is 'faster', 'slower' or 'unclear'. A change
 * counts only when the interval leaves out 0 and p < 0.05.
 */
function compareSamples(before, after) {
	if (!before.length || !after.length) return undefined;
	const medianBefore = median(Float64Array.from(before).sort());
	const medianAfter = median(Float64Array.from(after).sort());
	const delta = medianAfter - medianBefore;
	const ci = bootstrapMedianDifference(before, after);
	const test = mannWhitney(after, before);
	let verdict = 'unclear';
	if (test.p < 0.05 && ci.high < 0) verdict = 'faster';
	else if (test.p < 0.05 && ci.low > 0) verdict = 'slower';
	return {
		before: medianBefore, after: medianAfter, delta, percent: medianBefore > 0 ? (delta / medianBefore) * 100 : undefined,
		ci, p: test.p, verdict, countBefore: before.length, countAfter: after.length,
	};
}

/** The run against the budget: within it when the p90 of the frame time is at or under the budget. */
function verdict(total, budgetMs) {
	if (!total || !total.count) return { pass: undefined, text: 'No frames' };
	const pass = total.p90 <= budgetMs;
	return { pass, text: pass ? 'Within Budget' : 'Over Budget' };
}

module.exports = { SortedSeries, summarize, median, percentileOf, normalCdf, mannWhitney, bootstrapMedianDifference, compareSamples, verdict, random };
