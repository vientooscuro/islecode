'use strict';
// Bounded reading of one folder: its catalogs and what its code asks of them.
const fs = require('node:fs/promises');
const path = require('node:path');
const detect = require('./detect');
const usages = require('./usages');
const { build, reach } = require('./catalog');

const EXCLUDE = '**/{node_modules,.git,dist,build,out,target,vendor,Pods,.build,.next,.nuxt,coverage,DerivedData,.dart_tool}/**';
const LIMITS = { catalogs: 400, sources: 4000, catalogBytes: 4_000_000, sourceBytes: 400_000 };

/** A regular file inside `root`, without links out of it, else undefined. */
async function readInside(root, file, limit, cache) {
	const full = path.join(root, file);
	try {
		const stat = await fs.lstat(full);
		if (!stat.isFile() || stat.size > limit) {
			return undefined;
		}
		const cached = cache.get(full);
		if (cached?.mtime === stat.mtimeMs && cached.size === stat.size) {
			return cached;
		}
		const real = await fs.realpath(full);
		if (!real.startsWith(await fs.realpath(root) + path.sep)) {
			return undefined;
		}
		const text = (await fs.readFile(real, 'utf8')).replace(/^\uFEFF/, '');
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
	const texts = new Map();
	for (const group of groups) {
		for (const file of group.files.values()) {
			const text = overlay(path.join(root, file)) ?? (await readInside(root, file, LIMITS.catalogBytes, cache))?.text;
			if (text !== undefined) {
				texts.set(file, text);
			}
		}
	}
	const catalogs = groups.map(group => build(group, texts, flavor, parsed)).filter(catalog => catalog.keys.size || catalog.errors.length);
	const catalogFiles = new Set(texts.keys());
	const all = await list(usages.PATTERN, LIMITS.sources + 1);
	const truncated = all.length > LIMITS.sources;
	const scans = new Map();
	let next = 0;
	const files = all.slice(0, LIMITS.sources).filter(file => !catalogFiles.has(file) && !/\.min\.|\.d\.ts$|\.(?:test|spec)\./.test(file));
	await Promise.all(Array.from({ length: 8 }, async () => {
		while (next < files.length) {
			const file = files[next++];
			const dirty = overlay(path.join(root, file));
			const entry = dirty === undefined ? await readInside(root, file, LIMITS.sourceBytes, cache) : { text: dirty };
			if (entry) {
				entry.scan ??= usages.scan(file, entry.text);
				if (entry.scan.uses.length || entry.scan.prefixes.length || entry.scan.unknown.size || entry.scan.literals.length) {
					scans.set(file, { ...entry.scan, text: entry.text });
				}
			}
		}
	}));
	const reached = reach(scans.values());
	return { root, catalogs, scans, reached: truncated ? undefined : reached };
}

module.exports = { load, readInside, EXCLUDE, LIMITS };
