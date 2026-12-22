'use strict';
// Read-only facts for Pull Request Brief: what the branch added, without the online check and without ignored findings.
const { scanRepository } = require('./repository');
const { arrange } = require('./compare');

async function brief(folder, { ignored = [], signal, home, env } = {}) {
	const scanned = await scanRepository(folder, { signal, home, env });
	const { added, major, transitive } = arrange(scanned, new Set(ignored));
	return { root: scanned.root, ref: scanned.ref, added, major, transitive, problems: scanned.problems };
}

module.exports = { brief };
