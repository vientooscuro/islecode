'use strict';
// Inventory names once per document, never turn a name from Interface Builder into a path.
// A catalog group contributes to a name only when it opts into "Provides Namespace".
const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const path = require('node:path');
const { mimeOf, raster } = require('./asset-raster');

const SKIP = new Set(['node_modules', 'Pods', 'Carthage', 'DerivedData', 'build', 'Build', 'dist', 'target']);
const BUNDLE = /\.(?:xcodeproj|xcworkspace|framework|app|bundle|dSYM|xcframework|playground|imageset|colorset|appiconset|symbolset|dataset|launchimage|iconset)$/i;
const MAX_ENTRIES = 20000;
const MAX_DIRECTORIES = 1600;
const MAX_DEPTH = 24;
const MB = 1024 * 1024;

const local = uri => uri?.scheme === 'file' && !uri.authority && typeof uri.fsPath === 'string' && path.isAbsolute(uri.fsPath) && !uri.fsPath.includes('\0');
const inside = (root, file) => file.startsWith(root + path.sep);
const leaf = name => typeof name === 'string' && name.length > 0 && name.length <= 255 && !name.startsWith('.') && !/[/\\:\x00-\x1f]/.test(name);
const imageName = name => leaf(name) && Boolean(mimeOf(name));

function add(map, name, entry) {
	const key = name.normalize();
	if (map.has(key) && map.get(key) !== entry) {
		map.set(key, null); // A duplicate in another set or folder is ambiguous.
	} else {
		map.set(key, entry);
	}
}

function standalone(groups, images, dir, filename) {
	const ext = path.extname(filename);
	const stem = path.basename(filename, ext);
	const base = stem.replace(/@[123]x$/i, '');
	const key = path.join(dir, base + ext);
	let group = groups.get(key);
	if (!group) {
		group = { dir, slots: [] };
		groups.set(key, group);
		add(images, base, group);
		add(images, base + ext, group);
	}
	const slot = { filename, scale: stem === base ? '1x' : stem.slice(-2).toLowerCase() };
	group.slots.push(slot);
	if (stem !== base) add(images, filename, { dir, slots: [slot] });
}

async function indexAssets(root, document, current) {
	if (!local(root) || !local(document) || !/\.(storyboard|xib)$/i.test(document.fsPath)) return;
	const folder = path.resolve(root.fsPath);
	const file = path.resolve(document.fsPath);
	if (!inside(folder, file) || !current()) return;
	const base = await fs.realpath(folder);
	if (base === path.parse(base).root || await fs.realpath(file) !== path.join(base, path.relative(folder, file))) return;

	const images = new Map();
	const colors = new Map();
	const groups = new Map();
	const cache = new Map();
	let readBudget = 16 * MB;
	let encodedBudget = 8 * MB;
	let pixelBudget = 16 * 1024 * 1024;
	let fileBudget = 1024;

	async function read(file, limit) {
		// Reject linked parents as well as linked files, including replacements since indexing.
		if (!current() || !inside(base, file) || --fileBudget < 0 || await fs.realpath(file) !== file) return;
		const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		try {
			const stat = await handle.stat();
			if (!stat.isFile() || !stat.size || stat.size > limit || await fs.realpath(file) !== file) return;
			if (!current() || stat.size > readBudget) return;
			readBudget -= stat.size;
			// Bound the actual read too, in case the file grows after stat.
			const bytes = Buffer.alloc(stat.size);
			const result = await handle.read(bytes, 0, bytes.length, 0);
			return result.bytesRead === bytes.length ? bytes : undefined;
		} finally {
			await handle.close();
		}
	}

	async function contents(dir, optional = false) {
		try {
			const data = await read(path.join(dir, 'Contents.json'), 128 * 1024);
			return data && JSON.parse(data.toString('utf8'));
		} catch (error) {
			if (optional && error.code === 'ENOENT') return {};
			return undefined;
		}
	}

	async function encode(file) {
		const bytes = await read(file, Math.min(3 * MB, encodedBudget));
		const image = raster(file, bytes);
		if (!image || !current() || image.pixels > pixelBudget) return;
		const prefix = `data:image/${image.mime};base64,`;
		const length = prefix.length + 4 * Math.ceil(bytes.length / 3);
		if (length > encodedBudget) return;
		encodedBudget -= length;
		pixelBudget -= image.pixels;
		return prefix + bytes.toString('base64');
	}

	function image(dir, filename) {
		if (!imageName(filename)) return;
		const file = path.join(dir, filename);
		if (!cache.has(file)) cache.set(file, encode(file).catch(() => undefined));
		return cache.get(file);
	}

	const queue = [{ dir: base, depth: 0 }];
	let entries = 0;
	for (let i = 0; i < queue.length; i++) {
		const { dir, depth, namespace } = queue[i];
		if (!current()) return;
		if (await fs.realpath(dir) !== dir) continue;
		const listing = await fs.opendir(dir);
		for await (const entry of listing) {
			// Never serve a partial inventory: an unseen sibling could have the same name.
			if (++entries > MAX_ENTRIES || !current()) return;
			const name = entry.name;
			if (!leaf(name) || entry.isSymbolicLink()) continue;
			if (entry.isFile() && namespace === undefined && mimeOf(name)) {
				standalone(groups, images, dir, name);
			}
			if (!entry.isDirectory()) continue;
			const child = path.join(dir, name);
			if (namespace !== undefined) {
				const match = /^(.+)\.(imageset|colorset)$/.exec(name);
				if (match) {
					add(match[2] === 'imageset' ? images : colors, namespace + match[1], { dir: child });
					continue;
				}
			}
			if (BUNDLE.test(name) || (namespace === undefined && SKIP.has(name))) continue;
			if (depth >= MAX_DEPTH || queue.length >= MAX_DIRECTORIES) return;
			let prefix;
			if (namespace !== undefined) {
				const meta = await contents(child, true);
				if (!meta) continue;
				prefix = meta.properties?.['provides-namespace'] === true ? `${namespace}${name}/` : namespace;
			} else if (name.endsWith('.xcassets')) {
				prefix = '';
			}
			queue.push({ dir: child, depth: depth + 1, namespace: prefix });
		}
	}
	return { images, colors, contents, image };
}

module.exports = { indexAssets, imageName };
