'use strict';
// Bounded reading of one folder: its catalogs and what its code asks of them.
const fs = require('node:fs/promises');
const path = require('node:path');
const detect = require('./detect');
const usages = require('./usages');
const { build, reach } = require('./catalog');

const EXCLUDE = '**/{node_modules,.git,dist,build,out,target,vendor,Pods,.build,.next,.nuxt,coverage,DerivedData,.dart_tool}/**';
const LIMITS = { catalogs: 400, sources: 4000, catalogBytes: 4_000_000, sourceBytes: 400_000 };

/**
 * The stat of a regular file of `root` reached through no link, else undefined.
 * The one check before a file is read, shown as a source or written.
 */
async function inside(root, file) {
	const full = path.join(root, file);
	try {
		const stat = await fs.lstat(full);
		return stat.isFile() && await fs.realpath(full) === path.join(await fs.realpath(root), file) ? stat : undefined;
	} catch {
		return undefined;
	}
}

/** `scanned`: a cached scan will do, whose entry has no text any more. */
async function readInside(root, file, limit, cache, scanned = false) {
	const full = path.join(root, file);
	try {
		const stat = await inside(root, file);
		if (!stat || stat.size > limit) {
			return undefined;
		}
		const cached = cache.get(full);
		if (cached?.mtime === stat.mtimeMs && cached.size === stat.size && (cached.text !== undefined || scanned && cached.scan)) {
			return cached;
		}
		const text = (await fs.readFile(full, 'utf8')).replace(/^\uFEFF/, '');
		const entry = { mtime: stat.mtimeMs, size: stat.size, text };
		cache.set(full, entry);
		return entry;
	} catch {
		return undefined;
	}
}

/** `list(pattern, limit)` gives relative paths; `overlay(path)` the text of an unsaved editor. */
async function load(root, { list, overlay, source, cache, parsed }) {
	const found = [...new Set((await Promise.all(detect.PATTERNS.map(pattern => list(pattern, LIMITS.catalogs)))).flat())].sort();
	const groups = detect.group(found, source);
	if (!groups.length) {
		return undefined;
	}
	const manifest = await readInside(root, 'package.json', LIMITS.sourceBytes, cache);
	let flavor;
	try {
		const data = JSON.parse(manifest?.text);
		flavor = detect.flavorOf({ ...data.dependencies, ...data.devDependencies });
	} catch {
		// No manifest, or not JSON: the files say which syntax they use.
	}
	const absent = detect.absent(groups);
	const texts = new Map();
	for (const group of groups) {
		for (const [locale, file] of group.files) {
			const read = await readInside(root, file, LIMITS.catalogBytes, cache);
			if (read) {
				texts.set(file, overlay(path.join(root, file)) ?? read.text);
			} else {
				// Rejected: neither a source nor a target of an edit.
				group.files.delete(locale);
			}
		}
	}
	const catalogs = groups.map(group => ({ ...build(group, texts, flavor, parsed), absent: absent.get(group.id) })).filter(catalog => catalog.keys.size || catalog.errors.length);
	const catalogFiles = new Set(texts.keys());
	const all = await list(usages.PATTERN, LIMITS.sources + 1);
	const truncated = all.length > LIMITS.sources;
	const scans = new Map();
	let next = 0;
	const files = all.slice(0, LIMITS.sources).filter(file => !catalogFiles.has(file) && !/\.min\.|\.d\.ts$|\.(?:test|spec)\./.test(file));
	await Promise.all(Array.from({ length: 8 }, async () => {
		while (next < files.length) {
			const file = files[next++];
			const read = await readInside(root, file, LIMITS.sourceBytes, cache, true);
			const dirty = read && overlay(path.join(root, file));
			const entry = dirty === undefined ? read : { text: dirty };
			if (entry) {
				entry.scan ??= usages.summary(file, entry.text);
				entry.text = undefined;
				if (entry.scan.uses.length || entry.scan.prefixes.length || entry.scan.unknown.size || entry.scan.literals.length) {
					scans.set(file, entry.scan);
				}
			}
		}
	}));
	const reached = reach(scans.values());
	return { root, catalogs, scans, reached: truncated ? undefined : reached };
}

module.exports = { load, inside, readInside, EXCLUDE, LIMITS };
