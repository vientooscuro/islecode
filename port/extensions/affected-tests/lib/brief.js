'use strict';
// Read-only facts for Pull Request Brief: the last recorded run and whether the code still has the state it ran on.
const repo = require('./repo');

async function brief(last, { signal } = {}) {
	if (!last) {
		return undefined;
	}
	const current = await repo.fingerprint(last.root, last.base, signal).catch(() => '');
	return { run: structuredClone(last), outdated: current !== last.fingerprint };
}

module.exports = { brief };
