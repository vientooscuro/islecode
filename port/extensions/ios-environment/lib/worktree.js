'use strict';
const path = require('node:path');

/** A path inside `base` from a relative setting value, or undefined for an absolute path or one that climbs out. */
function inside(base, relative) {
	if (typeof relative !== 'string' || !relative.trim() || path.isAbsolute(relative)) return undefined;
	const resolved = path.resolve(base, relative);
	return resolved.startsWith(base.endsWith(path.sep) ? base : base + path.sep) ? resolved : undefined;
}

/**
 * The steps of `rscode.environment.worktreeSetup` for the linked worktree `here` of the main checkout `main`.
 * `exists(path)` answers from a stat done by the caller. Copies of targets already present are left out, so the setup
 * never overwrites; a copy whose source is missing, or an entry that is not one of the two shapes, is `invalid`.
 */
function plan(entries, { main, here, exists }) {
	const steps = { copies: [], commands: [], present: [], invalid: [] };
	for (const entry of Array.isArray(entries) ? entries : []) {
		if (entry && typeof entry.run === 'string' && entry.run.trim()) {
			steps.commands.push(entry.run.trim());
			continue;
		}
		const from = main && inside(main, entry?.copy);
		const to = inside(here, entry?.to ?? entry?.copy);
		if (!from || !to) {
			steps.invalid.push({ entry, reason: 'needs a relative "copy" path inside the main checkout, or a "run" command' });
		} else if (exists(to)) {
			steps.present.push({ from, to });
		} else if (!exists(from)) {
			steps.invalid.push({ entry, reason: `${entry.copy} is missing in the main checkout` });
		} else {
			steps.copies.push({ from, to });
		}
	}
	return steps;
}

/** The paths `plan` needs a stat for. */
function pathsToCheck(entries, { main, here }) {
	const paths = [];
	for (const entry of Array.isArray(entries) ? entries : []) {
		if (typeof entry?.copy !== 'string') continue;
		const from = main && inside(main, entry.copy);
		const to = inside(here, entry.to ?? entry.copy);
		if (from) paths.push(from);
		if (to) paths.push(to);
	}
	return paths;
}

/** The main checkout of a linked worktree: the first entry of `git worktree list`, unless the repository is bare. */
function mainCheckout(list) {
	const first = list[0];
	return first && !first.bare ? first.path : undefined;
}

module.exports = { inside, plan, pathsToCheck, mainCheckout };
