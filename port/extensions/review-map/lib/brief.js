'use strict';
// Read-only facts for Pull Request Brief: the branch against its merge base, nothing remembered or changed.
const { collect } = require('./collect');

async function brief(folder, { baseBranch = '', signal } = {}) {
	const { root, label, noBranch, files, omitted, cut } = await collect(folder, { mode: 'branch', baseBranch, signal });
	return {
		root,
		label,
		noBranch,
		omitted,
		cut,
		files: files.map(({ path, status, group, added, removed, binary, note, signals, hunks }) => ({
			path,
			status,
			group,
			added,
			removed,
			binary,
			note,
			line: hunks[0]?.line,
			signals: signals.map(({ id, label, line, detail, short }) => ({ id, label, line, detail, short })),
		})),
	};
}

module.exports = { brief };
