'use strict';
const fs = require('fs/promises');
const path = require('path');
const { parse, valueOf } = require('./jsonc');
const toml = require('./toml');

const MAX_BYTES = 2 * 1024 * 1024;

/** The text of a regular file, undefined when there is none. */
async function readText(file, max = MAX_BYTES) {
	try {
		// Not opened before the check: a FIFO would hang the read.
		const stat = await fs.stat(file);
		if (!stat.isFile()) {
			return undefined;
		}
		if (stat.size > max) {
			throw new Error(`larger than ${Math.round(max / 1024 / 1024)} MB`);
		}
		return await fs.readFile(file, 'utf8');
	} catch (error) {
		if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {
			return undefined;
		}
		throw error;
	}
}

const isObject = value => typeof value === 'object' && value !== null && !Array.isArray(value);

/** `{ file, text, node, data }`, with `error` instead of the parsed parts; undefined when the file is absent. */
async function readJson(file, errors, max) {
	try {
		const text = await readText(file, max);
		if (text === undefined || !text.trim()) {
			return undefined;
		}
		const node = parse(text);
		const data = valueOf(text, node);
		if (!isObject(data)) {
			throw new Error('not a JSON object');
		}
		return { file, text, node, data };
	} catch (error) {
		errors.push({ file, message: error.message });
		return undefined;
	}
}

async function readToml(file, errors) {
	try {
		const text = await readText(file);
		if (text === undefined) {
			return undefined;
		}
		const statements = toml.parse(text);
		return { file, text, statements, data: toml.toObject(statements) };
	} catch (error) {
		errors.push({ file, message: error.message });
		return undefined;
	}
}

async function list(dir) {
	try {
		return (await fs.readdir(dir, { withFileTypes: true })).sort((a, b) => (a.name < b.name ? -1 : 1));
	} catch {
		return [];
	}
}

/** Markdown files below `dir`, at most `limit`. */
async function markdown(dir, limit = 200, depth = 3) {
	const found = [];
	for (const entry of await list(dir)) {
		if (found.length >= limit) {
			break;
		}
		const file = path.join(dir, entry.name);
		if (entry.isDirectory() && depth > 0) {
			found.push(...await markdown(file, limit - found.length, depth - 1));
		} else if (entry.name.endsWith('.md')) {
			found.push(file);
		}
	}
	return found;
}

const lineAt = (text, offset) => {
	let line = 0;
	for (let i = text.indexOf('\n'); i >= 0 && i < offset; i = text.indexOf('\n', i + 1)) {
		line++;
	}
	return line;
};

module.exports = { readText, readJson, readToml, list, markdown, lineAt, isObject };
