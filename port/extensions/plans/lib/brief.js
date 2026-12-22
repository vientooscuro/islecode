'use strict';
// Read-only facts for Pull Request Brief: the plan steps that are ticked at HEAD and were not at the base.
const { git } = require('./git');
const { parse } = require('./parse');

const MAX_FILES = 50;

/** `[{path, title, steps: [{line, text}]}]` for the commits `base..HEAD`. */
async function brief(folder, { base, signal } = {}) {
	if (!/^[0-9a-f]{7,64}$/.test(base ?? '')) {
		return [];
	}
	const options = { signal };
	const changed = await git(folder, ['--no-literal-pathspecs', 'diff', '--no-ext-diff', '--no-textconv', '--name-only', '--no-renames', '--diff-filter=AM', '-z', base, 'HEAD', '--', ':(icase)*.md', ':(icase)*.markdown'], options);
	const plans = [];
	for (const file of (changed?.split('\0').filter(Boolean) ?? []).slice(0, MAX_FILES)) {
		signal?.throwIfAborted();
		const at = async rev => parse((await git(folder, ['show', '--no-textconv', '--no-ext-diff', `${rev}:${file}`], options)) ?? '');
		const [before, after] = [await at(base), await at('HEAD')];
		// By text, as lines move; two equal steps need two ticks.
		const ticked = new Map();
		for (const task of before.tasks) {
			if (task.checked) {
				ticked.set(task.text, (ticked.get(task.text) ?? 0) + 1);
			}
		}
		const steps = [];
		for (const task of after.tasks) {
			if (!task.checked) {
				continue;
			}
			if (ticked.get(task.text)) {
				ticked.set(task.text, ticked.get(task.text) - 1);
			} else {
				steps.push({ line: task.line + 1, text: task.text });
			}
		}
		if (steps.length) {
			plans.push({ path: file, title: after.title, steps });
		}
	}
	return plans;
}

module.exports = { brief };
