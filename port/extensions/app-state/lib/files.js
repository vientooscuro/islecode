'use strict';
// The app's containers as a tree: a folder is listed when it is expanded (fs.promises, at most MAX_ENTRIES entries),
// the sizes of its subfolders come from one `du -k -d 1` in a child. Every path the page sends back is checked to be
// inside one of the app's containers before anything opens, reveals or deletes it.
const { join, resolve, sep, basename } = require('node:path');
const { isStore, isRealm } = require('./sqlite');

const MAX_ENTRIES = 2000;
// The container manager's own file: deleting it orphans the container.
const METADATA = '.com.apple.mobile_container_manager.metadata.plist';

/** The tree's roots: the data container, then each app group container. */
function roots(app) {
	const list = [];
	if (app.data) list.push({ kind: 'dir', name: 'Data', path: app.data, root: true, detail: 'Data container' });
	for (const group of app.groups ?? []) list.push({ kind: 'dir', name: group.id, path: group.path, root: true, detail: 'App group container' });
	return list;
}

/** Whether `path` is one of the roots or inside one. `strict` leaves the roots themselves out. */
function inside(path, rootPaths, { strict = false } = {}) {
	if (typeof path !== 'string' || !path || path.includes('\u0000')) return false;
	const target = resolve(path);
	return rootPaths.some(root => {
		const base = resolve(root);
		return (!strict && target === base) || target.startsWith(base.endsWith(sep) ? base : base + sep);
	});
}

const kindOf = entry => (entry.isSymbolicLink() ? 'link' : entry.isDirectory() ? 'dir' : 'file');

/** A folder's entries as { kind, name, path, size?, mtime, store?, realm? }, folders first, then by name. */
async function listFolder(path, fs, limit = MAX_ENTRIES) {
	const entries = await fs.readdir(path, { withFileTypes: true });
	const kept = entries.sort((a, b) => (a.isDirectory() === b.isDirectory() ? a.name.localeCompare(b.name) : a.isDirectory() ? -1 : 1)).slice(0, limit);
	const nodes = await Promise.all(kept.map(async entry => {
		const child = join(path, entry.name);
		const node = { kind: kindOf(entry), name: entry.name, path: child };
		try {
			const stat = await fs.lstat(child);
			node.mtime = stat.mtimeMs;
			if (node.kind !== 'dir') node.size = stat.size;
		} catch {}
		if (node.kind === 'file' && isStore(entry.name)) node.store = true;
		if (isRealm(entry.name)) node.realm = true;
		if (entry.name === METADATA) node.system = true;
		return node;
	}));
	return { entries: nodes, truncated: Math.max(0, entries.length - kept.length) };
}

/** The sizes in bytes of a folder's subfolders, from `du -k -d 1` output. */
function parseDu(text) {
	const sizes = new Map();
	for (const line of text.split('\n')) {
		const match = /^(\d+)\t(.+)$/.exec(line);
		if (match) sizes.set(resolve(match[2]), Number(match[1]) * 1024);
	}
	return sizes;
}

/** Adds the subfolders' sizes to a listing (a du in a child, at most 20 s); a folder du cannot read keeps none. */
async function addSizes(path, listing, capture) {
	if (!listing.entries.some(entry => entry.kind === 'dir')) return listing;
	const result = await capture('du', ['-k', '-d', '1', path], { timeoutMs: 20000 });
	const sizes = parseDu(result.stdout ?? '');
	for (const entry of listing.entries) {
		if (entry.kind === 'dir' && sizes.has(resolve(entry.path))) entry.size = sizes.get(resolve(entry.path));
	}
	return listing;
}

/** A listing's fingerprint: the names, kinds, sizes and times, so a poll posts only a folder that changed. */
const fingerprint = listing => listing.entries.map(entry => `${entry.name}\u0000${entry.kind}\u0000${entry.size ?? ''}\u0000${entry.mtime ?? ''}`).join('\n') + `\n${listing.truncated}`;

/** Total size in bytes of folders, from one `du -sk` in a child. */
async function totalSize(paths, capture) {
	if (!paths.length) return 0;
	const result = await capture('du', ['-sk', ...paths], { timeoutMs: 120000 });
	let total = 0;
	for (const line of (result.stdout ?? '').split('\n')) {
		const match = /^(\d+)\t/.exec(line);
		if (match) total += Number(match[1]) * 1024;
	}
	return total;
}

module.exports = { MAX_ENTRIES, METADATA, roots, inside, listFolder, parseDu, addSizes, fingerprint, totalSize, basename };
