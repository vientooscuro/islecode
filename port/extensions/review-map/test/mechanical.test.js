'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { run, one, ids } = require('./helpers');

test('formatting only is mechanical, a changed token or string is not', () => {
	assert.strictEqual(one('a.js', ['-const a = {b:1,c:2};', '+const a = {', '+  b: 1, c: 2', '+};']).note, 'Formatting only');
	assert.strictEqual(one('a.js', ['-const a = "a b";', '+const a = "ab";']).group, 'behavior');
	assert.strictEqual(one('a.js', ['-const a = b;', '+const a = c;']).group, 'behavior');
	assert.strictEqual(one('a.js', ['-return value;', '+return', '+value;']).group, 'behavior');
	assert.strictEqual(one('a.py', ['-    run()', '+run()']).group, 'behavior');
});

test('a reformatted risky line raises no signal', () => {
	const file = one('src/a.js', ['-fetch(url,{a});', '+fetch(url, { a });']);
	assert.deepStrictEqual([file.group, ids(file)], ['mechanical', []]);
	const wrapped = one('src/b.js', ["-import { save } from './s';", '-export const list = [save];', '+import {', '+  save,', "+} from './s';", '+export const list = [ save ];']);
	assert.deepStrictEqual([wrapped.note, ids(wrapped)], ['Formatting only', []]);
});

test('import order only', () => {
	assert.strictEqual(one('a.ts', ["-import b from 'b';", "-import { y, x } from 'a';", "+import { x, y } from 'a';", "+import b from 'b';"]).note, 'Import order only');
	assert.strictEqual(one('a.ts', ["-import b from 'b';", "+import c from 'c';"]).group, 'behavior');
});

test('lockfiles and generated files; a marker added by the change does not count', () => {
	assert.strictEqual(one('package-lock.json', ['+  "a": 1']).note, 'Lockfile');
	assert.strictEqual(one('api.pb.go', ['+x']).note, 'Generated');
	assert.strictEqual(one('src/a.js', [' // @generated', '+x();']).group, 'mechanical');
	assert.strictEqual(one('src/a.js', ['+// @generated', '+x();']).group, 'behavior');
});

const block = ['function guard(user) {', '  if (!user.isAdmin) {', '    throw new Error();', '  }', '}'];

test('a whole function removed here and added there is moved code, without signals', () => {
	const files = run([['src/a.js', block.map(line => `-${line}`)], ['src/b.js', block.map(line => `+${line}`)]]);
	for (const file of files.values()) {
		assert.deepStrictEqual([file.note, file.group, ids(file)], ['Moved code', 'mechanical', []]);
	}
});

test('a move with an edit keeps the edit visible', () => {
	const edited = [...block.map(line => `+${line}`), '+fetch(url);'];
	const files = run([['src/a.js', block.map(line => `-${line}`)], ['src/b.js', edited]]);
	assert.strictEqual(files.get('src/b.js').group, 'read');
	assert.deepStrictEqual(ids(files.get('src/b.js')), ['network']);
});

test('statements moved inside a function are a behavior change', () => {
	const lines = ['  audit(user);', '  remove(user);', '  notify(user);'];
	const files = run([['src/a.js', lines.map(line => `-${line}`), lines.map(line => `+${line}`)]]);
	assert.notStrictEqual(files.get('src/a.js').group, 'mechanical');
});

test('a pure rename is mechanical; groups and their files come in the order of attention', () => {
	const files = run([
		['README.md', ['+text']],
		['test/a.test.js', ['+assert.ok(1);']],
		['src/small.js', ['+a();']],
		['src/big.js', ['+a();', '+b();', '+c();']],
		['src/auth.js', ['+a();']],
		['src/old.js'],
	], { 'src/old.js': { status: 'R', similarity: 100, oldPath: 'src/older.js' } });
	assert.deepStrictEqual([...files.keys()], ['src/auth.js', 'src/big.js', 'src/small.js', 'test/a.test.js', 'README.md', 'src/old.js']);
	assert.strictEqual(files.get('src/old.js').note, 'Renamed');
});
