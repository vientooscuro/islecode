'use strict';
// Bounded reads of workspace files: regular files only, never through a link that leaves the folder.
const fs = require('fs');
const path = require('path');

const inside = (child, parent) => child === parent || child.startsWith(parent.endsWith(path.sep) ? parent : parent + path.sep);

async function resolveInside(root, relative) {
	try {
		const [realRoot, real] = await Promise.all([fs.promises.realpath(root), fs.promises.realpath(path.join(root, relative))]);
		return inside(real, realRoot) ? real : undefined;
	} catch {
		return undefined;
	}
}

async function stat(root, relative) {
	const real = await resolveInside(root, relative);
	return real ? fs.promises.stat(real).catch(() => undefined) : undefined;
}

async function readText(root, relative, limit = 512 * 1024) {
	const real = await resolveInside(root, relative);
	if (!real) {
		return undefined;
	}
	try {
		const info = await fs.promises.stat(real);
		return info.isFile() && info.size <= limit ? await fs.promises.readFile(real, 'utf8') : undefined;
	} catch {
		return undefined;
	}
}

async function readJson(root, relative, limit) {
	const text = await readText(root, relative, limit);
	if (text === undefined) {
		return undefined;
	}
	try {
		const value = JSON.parse(text);
		return value && typeof value === 'object' ? value : undefined;
	} catch {
		return undefined;
	}
}

const isFile = async (root, relative) => (await stat(root, relative))?.isFile() ?? false;
const isDirectory = async (root, relative) => (await stat(root, relative))?.isDirectory() ?? false;

async function names(root, relative = '') {
	const real = await resolveInside(root, relative);
	return real ? fs.promises.readdir(real).catch(() => []) : [];
}

// The 1-based line of the first line that holds `needle`.
function lineOf(text, needle) {
	const at = text.indexOf(needle);
	return at < 0 ? 1 : text.slice(0, at).split('\n').length;
}

module.exports = { inside, resolveInside, stat, readText, readJson, isFile, isDirectory, names, lineOf };
