'use strict';
const fs = require('fs/promises');
const claude = require('./claude');
const codex = require('./codex');
const repo = require('./repo');
const { findings } = require('./findings');

/** Everything about one folder. `env` is `{ home, managed, trusted, claudeHome?, codexHome? }`. */
async function scan(folder, env) {
	const root = await fs.realpath(folder).catch(() => folder);
	const errors = [];
	const [claudeFiles, codexFiles, committed] = await Promise.all([claude.read(root, env, errors), codex.read(root, env, errors), repo.collect(root, env, errors)]);
	// In the home folder the "project" files are the user's own.
	if (root === env.home) {
		delete claudeFiles.project;
	}
	const merged = claude.evaluate(root, claudeFiles);
	const codexState = codex.evaluate(root, codexFiles);
	const found = await findings({ root, env, claude: merged, codex: codexState, localTracked: committed.localTracked, errors });
	return { root, claude: merged, codex: codexState, repo: committed.items, findings: found };
}

module.exports = { scan };
