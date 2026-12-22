'use strict';
// Paths and stack frames in the document, and the file in the workspace one of them means.

const fs = require('fs/promises');
const path = require('path');
const { remote } = require('../../agent-workspace/lib/paths');

const PYTHON = /File "([^"]{1,300})", line (\d{1,7})/g;
// A name with an extension, and the line a stack frame puts after it. Each repeat takes one character class.
const PATH = /[A-Za-z0-9_@~./\\-]{1,300}\.[A-Za-z][A-Za-z0-9]{0,7}(?::(\d{1,7})(?::(\d{1,5}))?)?/g;

/** `{ start, end, file, line, column }` of the references on one line of the document. */
function findPaths(text) {
	const found = [];
	for (const match of text.matchAll(PYTHON)) {
		found.push({ start: match.index + 6, end: match.index + 6 + match[1].length, file: match[1], line: Number(match[2]), column: 1 });
	}
	if (found.length) {
		return found;
	}
	for (const match of text.matchAll(PATH)) {
		const [whole, line, column] = match;
		const file = line ? whole.slice(0, whole.indexOf(`:${line}`)) : whole;
		// A bare `a.b` is a package or a host unless it has a line or a folder.
		if (line || file.includes('/')) {
			if (!file.includes('//')) {
				found.push({ start: match.index, end: match.index + whole.length, file, line: line ? Number(line) : 1, column: column ? Number(column) : 1 });
			}
		}
	}
	return found;
}

const inside = (child, parent) => child.startsWith(parent.endsWith(path.sep) ? parent : parent + path.sep);

/** A regular file inside a root, following no link out of it. */
async function fileInside(file, roots) {
	try {
		const real = await fs.realpath(file);
		for (const root of roots) {
			if (inside(real, await fs.realpath(root))) {
				return (await fs.stat(real)).isFile() ? file : undefined;
			}
		}
	} catch {
		// Not there.
	}
	return undefined;
}

/**
 * The workspace file a logged path means. A container's `/app/src/a.js` is found by dropping leading folders;
 * `search(name)` finds a bare file name such as a Java frame's.
 */
async function resolvePath(file, roots, search) {
	const parts = file.replace(/\\/g, '/').split('/').filter(part => part && part !== '.');
	if (path.isAbsolute(file) && !remote(file)) {
		const exact = await fileInside(file, roots);
		if (exact) {
			return exact;
		}
	}
	const first = path.isAbsolute(file) ? 1 : 0;
	for (let from = 0; from < parts.length - first && from < 12; from++) {
		for (const root of roots) {
			const found = await fileInside(path.join(root, ...parts.slice(from)), roots);
			if (found) {
				return found;
			}
		}
	}
	const name = parts[parts.length - 1];
	// Only a plain name reaches the glob.
	if (search && name && /^[A-Za-z0-9_.@-]+$/.test(name)) {
		const found = await search(name);
		return found ? fileInside(found, roots) : undefined;
	}
	return undefined;
}

/** Whether a file's start reads as a structured log: most of its lines are JSON, logfmt or timed events. */
function looksStructured(sample, parseLine) {
	// An export line of OpenTelemetry may be longer than the sample.
	if (sample.startsWith('{"resourceLogs"')) {
		return true;
	}
	const lines = sample.split('\n').slice(0, 50).filter(line => line.trim() && !/^\s/.test(line));
	const events = lines.map(line => [parseLine(line.trimEnd())].flat()[0]).filter(event => event && (event.level !== null || event.time !== null));
	return events.length >= 1 && events.length * 2 >= lines.length;
}

module.exports = { findPaths, resolvePath, fileInside, looksStructured };
