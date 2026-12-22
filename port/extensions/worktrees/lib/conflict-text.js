'use strict';

const count = (n, one) => `${n} ${one}${n === 1 ? '' : 's'}`;

/** The name a person knows a side by. */
const shown = side => (side.onDefault ? `${side.label.replace(/-worktree$/, '')} (worktree)` : side.label);

/** For each worktree path, what it conflicts with and which files it shares. */
function byPath(analyses) {
	const found = new Map();
	const of = side => {
		if (!found.has(side.path)) {
			found.set(side.path, { conflicts: [], same: [] });
		}
		return found.get(side.path);
	};
	for (const analysis of analyses) {
		for (const kind of ['conflicts', 'same']) {
			for (const entry of analysis[kind]) {
				for (const [side, other] of [[entry.a, entry.b], [entry.b, entry.a]]) {
					if (side.path) {
						of(side)[kind].push({ other: shown(other), entry });
					}
				}
			}
		}
	}
	return found;
}

const conflictsText = conflicts => `conflicts with ${conflicts.map(one => `${one.other} in ${count(one.entry.files.length, 'file')}`).join(', ')}`;

function orderText(analysis, steps) {
	const lines = [`Merge order into ${analysis.base?.label ?? 'the default branch'}`, ''];
	for (const [i, { side, files, later }] of steps.entries()) {
		const why = [
			files.length ? `conflicts in ${count(files.length, 'file')} with what is merged before it: ${files.slice(0, 8).join(', ')}${files.length > 8 ? ', ...' : ''}` : 'merges cleanly',
			later ? `conflicts with ${count(later, 'branch').replace('branchs', 'branches')} still to come` : 'conflicts with no branch still to come',
		];
		const note = side.commitsOnly ? ' (commits only for part of its changes)' : side.uncommitted ? ' (with its uncommitted changes, commit them first)' : '';
		lines.push(`${i + 1}. ${shown(side)}${note}: ${why.join('; ')}.`);
	}
	lines.push('', 'Each step takes the branch with the fewest conflicting files against what is merged so far, then with the fewest conflicting branches left. Steps after a conflict assume it is resolved.');
	if (analysis.skipped) {
		lines.push(`Not checked: ${count(analysis.skipped, 'older worktree')}.`);
	}
	return `${lines.join('\n')}\n`;
}

module.exports = { byPath, conflictsText, orderText, shown };
