'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { PatchParser, lineSplitter, unquote } = require('../lib/patch');

test('quoted paths, binary files and renames', () => {
	assert.strictEqual(unquote('"a/\\303\\251\\t\\"x\\""'), 'a/é\t"x"');
	const parser = new PatchParser();
	['diff --git a/x y.bin b/x y.bin', 'Binary files a/x y.bin and b/x y.bin differ', 'diff --git a/a.js b/b.js', 'similarity index 90%', 'rename from a.js', 'rename to b.js'].forEach(line => parser.push(line));
	assert.deepStrictEqual([...parser.files.keys()], ['x y.bin', 'b.js']);
	assert.ok(parser.files.get('x y.bin').binary);
});

test('a huge file keeps its counts and a bounded number of lines', () => {
	const parser = new PatchParser({ fileLines: 10, totalLines: 100, lineLength: 20 });
	parser.push('diff --git a/a b/a');
	parser.push('@@ -0,0 +1,500 @@');
	for (let i = 0; i < 500; i++) {
		parser.push(`+line ${i}`);
	}
	const file = parser.files.get('a');
	assert.deepStrictEqual([file.added, file.hunks[0].lines.length, file.truncated], [500, 10, true]);
});

test('the splitter drops the tail of an endless line and keeps multi-byte text', () => {
	const lines = [];
	const splitter = lineSplitter(line => lines.push(line), 8);
	const bytes = Buffer.from(`${'x'.repeat(100)}\néé\nlast`);
	for (let i = 0; i < bytes.length; i += 3) {
		splitter.write(bytes.subarray(i, i + 3));
	}
	splitter.end();
	assert.deepStrictEqual(lines, ['xxxxxxxx', 'éé', 'last']);
});
