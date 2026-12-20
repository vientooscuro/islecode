'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtemp, mkdir, rm, writeFile } = require('node:fs/promises');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { withFormatters } = require('./rust');

test('Rust LLDB loads toolchain printers before user overrides and supports legacy registrations', async t => {
	const root = await mkdtemp(join(tmpdir(), 'rust tools '));
	t.after(() => rm(root, { recursive: true, force: true }));
	const dir = join(root, 'lib', 'rustlib', 'etc');
	await mkdir(dir, { recursive: true });
	const config = { compiler: 'custom-rustc', initCommands: ['type category disable Rust'] };
	const run = async (...args) => {
		assert.deepEqual(args, [config.compiler, ['--print', 'sysroot'], root]);
		return root + '\r\n';
	};
	assert.equal(await withFormatters(config, root, run), config);
	await writeFile(join(dir, 'lldb_lookup.py'), '');
	const current = await withFormatters(config, root, run);
	assert.equal(current.initCommands.length, 2);
	assert.match(current.initCommands[0], /^command script import ".*lldb_lookup\.py"$/);
	assert.equal(current.initCommands[1], config.initCommands[0]);
	assert.deepEqual(await withFormatters(current, root, run), current);
	await writeFile(join(dir, 'lldb_commands'), '');
	const old = await withFormatters(config, root, run);
	assert.match(old.initCommands[1], /^command source .*"[^"]*lldb_commands"$/);
	assert.equal(old.initCommands[2], config.initCommands[0]);
});

test('Rust debug remains available without rustc and skips discovery on opt-out', async () => {
	let calls = 0;
	const unavailable = async () => { calls++; throw new Error('missing rustc'); };
	for (const config of [{ rustFormatters: false }, { noDebug: true }, {}]) {
		assert.equal(await withFormatters(config, __dirname, unavailable), config);
	}
	assert.equal(calls, 1);
});

test('Rust discovery ignores sysroots containing LLDB expressions or newlines', async t => {
	if (process.platform === 'win32') return t.skip('invalid Windows directory names');
	const root = await mkdtemp(join(tmpdir(), 'rust tools '));
	t.after(() => rm(root, { recursive: true, force: true }));
	for (const name of ['`1+1`', 'a\nb']) {
		const path = join(root, name);
		const dir = join(path, 'lib', 'rustlib', 'etc');
		await mkdir(dir, { recursive: true });
		await writeFile(join(dir, 'lldb_lookup.py'), '');
		assert.deepEqual(await withFormatters({}, root, async () => path), {});
	}
});
