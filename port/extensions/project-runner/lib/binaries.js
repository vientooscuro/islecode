'use strict';

const { join } = require('node:path');
const { failure, EDIT_SCHEME } = require('./errors');

// ELF, both byte orders of Mach-O and its universal wrapper, PE.
const MAGIC = /^(\x7fELF|\xcf\xfa\xed\xfe|\xce\xfa\xed\xfe|\xfe\xed\xfa[\xce\xcf]|\xca\xfe\xba\xbe|MZ)/;
const SKIPPED = /^(\.|CMakeFiles$|node_modules$|deps$|obj$)|\.dSYM$/;
const LIBRARY = /\.(o|obj|a|lib|so(\.[\d.]+)?|dylib|dll|class)$/;
const MAX_FILES = 2000;

/** The native executables in `dir` and the folders two levels below it. */
async function executables(fs, dir, depth = 2, found = [], seen = { files: 0 }) {
	for (const entry of await fs.list(dir)) {
		const path = join(dir, entry.name);
		if (SKIPPED.test(entry.name) || seen.files >= MAX_FILES) continue;
		if (entry.isDirectory()) {
			if (depth) await executables(fs, path, depth - 1, found, seen);
		} else if (!LIBRARY.test(entry.name)) {
			seen.files++;
			const info = await fs.stat(path);
			if (info && (info.mode & 0o111 || /\.exe$/i.test(entry.name)) && MAGIC.test(await fs.read(path, 4))) {
				found.push({ path, mtime: info.mtimeMs });
			}
		}
	}
	return found;
}

/**
 * Call before the build. The answer picks what it built: of the new and modified ones, or of all when an up-to-date
 * build wrote nothing.
 */
async function built(ctx, scan, none) {
	const before = new Map((await scan()).map(item => [item.path, item.mtime]));
	return async () => {
		const all = await scan();
		const written = all.filter(item => before.get(item.path) !== item.mtime);
		const items = (written.length ? written : all).map(item => ({ label: ctx.short(item.path), program: item.path }));
		if (!items.length) throw failure(`${ctx.name} ${none}`, ...EDIT_SCHEME);
		return (await ctx.pick('executable', items, 'Select Executable')).program;
	};
}

module.exports = { executables, built };
