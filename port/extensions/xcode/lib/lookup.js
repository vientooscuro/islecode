'use strict';
// Which projects hold or could hold a file: the first step of every file command and of the offers after a workbench event.
const path = require('node:path');
const { projectPath } = require('./safe');

const posix = path.posix;

function inLocalPackage(project, file) {
	return project.packages.some(entry => {
		const dir = entry.kind === 'local' ? projectPath(entry.location, project.dir) : undefined;
		return dir !== undefined && (file === dir || file.startsWith(`${dir}/`));
	});
}

/** `{ kind: 'known', project, loc }` for files a project references (or a synchronized folder holds), then `{ kind: 'new', project, hit }` by group depth. */
function candidates(projects, file) {
	const known = [];
	const fresh = [];
	for (const project of projects) {
		const loc = project.locate(file);
		if (loc) {
			known.push({ kind: 'known', project, loc });
			continue;
		}
		const hit = project.groupFor(posix.dirname(file));
		if (hit && !inLocalPackage(project, file)) {
			fresh.push({ kind: 'new', project, hit });
		}
	}
	const depth = entry => entry.hit.group.path.length;
	return [...known, ...fresh.sort((a, b) => depth(b) - depth(a))];
}

module.exports = { candidates };
