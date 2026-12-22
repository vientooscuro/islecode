'use strict';
const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const path = require('node:path');
const { localFolder, leaf } = require('./catalog-files');
const { assetKind, open, viewOf } = require('./xcassets');
const { mimeOf, raster } = require('../xcode-storyboard/lib/asset-raster');

const MAX_DEPTH = 16;
const MAX_GROUPS = 512;
const MAX_SETS = 1500;
const MAX_VISITS = 12000;
const MB = 1024 * 1024;
const order = new Intl.Collator('en', { numeric: true });

async function regular(file) {
	const stat = await fs.lstat(file);
	if (!stat.isFile() || await fs.realpath(file) !== file) throw new Error('Invalid asset file.');
	return stat;
}

// Group Contents.json describes the group itself. Only package directories
// contribute rows, including packages the visual editor cannot edit yet.
async function indexCatalog(folder, workspace, signal) {
	signal?.throwIfAborted();
	const root = await localFolder(folder, workspace);
	if (!path.basename(root).endsWith('.xcassets')) throw new Error('Choose an .xcassets folder.');
	const entries = [];
	const groups = [{ dir: root, group: '', depth: 0 }];
	let truncated = false;
	let visits = 0;
	scan: for (const { dir, group, depth } of groups) {
		signal?.throwIfAborted();
		try {
			if (await fs.realpath(dir) !== dir) continue;
			for await (const item of await fs.opendir(dir)) {
				signal?.throwIfAborted();
				if (++visits > MAX_VISITS) {
					truncated = true;
					break scan;
				}
				if (!item.isDirectory() || !leaf(item.name)) continue;
				const ext = path.extname(item.name);
				const child = path.join(dir, item.name);
				if (!ext) {
					if (groups.length >= MAX_GROUPS || depth >= MAX_DEPTH) truncated = true;
					else groups.push({ dir: child, group: path.posix.join(group, item.name), depth: depth + 1 });
					continue;
				}
				if (ext === '.xcassets') continue;
				try {
					await regular(path.join(child, 'Contents.json'));
				} catch {
					continue;
				}
				if (entries.length >= MAX_SETS) {
					truncated = true;
					break scan;
				}
				const file = path.join(folder, group, item.name, 'Contents.json');
				entries.push({ name: path.basename(item.name, ext), group, kind: assetKind(file) ?? 'other', file });
			}
		} catch (error) {
			signal?.throwIfAborted();
			if (dir === root) throw error;
			truncated = true;
		}
	}
	signal?.throwIfAborted();
	entries.sort((a, b) => order.compare(a.group, b.group) || order.compare(a.name, b.name) || order.compare(a.kind, b.kind));
	return { entries, truncated };
}

async function readSmall(file, limit, signal, known) {
	signal?.throwIfAborted();
	const before = known ?? await regular(file);
	if (before.size > limit) throw new Error('Asset is too large.');
	const handle = await fs.open(file, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
	try {
		const stat = await handle.stat();
		if (stat.ino !== before.ino || stat.dev !== before.dev || stat.size !== before.size) throw new Error('Asset changed.');
		signal?.throwIfAborted();
		// Keep the read bounded even if another process appends after stat.
		const bytes = Buffer.alloc(stat.size);
		const result = await handle.read(bytes, 0, bytes.length, 0);
		if (result.bytesRead !== stat.size || await fs.realpath(file) !== file) throw new Error('Asset changed.');
		return bytes;
	} finally {
		await handle.close();
	}
}

function colorFor(colors, theme) {
	const candidates = colors.filter(c => c.hex && (!c.ap.length || c.ap.every(tag => tag === theme || tag === 'high')));
	const score = c => (c.ap.includes('high') ? 4 : 0) + (c.ap.includes(theme) ? 0 : 2) + (c.idiom === 'universal' ? 0 : 1);
	return candidates.sort((a, b) => score(a) - score(b))[0]?.hex;
}

const ICON_PIXELS = 64;

async function imageFor(images, dir, folder, icon, signal) {
	const result = { count: images.length };
	const score = i => (i.ap.length ? 4 : 0) + (i.idiom === 'universal' ? 0 : 2) + (i.scale === '1x' ? 0 : 1);
	const tried = new Set();
	// An app icon's slots are one picture in many sizes, and the 20 pixel one is a blur in a row.
	const pixels = i => Number.parseFloat(i.size) * (Number.parseFloat(i.scale) || 1) || 0;
	const small = i => pixels(i) >= ICON_PIXELS ? 0 : 1;
	const order = icon ? (a, b) => small(a) - small(b) || (small(a) ? pixels(b) - pixels(a) : pixels(a) - pixels(b)) || score(a) - score(b) : (a, b) => score(a) - score(b);
	for (const { filename } of images.sort(order)) {
		if (!filename) continue;
		if (!leaf(filename)) {
			result.error = 'Invalid image name.';
			continue;
		}
		if (!mimeOf(filename) || tried.has(filename)) continue;
		tried.add(filename);
		try {
			const data = await readSmall(path.join(dir, filename), 2 * MB, signal);
			signal?.throwIfAborted();
			const image = raster(filename, data);
			if (image && image.pixels <= 2 * MB) return { count: images.length, image: path.join(folder, filename) };
		} catch {
			signal?.throwIfAborted();
		}
		result.error = 'Image preview unavailable.';
		if (tried.size === 3) break;
	}
	return result;
}

async function checkEntry(entry, workspace, signal) {
	signal?.throwIfAborted();
	const { file, group, name, kind } = entry;
	const folder = path.dirname(file);
	const set = path.basename(folder);
	const ext = path.extname(set);
	const parts = group === '' ? [] : group.split('/');
	let catalog = path.dirname(folder);
	if (parts.length > MAX_DEPTH) throw new Error();
	for (const part of parts.reverse()) {
		if (!leaf(part) || path.basename(catalog) !== part || path.extname(part)) throw new Error();
		catalog = path.dirname(catalog);
	}
	if (!path.basename(catalog).endsWith('.xcassets') || !ext || ext === '.xcassets' || !leaf(set) || path.basename(set, ext) !== name ||
		path.basename(file) !== 'Contents.json' || kind !== (assetKind(file) ?? 'other')) throw new Error();
	const dir = await localFolder(folder, workspace);
	const metadata = path.join(dir, 'Contents.json');
	const stat = await regular(metadata);
	signal?.throwIfAborted();
	return { file, folder, dir, metadata, stat, kind };
}

// A picker row can outlive the set it points at. Recheck it immediately before opening.
async function validateEntry(entry, workspace, signal) {
	try {
		return (await checkEntry(entry, workspace, signal)).file;
	} catch {
		signal?.throwIfAborted();
		throw new Error('This asset is no longer available.');
	}
}

async function previewOf(entry, workspace, signal) {
	try {
		const { dir, folder, metadata, stat, kind } = await checkEntry(entry, workspace, signal);
		if (kind === 'other') return {};
		const data = await readSmall(metadata, 128 * 1024, signal, stat);
		signal?.throwIfAborted();
		const doc = open(data.toString('utf8'), kind);
		if (!doc.list || doc.list.m.length > 256 || doc.list.m.some(node => node.t !== 'o')) throw new Error();
		const { colors, images } = viewOf(doc);
		if (colors) return { count: colors.length, light: colorFor(colors, 'light'), dark: colorFor(colors, 'dark') };
		return await imageFor(images, dir, folder, kind === 'appiconset', signal);
	} catch {
		signal?.throwIfAborted();
		return { error: 'Unable to preview this asset.' };
	}
}

module.exports = { indexCatalog, previewOf, validateEntry };
