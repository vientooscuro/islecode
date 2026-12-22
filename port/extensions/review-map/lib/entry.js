'use strict';
// Which files a package hands out: its index files and what the nearest package.json names.
const fs = require('node:fs');
const path = require('node:path');

const INDEX = /^(src\/|lib\/)?index\.[mc]?[jt]sx?$/;
const isEntryName = file => INDEX.test(file);

function declared(manifest) {
	const out = [];
	const walk = (value, depth) => {
		if (typeof value === 'string' && out.length < 200) {
			out.push(path.posix.normalize(value));
		} else if (value && typeof value === 'object' && depth < 5) {
			Object.values(value).forEach(entry => walk(entry, depth + 1));
		}
	};
	for (const key of ['main', 'module', 'types', 'typings', 'browser', 'exports', 'bin']) {
		walk(manifest?.[key], 0);
	}
	return out.map(entry => {
		const [before, ...after] = entry.split('*');
		return after.length ? file => file.startsWith(before) && file.endsWith(after[after.length - 1]) : file => file === entry || file === `${entry}.js` || file === `${entry}/index.js`;
	});
}

/** A predicate over paths relative to `root`; each package.json is read once. */
function publicModules(root) {
	const cache = new Map();
	const read = directory => {
		if (!cache.has(directory)) {
			let entries;
			try {
				const file = path.join(root, directory, 'package.json');
				const stat = fs.lstatSync(file);
				entries = stat.isFile() && stat.size < 256 * 1024 ? declared(JSON.parse(fs.readFileSync(file, 'utf8'))) : [];
			} catch (error) {
				entries = error.code === 'ENOENT' ? undefined : [];
			}
			cache.set(directory, entries);
		}
		return cache.get(directory);
	};
	return file => {
		if (!/\.[mc]?[jt]sx?$/.test(file)) {
			return false;
		}
		let directory = path.posix.dirname(file);
		while (read(directory) === undefined && directory !== '.') {
			directory = path.posix.dirname(directory);
		}
		const inside = directory === '.' ? file : file.slice(directory.length + 1);
		return isEntryName(inside) || (read(directory) ?? []).some(matches => matches(inside));
	};
}

module.exports = { publicModules, isEntryName };
