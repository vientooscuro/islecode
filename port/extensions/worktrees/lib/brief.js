'use strict';
// Read-only facts for Pull Request Brief: whether this worktree would conflict with the default branch.
const { scan, findRepository } = require('./worktrees');
const { createConflicts } = require('./conflicts');

async function brief(folder, { storage, signal } = {}) {
	const repo = await findRepository(folder, { signal });
	if (!repo) {
		return undefined;
	}
	const { items } = await scan([repo.root], { signal, only: repo.root, processes: async () => [] });
	const comparer = createConflicts({ storage });
	try {
		const { base, conflicts, sides } = await comparer.analyze(repo, items, { signal });
		return { base: base?.label, files: conflicts.flatMap(conflict => conflict.files), uncommitted: Boolean(sides[0]?.uncommitted), commitsOnly: Boolean(sides[0]?.commitsOnly) };
	} finally {
		await comparer.dispose();
	}
}

module.exports = { brief };
