'use strict';
const assert = require('node:assert/strict');

/** Runs `work` on each text; quadratic work on texts of this size takes many times the limit. */
async function quick(texts, work, limit = 1500) {
	for (const text of texts) {
		const start = performance.now();
		await work(text);
		const took = performance.now() - start;
		assert.ok(took < limit, `${JSON.stringify(text.slice(0, 20))} took ${Math.round(took)} ms`);
	}
}

const long = (unit, length = 400_000) => unit.repeat(Math.ceil(length / unit.length));

module.exports = { quick, long };
