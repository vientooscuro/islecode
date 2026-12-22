'use strict';
const fs = require('node:fs/promises');

/** The paths `work` asks the file system about, other than those that `allowed` accepts. */
async function touched(work, allowed) {
	const names = ['access', 'lstat', 'open', 'readFile', 'readdir', 'readlink', 'realpath', 'stat'];
	const kept = names.map(name => fs[name]);
	const found = new Set();
	names.forEach((name, i) => {
		fs[name] = (file, ...rest) => {
			if (typeof file === 'string' && !allowed(file)) {
				found.add(file);
			}
			return kept[i](file, ...rest);
		};
	});
	try {
		await work();
	} finally {
		names.forEach((name, i) => (fs[name] = kept[i]));
	}
	return [...found];
}

module.exports = { touched };
