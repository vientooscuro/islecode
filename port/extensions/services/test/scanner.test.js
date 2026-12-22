'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createSystem } = require('../lib/system');
const { mkdirSync, mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { Scanner, delayAfter, projectName } = require('../lib/scanner');

function scanner(system, extra = {}) {
	return new Scanner({ system, folders: () => [], terminals: async () => new Set(), trusted: () => false, onRows: () => {}, home: '/home/dev', self: 1, uid: 501, exec: async () => '', ...extra });
}

test('one reading at a time, and a slow one waits longer', async () => {
	let readings = 0;
	let release;
	const slow = { listening: () => (readings++, new Promise(resolve => (release = resolve))), table: async () => new Map(), cwds: async () => new Map() };
	const one = scanner(slow);
	const both = [one.scan(), one.scan()];
	release({ listening: [], hidden: new Set() });
	await Promise.all(both);
	assert.equal(readings, 1);
	assert.deepEqual([delayAfter(100), delayAfter(2000), delayAfter(60_000)], [3000, 12_000, 60_000]);
});

test('a docker that fails is left alone', async () => {
	let calls = 0;
	const empty = { listening: async () => ({ listening: [], hidden: new Set() }), table: async () => new Map(), cwds: async () => new Map() };
	const one = scanner(empty, { exec: async () => { calls++; throw new Error('timeout'); } });
	await one.scan();
	await one.scan();
	assert.equal(calls, 1);
});

test('the Linux reader uses ss and ps behind the same interface', async () => {
	const calls = [];
	const system = createSystem('linux', async (file, args) => {
		calls.push(file);
		return file === 'ss' ? 'LISTEN 0 1 *:80 *:* users:(("x",pid=7,fd=1))' : '    7     1   501  10  0.0 Tue Dec 22 09:00:00 2026 x';
	});
	assert.equal((await system.listening()).listening[0].pid, 7);
	assert.equal((await system.table()).get(7).command, 'x');
	assert.deepEqual(calls, ['ss', 'ps']);
	assert.equal(createSystem('win32'), undefined);
});

test('another project is named by its repository, the home folder by nothing', async t => {
	const root = mkdtempSync(join(tmpdir(), 'services-name-'));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	mkdirSync(join(root, 'blog', '.git'), { recursive: true });
	mkdirSync(join(root, 'blog', 'web'));
	assert.equal(await projectName(join(root, 'blog', 'web'), root), 'blog');
	assert.equal(await projectName(root, root), '');
});

test('git is run so that the repository cannot make it run anything', async () => {
	const calls = [];
	const empty = { listening: async () => ({ listening: [], hidden: new Set() }), table: async () => new Map(), cwds: async () => new Map() };
	await scanner(empty, { folders: () => ['/nowhere'], trusted: () => true, exec: async (file, args, options) => (calls.push({ file, args, options }), '') }).scan();
	const git = calls.find(call => call.file === 'git');
	assert.deepEqual(git.args.slice(0, 6), ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-c', 'safe.bareRepository=explicit']);
	assert.deepEqual(git.options.env, { GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' });
});
