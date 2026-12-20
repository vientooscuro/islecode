'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');

/** Writes a file that does not exist yet, in a folder whose real path is inside `folders`. */
async function writeNew(file, text, folders) {
	const parent = await fs.realpath(path.dirname(file));
	const roots = await Promise.all(folders.map(folder => fs.realpath(folder)));
	if (!roots.some(root => parent === root || parent.startsWith(`${root}${path.sep}`))) {
		throw new Error('The folder is outside the workspace.');
	}
	try {
		// `wx` refuses every taken name, a symlink to a file that does not exist included.
		await fs.writeFile(file, text, { flag: 'wx' });
	} catch (error) {
		throw error.code === 'EEXIST' ? new Error(`${path.basename(file)} already exists.`) : error;
	}
}

module.exports = { writeNew };
