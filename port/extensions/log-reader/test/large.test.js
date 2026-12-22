'use strict';
// 200 MB of JSON lines in a temporary folder: the first screen, a filtered read of the whole file, and the memory.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { LogView } = require('../lib/view');

const SIZE = 200 * 1024 * 1024;

test('a 200 MB file shows its end fast and is filtered whole in bounded memory', { timeout: 120_000 }, async t => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'log-reader-large-'));
	try {
		const file = path.join(dir, 'large.jsonl');
		const out = fs.openSync(file, 'w');
		let written = 0;
		for (let n = 0; written < SIZE; ) {
			let block = '';
			while (block.length < 1 << 20) {
				block += `{"level":"info","time":${1_700_000_000_000 + n},"service":"api","msg":"request ${n} served","path":"/orders/${n % 100}","status":200,"traceId":"t${n % 5000}"}\n`;
				n++;
			}
			written += fs.writeSync(out, block);
		}
		fs.writeSync(out, '{"level":"error","time":1800000000000,"msg":"needle"}\n');
		fs.closeSync(out);
		const spec = [{ name: 'large.jsonl', path: file }];
		// The whole suite can share one process: only the growth is this file's.
		const before = process.memoryUsage().rss;
		let peak = before;
		const sample = setInterval(() => (peak = Math.max(peak, process.memoryUsage().rss)), 20);
		const timed = async view => {
			const start = performance.now();
			await view.load();
			peak = Math.max(peak, process.memoryUsage().rss);
			return performance.now() - start;
		};
		const view = new LogView({ specs: spec, name: 'large.jsonl' });
		const first = await timed(view);
		assert.equal(view.window.events.length, 50_000);
		assert.ok(view.window.truncated);
		assert.ok(view.text.length < 24 * 1024 * 1024);
		view.release();
		const rare = new LogView({ specs: spec, name: 'large.jsonl', filter: '"needle"' });
		const whole = await timed(rare);
		assert.equal(rare.window.events.length, 1);
		const level = new LogView({ specs: spec, name: 'large.jsonl', filter: 'level>=error' });
		const parsed = await timed(level);
		assert.equal(level.window.events.length, 1);
		clearInterval(sample);
		t.diagnostic(`first screen ${first.toFixed(0)} ms, text filter ${whole.toFixed(0)} ms, parsed filter ${parsed.toFixed(0)} ms, peak RSS ${(peak / 1048576).toFixed(0)} MB`);
		// Loose: a busy runner is several times slower, a full read of the file is what this catches.
		assert.ok(first < 15_000, `first screen took ${first} ms`);
		assert.ok(peak - before < 900 * 1048576, `RSS grew by ${peak - before}`);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
