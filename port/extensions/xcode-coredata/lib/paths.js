'use strict';
// Where the extension may write: inside a workspace folder once symlinks are resolved. A path from a project file or the
// Explorer is data from an untrusted workspace until this says otherwise.
const fs = require('node:fs/promises');
const path = require('node:path');

const posix = path.posix;

async function real(file) {
	const parts = [];
	for (let current = file; ; current = posix.dirname(current)) {
		try {
			return posix.join(await fs.realpath(current), ...parts.reverse());
		} catch (error) {
			if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') {
				throw error;
			}
		}
		if (current === '/') {
			return file;
		}
		parts.push(posix.basename(current));
	}
}

/** Is `file` (absolute) in one of `folders`? A file that does not exist yet counts by its nearest existing parent. */
async function insideWorkspace(file, folders) {
	if (typeof file !== 'string' || !file.startsWith('/') || file.includes('\0')) {
		return false;
	}
	const target = await real(posix.normalize(file));
	for (const folder of folders) {
		const root = await real(posix.normalize(folder));
		if (target === root || target.startsWith(root.endsWith('/') ? root : `${root}/`)) {
			return true;
		}
	}
	return false;
}

module.exports = { insideWorkspace };
