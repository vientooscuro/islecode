'use strict';
// Minimal text edits of project.pbxproj in Xcode's own order and layout: an object goes into its section sorted by id, a
// list item or a dictionary entry on a line of its own. Every function undoes exactly what its twin did, so adding and
// removing a target leaves the file byte for byte as it was. The reader is lib/plist.js; its spans locate the objects.
const crypto = require('node:crypto');
const { parse, quote } = require('./plist');

const ID = /^[0-9A-F]{24}$/;
const INLINE = new Set(['PBXBuildFile', 'PBXFileReference']);
const tabs = depth => '\t'.repeat(depth);

/** A stable 24-digit id from a seed that does not occur in `taken`; it is added to `taken`. */
function newId(taken, seed) {
	for (let n = 0; ; n++) {
		const id = crypto.createHash('sha1').update(`${seed}:${n}`).digest('hex').slice(0, 24).toUpperCase();
		if (!taken.has(id)) {
			taken.add(id);
			return id;
		}
	}
}

/** Every 24-digit id anywhere in the text: objects, references, TargetAttributes keys. */
function idsIn(text) {
	return new Set(text.match(/\b[0-9A-F]{24}\b/g) ?? []);
}

const byKey = (a, b) => (a === 'isa' ? -1 : b === 'isa' ? 1 : a < b ? -1 : a > b ? 1 : 0);

function scalar(value, labels) {
	const text = String(value);
	return ID.test(text) && labels.has(text) ? `${text} /* ${labels.get(text)} */` : quote(text);
}

function inline(value, labels) {
	if (Array.isArray(value)) {
		return `(${value.map(item => `${inline(item, labels)}, `).join('')})`;
	}
	if (value && typeof value === 'object') {
		return `{${Object.keys(value).sort(byKey).map(key => `${quote(key)} = ${inline(value[key], labels)}; `).join('')}}`;
	}
	return scalar(value, labels);
}

function multi(value, depth, labels) {
	if (Array.isArray(value)) {
		return `(\n${value.map(item => `${tabs(depth + 1)}${multi(item, depth + 1, labels)},\n`).join('')}${tabs(depth)})`;
	}
	if (value && typeof value === 'object') {
		const keys = Object.keys(value).sort(byKey);
		return `{\n${keys.map(key => `${tabs(depth + 1)}${quote(key)} = ${multi(value[key], depth + 1, labels)};\n`).join('')}${tabs(depth)}}`;
	}
	return scalar(value, labels);
}

/** The lines of one object in `objects`, ending with a newline. `labels` maps ids to the comment Xcode writes after them. */
function entry(id, object, labels) {
	const label = labels.get(id);
	const head = `\t\t${id}${label ? ` /* ${label} */` : ''} = `;
	return `${head}${INLINE.has(object.isa) ? inline(object, labels) : multi(object, 2, labels)};\n`;
}

function skipSpace(text, at) {
	for (;;) {
		const code = text.charCodeAt(at);
		if (code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d) {
			at++;
		} else if (code === 0x2f && text[at + 1] === '*') {
			const end = text.indexOf('*/', at + 2);
			if (end < 0) throw new Error('Unterminated project comment');
			at = end + 2;
		} else if (code === 0x2f && text[at + 1] === '/') {
			const end = text.indexOf('\n', at);
			at = end === -1 ? text.length : end + 1;
		} else {
			return at;
		}
	}
}

function skipString(text, at) {
	if (text[at] === '"') {
		for (at++; at < text.length && text[at] !== '"'; at += text[at] === '\\' ? 2 : 1);
		return at + 1;
	}
	while (at < text.length && !/[\s;,={}()"]/.test(text[at])) {
		at++;
	}
	return at;
}

function skipValue(text, at) {
	if (text[at] !== '{' && text[at] !== '(') {
		return skipString(text, at);
	}
	let depth = 0;
	for (;;) {
		at = skipSpace(text, at);
		const char = text[at];
		if (char === undefined) {
			throw new Error('The project file ends inside a value');
		}
		if (char === '{' || char === '(') {
			depth++;
			at++;
		} else if (char === '}' || char === ')') {
			at++;
			if (--depth === 0) {
				return at;
			}
		} else {
			const start = at;
			at = skipString(text, at);
			if (/[;,=]/.test(text[at])) at++;
			if (at <= start) throw new Error('Unexpected character in a project value');
		}
	}
}

/** The entries of the dictionary that opens at `open`: key, and where its value and its whole lines sit. */
function dictEntries(text, open) {
	const list = [];
	let at = open + 1;
	for (;;) {
		at = skipSpace(text, at);
		if (text[at] === '}') {
			return { entries: list, close: at };
		}
		const keyEnd = skipString(text, at);
		const raw = text.slice(at, keyEnd);
		const key = raw.startsWith('"') ? raw.slice(1, -1) : raw;
		const lineStart = text.lastIndexOf('\n', at) + 1;
		at = skipSpace(text, keyEnd);
		if (text[at] !== '=') {
			throw new Error('The project file is not in the form Xcode writes');
		}
		const start = skipSpace(text, at + 1);
		const end = skipValue(text, start);
		const semicolon = skipSpace(text, end);
		const next = text.indexOf('\n', semicolon);
		list.push({ key, start, end, lineStart, lineEnd: next === -1 ? text.length : next + 1 });
		at = semicolon + 1;
	}
}

/** The value at `path` below object `id` (a dictionary or a list), as { start, end }. */
function locateValue(text, spans, id, path) {
	const span = spans.get(id);
	if (!span) {
		throw new Error(`${id} is not in the project`);
	}
	let found = { start: span[0], end: span[1] };
	for (const key of path) {
		if (text[found.start] !== '{') return undefined;
		const match = dictEntries(text, found.start).entries.find(item => item.key === key);
		if (!match) return undefined;
		found = { start: match.start, end: match.end };
	}
	return found;
}

class Doc {
	constructor(text) {
		this.text = text;
		this.taken = idsIn(text);
		this.stale = true;
	}

	get parsed() {
		if (this.stale) {
			this.cache = parse(this.text);
			this.stale = false;
		}
		return this.cache;
	}

	get objects() {
		return this.parsed.value.objects;
	}

	set(text) {
		this.text = text;
		this.stale = true;
	}

	id(seed) {
		return newId(this.taken, seed);
	}

	splice(start, end, replacement) {
		this.set(this.text.slice(0, start) + replacement + this.text.slice(end));
	}

	locate(id, path) {
		return locateValue(this.text, this.parsed.spans, id, path);
	}

	/** Adds an object under `objects` in the section of its isa, sorted by id; a missing section is made in isa order. */
	addObject(id, object, labels) {
		const text = entry(id, object, labels);
		const begin = `/* Begin ${object.isa} section */\n`;
		const at = this.text.indexOf(begin);
		if (at === -1) {
			const names = [...this.text.matchAll(/^\/\* Begin (\w+) section \*\/$/gm)].map(match => ({ name: match[1], at: match.index }));
			const next = names.find(item => item.name > object.isa);
			const block = `\n${begin}${text}/* End ${object.isa} section */\n`;
			const position = next ? next.at - 1 : this.text.lastIndexOf('\t};\n\trootObject');
			this.splice(position, position, block);
			return;
		}
		const bodyStart = at + begin.length;
		const bodyEnd = this.text.indexOf(`/* End ${object.isa} section */`, bodyStart);
		let position = bodyEnd;
		for (const match of this.text.slice(bodyStart, bodyEnd).matchAll(/^\t\t([0-9A-F]{24}) /gm)) {
			if (match[1] > id) {
				position = bodyStart + match.index;
				break;
			}
		}
		this.splice(position, position, text);
	}

	/** Removes an object with its lines, and its section when that was the last one in it. */
	removeObject(id) {
		const span = this.parsed.spans.get(id);
		const isa = this.objects[id]?.isa;
		if (!span) {
			return;
		}
		const start = this.text.lastIndexOf('\n', span[0]) + 1;
		const end = this.text.indexOf('\n', span[1]) + 1;
		this.splice(start, end, '');
		const begin = `/* Begin ${isa} section */\n`;
		const at = this.text.indexOf(begin);
		if (at !== -1 && this.text.startsWith(`/* End ${isa} section */\n`, at + begin.length)) {
			this.splice(at - 1, at + begin.length + `/* End ${isa} section */\n`.length, '');
		}
	}

	/** Appends `item` (an id, already with its comment) as a line of the list at `path`. */
	listAdd(id, path, item) {
		const list = this.locate(id, path);
		if (!list || this.text[list.start] !== '(') {
			throw new Error(`${id} has no list ${path.join('.')}`);
		}
		const close = list.end - 1;
		const lineStart = this.text.lastIndexOf('\n', close) + 1;
		if (this.text.slice(lineStart, close).trim() !== '') {
			throw new Error('The list is not in the form Xcode writes');
		}
		this.splice(lineStart, lineStart, `${this.text.slice(lineStart, close)}\t${item},\n`);
	}

	/** Creates the list `key` (empty) in object `id` when it is missing, in key order. */
	ensureKey(id, path, key, valueText) {
		const parent = this.locate(id, path);
		const { entries, close } = dictEntries(this.text, parent.start);
		if (entries.some(item => item.key === key)) {
			return;
		}
		const next = entries.find(item => item.key > key);
		const position = next ? next.lineStart : this.text.lastIndexOf('\n', close) + 1;
		const indent = `${this.text.slice(this.text.lastIndexOf('\n', close) + 1, close)}\t`;
		const text = valueText === '{}' || valueText === '()' ? `${valueText[0]}\n${indent}${valueText[1]}` : valueText;
		this.splice(position, position, `${indent}${quote(key)} = ${text};\n`);
	}

	/** Removes the line of `item` (an id) from the list at `path`. */
	listRemove(id, path, item) {
		const list = this.locate(id, path);
		if (!list) {
			return;
		}
		const body = this.text.slice(list.start, list.end);
		for (const match of body.matchAll(/^[ \t]*([^\s,]+)(?: \/\*[^\n]*?\*\/)?,\r?\n/gm)) {
			if (match[1] !== item) continue;
			this.splice(list.start + match.index, list.start + match.index + match[0].length, '');
			break;
		}
	}

	/** Adds `key = value` to the dictionary at `path`, sorted by key; `value` is text for depth `depth + 1`. */
	dictAdd(id, path, key, valueText, comment) {
		const dict = this.locate(id, path);
		const { entries, close } = dictEntries(this.text, dict.start);
		const next = entries.find(item => item.key > key);
		const closeLine = this.text.lastIndexOf('\n', close) + 1;
		const indent = `${this.text.slice(closeLine, close)}\t`;
		const label = comment ? ` /* ${comment} */` : '';
		this.splice(next ? next.lineStart : closeLine, next ? next.lineStart : closeLine, `${indent}${quote(key)}${label} = ${valueText};\n`);
	}

	dictRemove(id, path, key) {
		const dict = this.locate(id, path);
		const found = dict && dictEntries(this.text, dict.start).entries.find(item => item.key === key);
		if (found) {
			this.splice(found.lineStart, found.lineEnd, '');
		}
	}

	/** Removes a dictionary that holds no entries; true when it did. */
	dictPruneEmpty(id, path) {
		const key = path[path.length - 1];
		const dict = this.locate(id, path);
		if (dict && dictEntries(this.text, dict.start).entries.length === 0) {
			const parent = this.locate(id, path.slice(0, -1));
			const found = dictEntries(this.text, parent.start).entries.find(item => item.key === key);
			this.splice(found.lineStart, found.lineEnd, '');
			return true;
		}
		return false;
	}
}

module.exports = { Doc, newId, idsIn, entry, multi, inline, dictEntries, locateValue };
