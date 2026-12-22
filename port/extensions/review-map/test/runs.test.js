'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { stopsRunning } = require('../lib/paths');
const { run, ids } = require('./helpers');

test('a test renamed out of its runner\'s naming rules is removed', () => {
	const stops = [
		['src/a.test.js', 'src/a.js'], ['src/a.spec.ts', 'src/a.spec.ts.bak'], ['src/__tests__/a.js', 'src/a.js'], ['a.test.js', 'test/a.js'], ['test/a.js', 'src/a.js'],
		['test_a.py', 'a.py'], ['a_test.py', 'check_a.py'], ['pkg/a_test.go', 'pkg/a_check.go'], ['tests/a.rs', 'tests/common/a.rs'], ['tests/a.rs', 'src/a.rs'],
		['AppTests/LoginTests.swift', 'App/Login.swift'], ['src/test/java/ATest.java', 'src/main/java/ATest.java'], ['src/test/java/ATest.java', 'src/test/java/AHelper.java'],
		['a.test.js', 'a.md'],
	];
	const stays = [
		['src/a.test.js', 'src/b.test.ts'], ['test/a.test.js', 'a.test.js'], ['src/__tests__/a.js', 'src/a.test.js'], ['test_a.py', 'tests/b_test.py'],
		['a_test.go', 'b_test.go'], ['tests/a.rs', 'crates/x/tests/b.rs'], ['tests/a.rs', 'tests/a/main.rs'], ['AppTests/A.swift', 'CoreTests/A.swift'], ['src/test/java/ATest.java', 'src/test/java/x/BTests.java'],
		['src/a.js', 'src/b.js'], ['src/latest.py', 'src/newest.py'],
	];
	assert.deepStrictEqual(stops.filter(([from, to]) => !stopsRunning(from, to)), []);
	assert.deepStrictEqual(stays.filter(([from, to]) => stopsRunning(from, to)), []);
});

test('a pure rename that disables a test is read closely', () => {
	const file = run([['src/a.js']], { 'src/a.js': { status: 'R', similarity: 100, oldPath: 'src/a.test.js' } }).get('src/a.js');
	assert.deepStrictEqual([file.group, ids(file)], ['read', ['testsRemoved']]);
});

test('test code moved into a file no runner takes is not merely moved', () => {
	const block = ["test('adds', () => {", '  assert.ok(add(1, 2));', '});'];
	const files = run([['src/a.test.js', block.map(line => `-${line}`)], ['src/a.js', block.map(line => `+${line}`)]]);
	assert.deepStrictEqual(ids(files.get('src/a.test.js')), ['testsRemoved']);
});
