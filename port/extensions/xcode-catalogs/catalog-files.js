'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');

const leaf = name => typeof name === 'string' && name.length > 0 && name.length <= 255 &&
	!name.startsWith('.') && !/[/\\:\x00-\x1f\x7f]/.test(name);

function absolute(value) {
	return typeof value === 'string' && path.isAbsolute(value) && !value.includes('\0') &&
		!value.split(path.sep).some(part => part === '..' || part === '.');
}

// Resolve platform aliases above the workspace (e.g. /var on macOS), but never
// follow links within a catalog. Keep the original spelling for VS Code URIs.
async function localFolder(folder, workspace) {
	const invalid = new Error('Choose a local asset folder inside the workspace.');
	if (!absolute(folder) || !absolute(workspace)) throw invalid;
	const relative = path.relative(workspace, folder);
	if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) throw invalid;
	const base = await fs.realpath(workspace);
	if (base === path.parse(base).root || !(await fs.lstat(workspace)).isDirectory()) throw invalid;
	const dir = path.join(base, relative);
	if (await fs.realpath(dir) !== dir || !(await fs.lstat(dir)).isDirectory()) throw invalid;
	return dir;
}

module.exports = { leaf, localFolder };
