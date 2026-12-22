'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { parsePs } = require('../lib/parse');
const { describe } = require('../lib/names');
const { buildRows, ancestors, protectedPids, startedBy } = require('../lib/group');

const table = parsePs(readFileSync(join(__dirname, 'fixtures', 'ps.txt'), 'utf8'));
const HOME = '/home/dev';
const places = [
	{ path: '/home/dev/shop', here: true, repository: '/home/dev/shop', branch: '' },
	{ path: '/home/dev/shop/.worktrees/cart', here: false, repository: '/home/dev/shop', branch: 'cart' },
];

const proc = (pid, ppid, command, uid = 501) => [pid, { pid, ppid, uid, rss: 1024, cpu: 0, started: 'Tue Dec 22 09:00:00 2026', command }];
const socket = (pid, ...ports) => ({ pid, program: '', sockets: ports.map(port => ({ host: '*', port })) });
const rowsOf = (processes, cwds, extra = {}) => buildRows(
	{ listening: processes.map(([pid, , ports]) => socket(pid, ...ports)), table: new Map(processes.map(([pid, args]) => proc(pid, ...args))), cwds: new Map(cwds), ...extra },
	{ self: 9999, uid: 501, home: HOME, places },
);

test('names come from the command', () => {
	const cases = [
		['node /w/node_modules/.bin/vite', 'Vite'],
		['next-server (v15.1.0)', 'Next.js'],
		['/usr/bin/python3 manage.py runserver', 'Django'],
		['node server.js', 'node server.js'],
		['/usr/bin/python3.13 -m http.server 8000', 'Python HTTP Server'],
		['java -Xmx1g -jar build/api.jar', 'java api.jar'],
		['postgres: checkpointer', 'PostgreSQL'],
		['/Applications/Redis.app/Contents/MacOS/redis-server *:6379', 'Redis'],
		['/opt/bin/thing --serve', 'thing'],
	];
	for (const [command, name] of cases) {
		assert.equal(describe(command).name, name, command);
	}
	assert.equal(describe('/w/target/debug/api', '/usr/bin/cargo run --release').name, 'cargo run');
});

test('ancestry stops at pid 1 and protects the app chain', () => {
	assert.deepEqual(ancestors(table, 4100).map(entry => entry.pid), [4090, 4050, 4000, 500]);
	assert.deepEqual([...protectedPids(table, 510)].sort((a, b) => a - b), [0, 1, 500, 510]);
	const app = new Map([...table, proc(520, 1, '/Applications/Example.app/Contents/Helpers/indexer')]);
	assert.ok(protectedPids(app, 510).has(520), "the app's other helpers");
	const loop = new Map([proc(5, 6, 'a'), proc(6, 5, 'b')]);
	assert.deepEqual(ancestors(loop, 5).map(entry => entry.pid), [6]);
});

test('who started it: an agent before the terminal, then a shell, then nobody', () => {
	assert.deepEqual(startedBy(table, 4100, new Set([4000]), true), { by: 'Claude Code', terminal: 4000 });
	assert.deepEqual(startedBy(table, 4050, new Set([4000]), true), { by: 'IsleCode Terminal', terminal: 4000 });
	assert.deepEqual(startedBy(table, 4050, new Set(), true), { by: 'Shell', terminal: undefined });
	assert.equal(startedBy(table, 4200, new Set(), true).by, 'orphaned');
	assert.equal(startedBy(table, 4200, new Set(), false).by, '');
	const linux = new Map([proc(900, 1, '/usr/lib/systemd/systemd --user'), proc(901, 900, 'node s.js')]);
	assert.equal(startedBy(linux, 901, new Set(), true).by, 'orphaned');
});

test('grouping by working directory, the longest worktree first', () => {
	const rows = rowsOf(
		[
			[10, [1, 'node server.js'], [3000]],
			[11, [1, 'node server.js'], [3001]],
			[12, [1, 'node server.js'], [3002]],
			[13, [1, '/System/Library/CoreServices/ControlCenter'], [7000]],
			[14, [1, '/opt/homebrew/bin/redis-server *:6379'], [6379]],
			[15, [1, '/Applications/Chat.app/Contents/MacOS/Chat Helper'], [9000]],
		],
		[[10, '/home/dev/shop'], [11, '/home/dev/shop/.worktrees/cart'], [12, '/home/dev/blog'], [13, '/'], [14, '/opt/homebrew/var'], [15, '/']],
	);
	assert.deepEqual(rows.map(row => [row.pid, row.group, row.branch, row.by, row.copies]), [
		[10, 'project', '', 'orphaned', 2],
		[11, 'worktree', 'cart', 'orphaned', 2],
		[12, 'other', '', 'orphaned', 1],
		[14, 'other', '', '', 1],
		[13, 'system', '', '', 1],
		[15, 'system', '', '', 1],
	].sort((a, b) => rows.findIndex(row => row.pid === a[0]) - rows.findIndex(row => row.pid === b[0])));
});

test('workers merge into their parent, other users and the app cannot be stopped', () => {
	const rows = buildRows(
		{
			listening: [socket(20, 8000), socket(21, 8000), socket(30, 8100), socket(40, 8200)],
			table: new Map([proc(20, 1, 'gunicorn app:app'), proc(21, 20, 'gunicorn app:app'), proc(30, 1, 'nginx', 0), proc(40, 1, '/Apps/editor'), proc(41, 40, 'bun host.js')]),
			cwds: new Map(),
		},
		{ self: 41, uid: 501, home: HOME, places },
	);
	assert.deepEqual(rows.map(row => [row.pid, row.canStop]), [[20, true], [30, false], [40, false]]);
});

test('containers replace the ports of the docker proxy and follow their compose folder', () => {
	const rows = rowsOf([[50, [1, '/Applications/Docker.app/Contents/MacOS/com.docker.backend services'], [5433]]], [], {
		containers: [{ id: 'abc', name: 'db', image: 'postgres:17', ports: [5433], cwd: '/home/dev/shop' }],
	});
	assert.deepEqual(rows.map(row => [row.name, row.group]), [['db', 'project']]);
});

test('a row never names itself after a secret or carries link syntax', () => {
	const [secret, link] = rowsOf(
		[[60, [1, 'node --token hunter2'], [3000]], [61, [1, 'node [a](command:x).js'], [3001]]],
		[[60, '/home/dev/shop'], [61, '/home/dev/x(1)']],
	);
	assert.equal(secret.name, 'node');
	assert.doesNotMatch(`${secret.command}`, /hunter2/);
	assert.doesNotMatch(`${link.name} ${link.command} ${link.cwd}`, /[[\]()]/);
	assert.equal(link.root, '/home/dev/x(1)');
});
