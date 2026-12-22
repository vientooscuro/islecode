'use strict';
// Signals a process only after it is proven to be the one the person saw.

const { protectedPids } = require('./group');

const GRACE = 5000;

/**
 * `gone`, `changed` (the pid now names another process), `refused` or `sent`.
 * `expected` is the `{ pid, started, uid }` of the row.
 */
async function signal(system, expected, name, { self = process.pid, uid = process.getuid(), kill = process.kill.bind(process) } = {}) {
	const table = await system.table();
	const current = table.get(expected.pid);
	if (!current) {
		return 'gone';
	}
	if (protectedPids(table, self).has(expected.pid) || current.uid !== uid) {
		return 'refused';
	}
	if (current.started !== expected.started || current.uid !== expected.uid) {
		return 'changed';
	}
	try {
		kill(expected.pid, name);
	} catch (error) {
		return error.code === 'ESRCH' ? 'gone' : 'refused';
	}
	return 'sent';
}

/** True when the process is gone within the grace period. */
async function exited(system, expected, { grace = GRACE, step = 250 } = {}) {
	for (let waited = 0; ; waited += step) {
		const current = await system.one(expected.pid);
		if (!current || current.started !== expected.started) {
			return true;
		}
		if (waited >= grace) {
			return false;
		}
		await new Promise(resolve => setTimeout(resolve, step));
	}
}

module.exports = { signal, exited, GRACE };
