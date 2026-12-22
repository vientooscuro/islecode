'use strict';
// Mechanical holds only what is provable; the rest that looks like formatting has a group of its own.
const test = require('node:test');
const assert = require('node:assert');
const { run, one, ids } = require('./helpers');

const group = (path, lines, entry) => one(path, lines, entry).group;

test('trailing space, blank lines and line ends are mechanical', () => {
	for (const path of ['a.js', 'a.py', 'a.c', 'a.go', 'a.rs', 'a.sql', 'a.yaml', 'a.toml', 'a.json']) {
		assert.strictEqual(group(path, ['-x = 1   ', '+x = 1', '+']), 'mechanical', path);
	}
	// The splitter drops the carriage return, so a line ending change is two equal lines.
	assert.strictEqual(group('a.php', ['-x', '+x']), 'mechanical');
	assert.notStrictEqual(group('a.php', ['-x ', '+x']), 'mechanical');
	assert.notStrictEqual(group('README.md', ['-a  ', '+a']), 'mechanical');
});

test('blank lines or spaces inside a literal that spans lines are not provable', () => {
	for (const [path, lines] of [
		['a.js', [' const t = `a', '+', ' b`;']], ['a.py', [' x = """', '+', ' """']], ['a.sh', [' cat <<EOF', '+', ' EOF']],
		['a.yaml', [' key: |', '+', '   text']], ['a.rs', [' let s = "a', '-   b ', '+   b', ' ";']], ['a.c', [' x = 1 + \\', '+', '   2;']],
		['a.cpp', [' auto s = R"(', '+', ' )";']],
	]) {
		assert.notStrictEqual(group(path, lines), 'mechanical', `${path}: ${lines.join(' | ')}`);
	}
});

test('indentation alone is mechanical in JSON and in C-like code free of spanning constructs', () => {
	assert.strictEqual(group('a.json', ['-"a": 1,', '+    "a": 1,']), 'mechanical');
	assert.strictEqual(group('a.js', [' function f() {', "-return g('a/b'); // don't", "+\treturn g('a/b'); // don't", ' }']), 'mechanical');
	assert.strictEqual(group('a.rs', ["-fn f<'a>(x: &'a str) {}", "+    fn f<'a>(x: &'a str) {}"]), 'mechanical');
	for (const [path, lines] of [
		['a.js', ['-x = a / b;', '+  x = a / b;']], ['a.js', ['-x = /y/.test(s);', '+  x = /y/.test(s);']], ['a.js', [' x = `', '-y', '+  y', ' `;']],
		['a.js', ['-/* note', '+  /* note', '  */']], ['a.py', ['-x()', '+    x()']], ['a.php', ['-x();', '+    x();']], ['a.yaml', ['-a: 1', '+  a: 1']],
	]) {
		assert.notStrictEqual(group(path, lines), 'mechanical', `${path}: ${lines.join(' | ')}`);
	}
});

test('a literal opened above the hunk is seen in the file itself', () => {
	const { classify } = require('../lib/classify');
	const { patchOf } = require('./helpers');
	const patches = patchOf([['a.js', ['-  b', '+b']]]);
	const entry = { path: 'a.js', status: 'M' };
	const decide = text => classify([entry], patches, new Map(), { contents: new Map([['a.js', text]]) })[0].group;
	assert.strictEqual(decide('b\n'), 'mechanical');
	// A stray apostrophe leaves the quoting unknown: nothing in the file is proven.
	assert.notStrictEqual(decide('b\n<p>don\'t</p>\n'), 'mechanical');
	const inside = patchOf([['a.js', ['-  b', '+b']]]);
	inside.get('a.js').hunks[0].newStart = 2;
	assert.strictEqual(classify([entry], inside, new Map(), { contents: new Map([['a.js', 'const t = `\nb\n`;\n']]) })[0].group, 'probably');
	// Without the file nothing is proven.
	assert.notStrictEqual(classify([entry], patches)[0].group, 'mechanical');
});

test('what only looks like formatting is Probably Formatting and keeps its signals', () => {
	const reorder = ["-import b from 'b';", "-import a from 'a';", "+import a from 'a';", "+import b from 'b';"];
	assert.deepStrictEqual([one('a.js', reorder).group, one('a.js', reorder).note], ['probably', 'Import order only']);
	assert.strictEqual(group('a.js', ['-f(a,b);', '+f(', '+  a, b', '+);']), 'probably');
	const block = ['function sum(a) {', '  return a.length;', '}'];
	const moved = run([['src/a.js', block.map(line => `-${line}`)], ['src/b.js', block.map(line => `+${line}`)]]);
	assert.deepStrictEqual([...moved.values()].map(file => file.group), ['probably', 'probably']);
	const auth = one('src/auth/a.js', reorder);
	assert.deepStrictEqual([auth.group, ids(auth)], ['read', ['auth']]);
});

test('linguist-generated holds only for a file that stood there in the base', () => {
	const { classify } = require('../lib/classify');
	const { patchOf } = require('./helpers');
	const decide = entry => classify([{ path: 'gen.js', ...entry }], patchOf([['gen.js', ['+x();']]]), new Map(), { generated: new Set(['gen.js']) })[0].group;
	assert.strictEqual(decide({ status: 'M' }), 'mechanical');
	assert.deepStrictEqual([decide({ status: 'A' }), decide({ status: 'R', similarity: 90, oldPath: 'a.js' })], ['behavior', 'behavior']);
});

test('groups come in order', () => {
	const files = run([['a.lock.md', ['+x']], ['yarn.lock', ['+x']], ['a.js', ['-f(a,b);', '+f(a, b);']]]);
	assert.deepStrictEqual([...files.values()].map(file => file.group), ['docs', 'probably', 'mechanical']);
});
