'use strict';
// Read-only facts for Pull Request Brief: the migrations the branch adds or edits, with their findings.
const path = require('node:path');
const { stat, readFile } = require('node:fs/promises');
const git = require('./git');
const { check, identify } = require('./check');
const { RULES } = require('./explain');
const { regular } = require('./project');

const MAX_FILES = 200;
const DEFAULTS = { enabled: true, globs: [], disabled: [], maxBytes: 1024 * 1024 };

async function brief(root, { settings = () => DEFAULTS, signal } = {}) {
	const branch = await git.defaultBranch(root, signal);
	// Against the fork point, so what the default branch gained since is not this branch's change.
	const fork = branch && (await git.git(root, ['merge-base', 'HEAD', branch], signal))?.trim();
	const changed = await git.changed(root, fork || branch, signal);
	const cache = new Map();
	const files = [];
	for (const relative of (changed ?? []).slice(0, MAX_FILES)) {
		signal?.throwIfAborted();
		const file = path.join(root, relative);
		const options = { ...DEFAULTS, ...settings(file) };
		const real = await regular(root, file);
		if (!options.enabled || !real || (await stat(real)).size > options.maxBytes || !(await identify(root, file, '', { globs: options.globs, cache }))) {
			continue;
		}
		const text = await readFile(real, 'utf8');
		const result = await check({ ...options, root, file, text, trusted: true, signal, cache });
		if (result) {
			files.push({
				path: relative,
				findings: result.findings.map(({ rule, severity, start, message }) => ({ rule, severity, line: text.slice(0, start).split('\n').length, title: RULES[rule]?.title ?? rule, message })),
			});
		}
	}
	return { files };
}

module.exports = { brief };
