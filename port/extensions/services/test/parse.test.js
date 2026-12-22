'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const parse = require('../lib/parse');

const fixture = name => readFileSync(join(__dirname, 'fixtures', name), 'utf8');

test('lsof listening sockets and working directories', () => {
	const found = parse.parseLsofListen(fixture('lsof-listen.txt'));
	assert.deepEqual(found.map(entry => [entry.pid, entry.program, entry.sockets.map(socket => `${socket.host} ${socket.port}`)]), [
		[4100, 'node', ['* 5173', '::1 5173']],
		[4200, 'postgres', ['127.0.0.1 5432']],
		[4300, 'ControlCe', ['* 7000']],
	]);
	assert.deepEqual([...parse.parseLsofCwd('p4100\nfcwd\nn/work/shop\np4200\nfcwd\nn/opt/data dir\n')], [[4100, '/work/shop'], [4200, '/opt/data dir']]);
});

test('ss sockets, with the ports of other users apart', () => {
	const { listening, hidden } = parse.parseSs(fixture('ss.txt'));
	assert.deepEqual(listening.map(entry => [entry.pid, entry.sockets.map(socket => socket.port)]), [[812, [3000, 3000]], [900, [5432]], [901, [5432]]]);
	assert.deepEqual([...hidden], [53]);
});

test('ps rows with a padded day and a comma decimal', () => {
	const table = parse.parsePs(fixture('ps.txt'));
	assert.equal(table.size, 8);
	assert.deepEqual(table.get(4100), {
		pid: 4100, ppid: 4090, uid: 501, rss: 245760 * 1024, cpu: 12.5, started: 'Tue Dec 8 09:03:01 2026',
		command: 'node /work/shop/node_modules/.bin/vite --port 5173',
	});
	assert.equal(parse.startedAt('Tue Dec 8 09:03:01 2026'), new Date(2026, 11, 8, 9, 3, 1).getTime());
});

test('environment names only, never a value or a fragment of one', () => {
	const command = 'node server.js';
	const names = parse.envNamesFromPs(`${command} PATH=/bin:/usr/bin API_TOKEN=abc123 NOTE=two words c2VjcmV0== http_proxy=x`, command);
	assert.deepEqual(names, ['API_TOKEN', 'NOTE', 'PATH', 'http_proxy']);
	assert.deepEqual(parse.envNamesFromPs('other command A=1', command), []);
	assert.deepEqual(parse.envNamesFromProc('HOME=/home/x\0token=1\0junk\0'), ['HOME', 'token']);
});

test('git worktrees and published docker ports', () => {
	assert.deepEqual(parse.parseWorktrees('worktree /work/shop\nHEAD 1\nbranch refs/heads/main\n\nworktree /work/shop-fix\nHEAD 2\ndetached\n'), [
		{ path: '/work/shop', branch: 'main' },
		{ path: '/work/shop-fix', branch: 'detached' },
	]);
	const container = (id, name, ports, cwd = '') => JSON.stringify({ id, name, image: 'img', ports, cwd });
	const db = 'a'.repeat(64);
	const range = '0123456789ab';
	const text = [
		container(db, 'shop\tdb\n1', '0.0.0.0:5433->5432/tcp, :::5433->5432/tcp', '/work/shop'),
		container('b'.repeat(12), 'idle', '6379/tcp'),
		container(range, 'range', '0.0.0.0:8000-8001->8000-8001/tcp'),
		container('--all', 'flag', '0.0.0.0:1->1/tcp'),
		'not json',
		'null',
	].join('\n');
	assert.deepEqual(parse.parseDocker(text), [
		{ id: db, name: 'shop\tdb\n1', image: 'img', ports: [5433], cwd: '/work/shop' },
		{ id: range, name: 'range', image: 'img', ports: [8000, 8001], cwd: undefined },
	]);
});
