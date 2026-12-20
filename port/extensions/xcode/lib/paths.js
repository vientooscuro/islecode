'use strict';
const fs = require('node:fs');

const SYSTEM_ALIASES = ['tmp', 'var', 'etc'];

// The spellings a folder can have in debug info. xcodebuild writes the path it was given, and on macOS /tmp, /var and
// /etc are links into /private, so the editor and the debug info often disagree on the folder (lldb then never
// resolves a breakpoint). Every other spelling maps onto the one the editor shows.
function spellings(path, realpath) {
	const found = new Set();
	try {
		found.add(realpath(path));
	} catch {}
	if (path.startsWith('/private/') && SYSTEM_ALIASES.includes(path.split('/')[2])) {
		found.add(path.slice('/private'.length));
	} else if (SYSTEM_ALIASES.includes(path.split('/')[1])) {
		found.add(`/private${path}`);
	}
	found.delete(path);
	return [...found];
}

function aliasSourceMap({ roots, realpath = fs.realpathSync }) {
	const pairs = [];
	for (const root of roots) {
		for (const other of spellings(root, realpath)) {
			if (!pairs.some(pair => pair[0] === other)) {
				pairs.push([other, root]);
			}
		}
	}
	return pairs;
}

// lldb-dap takes sourceMap as pairs or as an object; ours goes after what the user wrote.
function mergeSourceMap(config, ours) {
	const own = Array.isArray(config.sourceMap) ? config.sourceMap : Object.entries(config.sourceMap ?? {});
	const merged = [...own, ...ours];
	return merged.length > 0 ? merged : undefined;
}

module.exports = { aliasSourceMap, mergeSourceMap };
