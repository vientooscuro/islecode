'use strict';
// Where the extension may write: inside a workspace folder once symlinks are resolved. A path from a project file or the
// Explorer is data from an untrusted workspace until this says otherwise.
const fs = require('node:fs/promises');
const path = require('node:path');
const { absolutePath, containsPath, insideWorkspace } = require('../../xcode/lib/safe');

/**
 * The check right before a write, create, rename or delete of `file`: absolute, normalized with no `..`, under a workspace
 * folder by its own spelling, no existing component below that folder a symlink (a dangling one and the leaf included),
 * and inside the folder after symlinks above it are resolved. Any doubt throws: a missing check fails closed.
 */
async function checkWritePath(file, folders) {
	const refuse = () => {
		throw new Error('The file is outside the workspace or goes through a symbolic link, so it was not written.');
	};
	const checked = absolutePath(file);
	if (!checked || checked !== file || file.endsWith(path.sep)) {
		refuse();
	}
	const folder = (folders ?? []).map(absolutePath).find(item => item && item !== path.parse(item).root && containsPath(item, file));
	if (folder === undefined) {
		refuse();
	}
	let current = folder;
	for (const segment of path.relative(folder, file).split(path.sep).filter(Boolean)) {
		current = path.join(current, segment);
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
