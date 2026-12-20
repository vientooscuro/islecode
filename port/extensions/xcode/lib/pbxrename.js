'use strict';
// The one change the sweetpad CLI has no command for: a reference or a folder gets another name on disk. Each function
// returns the new text of project.pbxproj and touches only the object's own span and the comments that name it.
const path = require('node:path');
const { quote } = require('./plist');

const posix = path.posix;
const VALUE = String.raw`"(?:[^"\\]|\\.)*"|[^\s;,()]+`;

function valid(name) {
	if (typeof name !== 'string' || name === '' || name === '.' || name === '..' || name.includes('/') || name.includes('\0')) {
		throw new Error(`"${String(name)}" is not a file name`);
	}
}

const unquote = token => (token.startsWith('"') ? token.slice(1, -1).replace(/\\(.)/g, '$1') : token);

/** `id`'s `path` (and its `name` when equal) become `newName`; comments naming the old name follow. */
function renameReference(project, id, newName) {
	valid(newName);
	const object = project.objects[id];
	const span = project.spans.get(id);
	if (!object || !span) {
		throw new Error(`${id} is not in the project`);
	}
	if (object.path === undefined) {
		throw new Error('The reference has no path of its own to rename');
	}
	const oldBase = posix.basename(object.path);
	const nextPath = posix.join(posix.dirname(object.path), newName);
	const [start, end] = span;
	let body = project.text.slice(start, end).replace(new RegExp(String.raw`\bpath = (${VALUE})\s*;`), () => `path = ${quote(nextPath)};`);
	if (object.name === oldBase) {
		body = body.replace(new RegExp(String.raw`\bname = (${VALUE})\s*;`), () => `name = ${quote(newName)};`);
	}
	let text = project.text.slice(0, start) + body + project.text.slice(end);
	const oldLabel = object.name ?? oldBase;
	const newLabel = object.name === undefined || object.name === oldBase ? newName : object.name;
	text = text.replaceAll(`${id} /* ${oldLabel} */`, () => `${id} /* ${newLabel} */`);
	for (const [buildId, file] of Object.entries(project.objects)) {
		if (file.isa === 'PBXBuildFile' && file.fileRef === id) {
			text = text.replaceAll(`${buildId} /* ${oldLabel} in `, () => `${buildId} /* ${newLabel} in `);
		}
	}
	return text;
}

/** In the exception sets of a synchronized folder, `oldRel` (a file, or a folder and everything under it) becomes `newRel`. */
function renameExceptions(project, rootId, oldRel, newRel) {
	const edits = [];
	for (const setId of project.objects[rootId]?.exceptions ?? []) {
		const span = project.spans.get(setId);
		if (!span || project.objects[setId]?.isa !== 'PBXFileSystemSynchronizedBuildFileExceptionSet') {
			continue;
		}
		const [start, end] = span;
		const body = project.text.slice(start, end);
		const next = body.replace(/membershipExceptions = \(([\s\S]*?)\);/, (block, list) =>
			block.replace(list, list.replace(new RegExp(String.raw`(${VALUE}),`, 'g'), (entry, token) => {
				const value = unquote(token);
				return value === oldRel || value.startsWith(`${oldRel}/`) ? `${quote(newRel + value.slice(oldRel.length))},` : entry;
			})),
		);
		if (next !== body) {
			edits.push([start, end, next]);
		}
	}
	let text = project.text;
	for (const [start, end, next] of edits.sort((a, b) => b[0] - a[0])) {
		text = text.slice(0, start) + next + text.slice(end);
	}
	return text;
}

module.exports = { renameReference, renameExceptions };
