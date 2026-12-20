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

/**
 * The check right before a write, create, rename or delete of `file`: absolute, normalized with no `..`, under a workspace
 * folder by its own spelling, no existing component below that folder a symlink (a dangling one and the leaf included),
 * and inside the folder after symlinks above it are resolved. Any doubt throws: a missing check fails closed.
 */
async function checkWritePath(file, folders) {
	const refuse = () => {
		throw new Error('The file is outside the workspace or goes through a symbolic link, so it was not written.');
	};
	if (typeof file !== 'string' || !file.startsWith('/') || file.includes('\0') || file.split('/').includes('..') || posix.normalize(file) !== file.replace(/\/+$/, '')) {
		refuse();
	}
	const folder = (folders ?? []).map(item => posix.normalize(item).replace(/\/+$/, '')).find(item => item !== '' && (file === item || file.startsWith(`${item}/`)));
	if (folder === undefined) {
		refuse();
	}
	let current = folder;
	for (const segment of file.slice(folder.length).split('/').filter(Boolean)) {
		current = posix.join(current, segment);
		let stat;
		try {
			stat = await fs.lstat(current);
		} catch (error) {
			if (error.code === 'ENOENT') {
				break; // nothing below exists yet
			}
			refuse();
		}
		if (stat.isSymbolicLink()) {
			refuse();
		}
	}
	if (!(await insideWorkspace(file, [folder]))) {
		refuse();
	}
}

module.exports = { insideWorkspace, checkWritePath };
