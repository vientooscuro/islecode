'use strict';
// Paths and the reverse walk over an import graph, shared by the selectors.
const path = require('node:path').posix;

const dirOf = file => (file.includes('/') ? file.slice(0, file.lastIndexOf('/')) : '');
const baseName = file => file.slice(file.lastIndexOf('/') + 1);
const under = (dir, file) => dir === '' || file.startsWith(`${dir}/`);
const relative = (dir, file) => (dir ? file.slice(dir.length + 1) : file);
const join = (...parts) => path.join(...parts.filter(Boolean));

/** The closest of `dirs` that holds `file`. */
function owner(dirs, file) {
	for (let dir = dirOf(file); ; dir = dirOf(dir)) {
		if (dirs.has(dir)) {
			return dir;
		}
		if (!dir) {
			return undefined;
		}
	}
}

/** Folders of the files named like one of `names`. */
const dirsWith = (files, names) => new Set([...files].filter(file => names(baseName(file))).map(dirOf));

/** Everything that reaches a start through `imports` (file -> files it imports), each with the file it got there by. */
function reach(imports, starts) {
	const importers = new Map();
	for (const [from, targets] of imports) {
		for (const to of targets) {
			(importers.get(to) ?? importers.set(to, []).get(to)).push(from);
		}
	}
	const found = new Map(starts.map(file => [file, undefined]));
	const queue = [...starts];
	for (let i = 0; i < queue.length; i++) {
		for (const from of importers.get(queue[i]) ?? []) {
			if (!found.has(from)) {
				found.set(from, queue[i]);
				queue.push(from);
			}
		}
	}
	return found;
}

/** "cart.test.ts imports cart.ts", with the files in between. */
function because(found, file) {
	const chain = [];
	for (let at = found.get(file); at !== undefined && chain.length < 4; at = found.get(at)) {
		chain.push(baseName(at));
	}
	return chain.length ? `${baseName(file)} imports ${chain.join(', which imports ')}` : `${baseName(file)} changed`;
}

const some = (list, limit = 6) => (list.length > limit ? [...list.slice(0, limit), `and ${list.length - limit} more`] : list);

module.exports = { dirOf, baseName, under, relative, join, owner, dirsWith, reach, because, some };
