'use strict';
// The pairs of two folders: files matched by their path relative to the folder, then the rest by file name where the
// name is unique on both sides. Everything else is listed as unmatched.
const fs = require('node:fs');
const path = require('node:path');
const { kindOf } = require('./media');

/** Hidden folders and the usual build output are not fixtures. */
const SKIPPED_FOLDERS = new Set(['node_modules', '.git', '.svn', '.hg', 'DerivedData']);
const MAX_FILES = 100000;

/** The media files under `root`, as relative paths with '/' separators, sorted; reads folders without blocking. */
async function listMedia(root, { signal } = {}) {
	const found = [];
	const pending = [''];
	while (pending.length) {
		if (signal?.aborted) throw new Error('Cancelled');
		const relative = pending.pop();
		let entries;
		try {
			entries = await fs.promises.readdir(path.join(root, relative), { withFileTypes: true });
		} catch (error) {
			if (relative === '') throw error;
			continue;
		}
		for (const entry of entries) {
			if (entry.name.startsWith('.')) continue;
			const child = relative ? `${relative}/${entry.name}` : entry.name;
			if (entry.isDirectory()) {
				if (!SKIPPED_FOLDERS.has(entry.name)) pending.push(child);
			} else if (entry.isFile() && kindOf(entry.name)) {
				found.push(child);
				if (found.length > MAX_FILES) throw new Error(`${root} has more than ${MAX_FILES} pictures and videos.`);
			}
		}
	}
	return found.sort();
}

/**
 * Matches two lists of relative paths. Returns { pairs: [{ index, name, a, b, kind }], onlyA, onlyB }, the pairs in
 * the order of A's paths. A pair joins two files of the same kind (picture or video) only.
 */
function matchPaths(listA, listB) {
	const pairs = [];
	const restA = [];
	const setB = new Set(listB);
	const usedB = new Set();
	for (const file of listA) {
		if (setB.has(file)) {
			pairs.push({ a: file, b: file, by: 'path' });
			usedB.add(file);
		} else {
			restA.push(file);
		}
	}
	const byName = list => {
		const map = new Map();
		for (const file of list) {
			const name = path.posix.basename(file);
			map.set(name, map.has(name) ? null : file);
		}
		return map;
	};
	const leftB = listB.filter(file => !usedB.has(file));
	const namesA = byName(restA), namesB = byName(leftB);
	const onlyA = [];
	for (const file of restA) {
		const name = path.posix.basename(file);
		const match = namesA.get(name) && namesB.get(name);
		if (match && kindOf(match) === kindOf(file)) {
			pairs.push({ a: file, b: match, by: 'name' });
			usedB.add(match);
		} else {
			onlyA.push(file);
		}
	}
	const order = new Map(listA.map((file, index) => [file, index]));
	pairs.sort((x, y) => order.get(x.a) - order.get(y.a));
	return {
		pairs: pairs.map((pair, index) => ({ index, name: pair.a === pair.b ? pair.a : `${pair.a} ↔ ${pair.b}`, a: pair.a, b: pair.b, by: pair.by, kind: kindOf(pair.a) })),
		onlyA,
		onlyB: listB.filter(file => !usedB.has(file)),
	};
}

async function matchFolders(rootA, rootB, options) {
	const [listA, listB] = await Promise.all([listMedia(rootA, options), listMedia(rootB, options)]);
	return matchPaths(listA, listB);
}

module.exports = { listMedia, matchPaths, matchFolders };
