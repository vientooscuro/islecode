'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { coverageOf, ranges } = require('../lib/coverage');

function scratch(t, files) {
	const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'review-map-cov-')));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	for (const [name, content] of Object.entries(files)) {
		fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
		fs.writeFileSync(path.join(root, name), content);
	}
	return root;
}

const wanted = (lines, mtime = 0) => new Map([['src/a.js', { lines, mtime }]]);
const expected = { total: 3, missed: [2, 4] };

test('lcov, cobertura and istanbul report the changed lines no test ran', async t => {
	const lcov = root => `TN:\nSF:${root}/src/a.js\nDA:1,3\nDA:2,0\nDA:4,0\nDA:9,0\nend_of_record\n`;
	const xml = '<coverage><sources><source>.</source></sources><packages><class filename="src/a.js"><lines><line number="1" hits="3"/><line number="2" hits="0"/><line number="4" hits="0"/></lines></class></packages></coverage>';
	const json = root => JSON.stringify({ '/elsewhere.js': { statementMap: {}, s: {} }, [`${root}/src/a.js`]: { path: 'x', statementMap: { 0: { start: { line: 1 } }, 1: { start: { line: 2 } }, 2: { start: { line: 4 } } }, s: { 0: 1, 1: 0, 2: 0 }, note: '}{"' } });
	for (const [name, content] of [['coverage/lcov.info', lcov], ['target/llvm-cov/lcov.info', lcov], ['coverage.xml', () => xml], ['coverage/coverage-final.json', json]]) {
		const root = scratch(t, {});
		fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
		fs.writeFileSync(path.join(root, name), content(root));
		assert.deepStrictEqual((await coverageOf(root, wanted([1, 2, 3, 4]))).get('src/a.js'), expected, name);
	}
});

test('stale or missing coverage says nothing, and a huge one is read only to its bound', async t => {
	const record = 'SF:src/a.js\nDA:2,0\nend_of_record\n';
	assert.strictEqual((await coverageOf(scratch(t, {}), wanted([2]))).size, 0);
	const root = scratch(t, { 'lcov.info': record });
	assert.strictEqual((await coverageOf(root, wanted([2], Date.now() + 60_000))).size, 0);
	assert.strictEqual((await coverageOf(root, wanted([2]), { maxBytes: 10 })).size, 0);
});

test('line ranges', () => {
	assert.strictEqual(ranges([1, 2, 3, 7, 9, 10]), '1–3, 7, 9–10');
});
