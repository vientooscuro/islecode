'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { parse, toValue } = require('../lib/yaml');

const value = text => toValue(parse(text));

test('the subset API files use', () => {
	assert.deepStrictEqual(value(`%YAML 1.2
---
a: 1 # one
'b c': "x\\ny"
list:
- name: n
  in: query
-
  - 2
  - [a, {b: 1.5, c: }]
folded: >-
  one
  two
literal: |
  one
   two

plain: first
  second
base: &base {x: 1, y: true}
merged:
  <<: *base
  y: null
empty:
url: http://example.com/a#b
`), {
		a: 1, 'b c': 'x\ny', list: [{ name: 'n', in: 'query' }, [2, ['a', { b: 1.5, c: null }]]], folded: 'one two', literal: 'one\n two', plain: 'first second',
		base: { x: 1, y: true }, merged: { y: null, x: 1 }, empty: null, url: 'http://example.com/a#b',
	});
	assert.deepStrictEqual(value('{\n\t"a": [1, "\\u00e9"],\n\t"b":{"c":false}\n}'), { a: [1, 'é'], b: { c: false } });
});

test('positions of keys and values', () => {
	const root = parse('a:\r\n  bb: "x"\r\n  - no\r\n'.slice(0, 15));
	const pair = root.pairs.get('a').value.pairs.get('bb');
	assert.deepStrictEqual([pair.key.line, pair.key.column, pair.key.endColumn], [1, 2, 4]);
	assert.deepStrictEqual([pair.value.line, pair.value.column, pair.value.endColumn], [1, 6, 9]);
});

test('what it cannot read is an error with its line, never a guess', () => {
	for (const [text, line] of [['a: 1\n b: 2\n', 1], ['a: 1\n---\nb: 2\n', 2], ['? a\n: b\n', 0], ['a: 1\na: 2\n', 1], ['a: *none\n', 0], ['a: "open\n', 1], ['['.repeat(500), 0]]) {
		try {
			const root = toValue(parse(text));
			// A plain scalar may run onto an indented line: that is valid only without a key in it.
			assert.fail(`${JSON.stringify(text)} read as ${JSON.stringify(root)}`);
		} catch (error) {
			assert.strictEqual(error.line, line, `${JSON.stringify(text)}: ${error.message}`);
		}
	}
});

test('an alias bomb is bounded', () => {
	const lines = ['a0: &a0 [x, x, x, x, x, x, x, x, x, x]'];
	for (let i = 1; i < 9; i++) {
		lines.push(`a${i}: &a${i} [${Array(10).fill(`*a${i - 1}`).join(', ')}]`);
	}
	assert.ok(toValue(parse(lines.join('\n'))));
});

test('5 MB of operations is read quickly', () => {
	const block = i => `  /things/${i}/{id}:\n    get:\n      operationId: get${i}\n      summary: Reads one thing with a reasonably long summary line\n      parameters:\n        - {name: id, in: path, required: true, schema: {type: string}}\n      responses:\n        '200':\n          description: ok\n`;
	let content = 'openapi: 3.0.0\npaths:\n';
	for (let i = 0; content.length < 5 * 1024 * 1024; i++) {
		content += block(i);
	}
	const started = Date.now();
	parse(content);
	assert.ok(Date.now() - started < 5000);
});
