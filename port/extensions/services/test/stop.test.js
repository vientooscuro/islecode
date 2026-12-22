'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { signal, exited } = require('../lib/stop');

const entry = (pid, ppid, uid = 501, started = 'Tue Dec 22 09:00:00 2026') => [pid, { pid, ppid, uid, started }];
const table = new Map([entry(100, 1), entry(200, 100), entry(300, 1), entry(400, 1, 0)]);
const system = { table: async () => table, one: async pid => table.get(pid) };

test('a signal is sent only to the process that was shown', async () => {
	const sent = [];
	const options = { self: 200, uid: 501, kill: (pid, name) => sent.push([pid, name]) };
	const of = (pid, extra = {}) => ({ pid, uid: 501, started: 'Tue Dec 22 09:00:00 2026', ...extra });
	assert.equal(await signal(system, of(300), 'SIGTERM', options), 'sent');
	assert.equal(await signal(system, of(300, { started: 'Tue Dec 22 08:00:00 2026' }), 'SIGTERM', options), 'changed');
	assert.equal(await signal(system, of(999), 'SIGTERM', options), 'gone');
	for (const pid of [200, 100]) {
		assert.equal(await signal(system, of(pid), 'SIGTERM', options), 'refused', `self or ancestor ${pid}`);
	}
	assert.equal(await signal(system, of(400, { uid: 0 }), 'SIGKILL', options), 'refused');
	const one = new Map([entry(1, 0), entry(0, 0), ...table]);
	for (const pid of [0, 1]) {
		assert.equal(await signal({ table: async () => one }, of(pid), 'SIGTERM', options), 'refused');
	}
	assert.deepEqual(sent, [[300, 'SIGTERM']]);
});

test('waiting ends when the pid is free or reused', async () => {
	const fast = { grace: 20, step: 5 };
	assert.equal(await exited(system, { pid: 300, started: 'Tue Dec 22 09:00:00 2026' }, fast), false);
	assert.equal(await exited(system, { pid: 300, started: 'another' }, fast), true);
	assert.equal(await exited(system, { pid: 999 }, fast), true);
});
