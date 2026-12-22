'use strict';
// Which group a plan belongs to, and how its age reads.

const DAY = 24 * 3600_000;
const STALE = 30 * DAY;
const RECENT = 2 * DAY;
const DONE = new Set(['done', 'complete', 'completed', 'implemented', 'shipped']);
const DROPPED = new Set(['abandoned', 'archived', 'cancelled', 'canceled', 'superseded', 'obsolete']);
const ACTIVE = new Set(['active', 'in-progress', 'in progress', 'wip']);

function group({ status, done, total }, touched, now) {
	if (DONE.has(status) || (done === total && !DROPPED.has(status))) {
		return 'done';
	}
	if (DROPPED.has(status) || now - touched > STALE) {
		return 'stale';
	}
	return done || ACTIVE.has(status) || now - touched < RECENT ? 'progress' : 'notStarted';
}

function age(touched, now) {
	const ms = Math.max(0, now - touched);
	if (ms < 3600_000) {
		return `${Math.floor(ms / 60_000)}m`;
	}
	return ms < DAY ? `${Math.floor(ms / 3600_000)}h` : `${Math.floor(ms / DAY)}d`;
}

module.exports = { group, age };
