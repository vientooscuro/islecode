'use strict';
// JSON with comments and trailing commas: a parse that keeps the offset of every node, and edits that touch only the
// member they change. The agents' files hold people's comments and, in ~/.claude.json, much that is not ours.

const MAX_DEPTH = 200;

class JsoncError extends Error {
	constructor(text, offset) {
		const before = text.slice(0, offset).split('\n');
		// The message holds a position only: the text around it may be a secret.
		super(`not valid JSON at line ${before.length}, column ${before[before.length - 1].length + 1}`);
		this.name = 'JsoncError';
		this.offset = offset;
	}
}

/** Sets an own property, so a "__proto__" read from a file stays an ordinary key. */
function put(object, key, value) {
	Object.defineProperty(object, key, { value, enumerable: true, writable: true, configurable: true });
}

function skip(text, i) {
	for (;;) {
		const c = text[i];
		if (c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === '\ufeff') {
			i++;
		} else if (c === '/' && text[i + 1] === '/') {
			const end = text.indexOf('\n', i);
			i = end < 0 ? text.length : end;
		} else if (c === '/' && text[i + 1] === '*') {
			const end = text.indexOf('*/', i + 2);
			if (end < 0) {
				throw new JsoncError(text, i);
			}
			i = end + 2;
		} else {
			return i;
		}
	}
}

const STRING = /"(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"/y;
const LITERAL = /true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;

function parse(text) {
	let i = 0;
	const fail = () => {
		throw new JsoncError(text, i);
	};
	const token = pattern => {
		pattern.lastIndex = i;
		const match = pattern.exec(text);
		if (!match) {
			return undefined;
		}
		const s = i;
		i = pattern.lastIndex;
		return { s, e: i, raw: match[0] };
	};
	const value = depth => {
		if (depth > MAX_DEPTH) {
			fail();
		}
		i = skip(text, i);
		const open = text[i];
		if (open === '{' || open === '[') {
			const close = open === '{' ? '}' : ']';
			const node = { t: open === '{' ? 'o' : 'a', s: i++, e: 0, m: [] };
			for (;;) {
				i = skip(text, i);
				if (text[i] === close) {
					node.e = ++i;
					return node;
				}
				if (node.t === 'o') {
					const key = token(STRING) ?? fail();
					i = skip(text, i);
					if (text[i] !== ':') {
						fail();
					}
					i++;
					const v = value(depth + 1);
					node.m.push({ k: JSON.parse(key.raw), s: key.s, e: v.e, v });
				} else {
					const v = value(depth + 1);
					node.m.push({ s: v.s, e: v.e, v });
				}
				i = skip(text, i);
				if (text[i] === ',') {
					i++;
				} else if (text[i] !== close) {
					fail();
				}
			}
		}
		if (open === '"') {
			const found = token(STRING) ?? fail();
			return { t: 's', s: found.s, e: found.e };
		}
		const found = token(LITERAL) ?? fail();
		return { t: 'l', s: found.s, e: found.e };
	};
	const root = value(0);
	i = skip(text, i);
	if (i < text.length) {
		fail();
	}
	return root;
}

function valueOf(text, node) {
	if (node.t === 'o') {
		const object = {};
		for (const member of node.m) {
			put(object, member.k, valueOf(text, member.v));
		}
		return object;
	}
	return node.t === 'a' ? node.m.map(item => valueOf(text, item.v)) : JSON.parse(text.slice(node.s, node.e));
}

/** The last member named `key` (JSON.parse's rule). */
function find(node, key) {
	if (node?.t === 'o') {
		for (let index = node.m.length - 1; index >= 0; index--) {
			if (node.m[index].k === key) {
				return node.m[index];
			}
		}
	}
	return undefined;
}

function nodeAt(root, path) {
	let node = root;
	for (const key of path) {
		node = find(node, key)?.v;
		if (!node) {
			return undefined;
		}
	}
	return node;
}

const lineStart = (text, offset) => text.lastIndexOf('\n', offset - 1) + 1;
const indentOf = (text, offset) => /^[ \t]*/.exec(text.slice(lineStart(text, offset)))[0];

function style(text) {
	return { eol: text.includes('\r\n') ? '\r\n' : '\n', unit: /^([ \t]+)\S/m.exec(text)?.[1] ?? '  ' };
}

/** `value` as JSON, every line after the first behind `indent`. */
function render(value, indent, { eol, unit }) {
	return JSON.stringify(value, undefined, unit).split('\n').join(eol + indent);
}

const splice = (text, start, end, insert) => text.slice(0, start) + insert + text.slice(end);

/** The offset of the comma that follows `offset`, over comments, or -1. */
function commaAfter(text, offset) {
	const next = skip(text, offset);
	return text[next] === ',' ? next : -1;
}

/** Past the spaces and comments that end the line `offset` is in, without its newline. */
function restOfLine(text, offset) {
	return offset + /^[ \t]*(?:\/\/[^\r\n]*|\/\*(?:(?!\*\/)[^\r\n])*\*\/[ \t]*)*/.exec(text.slice(offset, offset + 4096))[0].length;
}

/** Appends `key: value` to the object `node`, or `value` to the array `node` when `key` is undefined. */
function insert(text, node, key, value) {
	const format = style(text);
	const close = node.e - 1;
	const last = node.m[node.m.length - 1];
	const indent = last ? indentOf(text, last.s) : indentOf(text, node.s) + format.unit;
	const entry = (key === undefined ? '' : `${JSON.stringify(key)}: `) + render(value, indent, format);
	const multiline = text.slice(node.s, node.e).includes('\n');
	if (!last) {
		const inside = text.slice(node.s + 1, close).replace(/(?<![ \t\r\n])[ \t\r\n]+$/, '');
		return splice(text, node.s + 1, close, `${inside}${format.eol}${indent}${entry}${format.eol}${indentOf(text, node.s)}`);
	}
	const comma = commaAfter(text, last.e);
	if (!multiline) {
		const at = comma < 0 ? last.e : comma + 1;
		return splice(text, at, at, comma < 0 ? `, ${entry}` : ` ${entry},`);
	}
	const at = restOfLine(text, comma < 0 ? last.e : comma + 1);
	const added = splice(text, at, at, `${format.eol}${indent}${entry}${comma < 0 ? '' : ','}`);
	return comma < 0 ? splice(added, last.e, last.e, ',') : added;
}

/** Removes the member or item `index` of `node` with its comma, and its line when it had one to itself. */
function removeAt(text, node, index) {
	const item = node.m[index];
	const comma = commaAfter(text, item.e);
	let start = item.s;
	let end = comma < 0 ? item.e : comma + 1;
	const ownLine = /^[ \t]*$/.test(text.slice(lineStart(text, start), start));
	const rest = restOfLine(text, end);
	if (ownLine && (text[rest] === '\r' || text[rest] === '\n' || rest >= text.length)) {
		start = lineStart(text, start);
		end = text.indexOf('\n', rest) + 1 || text.length;
	} else {
		end += /^[ \t]*/.exec(text.slice(end, end + 256))[0].length;
	}
	let result = splice(text, start, end, '');
	// The last one leaves the comma that separated it from the one before.
	if (comma < 0 && index > 0) {
		const before = commaAfter(text, node.m[index - 1].e);
		if (before >= 0 && before < start) {
			result = splice(result, before, before + 1, '');
			if (!ownLine) {
				result = splice(result, before, before + /^[ \t]*/.exec(result.slice(before, before + 256))[0].length, '');
			}
		}
	}
	return result;
}

/** Sets the value at `path`, creating the objects on the way. `value` undefined removes the member. */
function set(text, path, value) {
	if (!text.trim()) {
		text = '{}\n';
	}
	let node = parse(text);
	if (node.t !== 'o') {
		throw new Error('the file does not hold a JSON object');
	}
	for (let depth = 0; depth < path.length; depth++) {
		const key = path[depth];
		const member = find(node, key);
		if (!member) {
			if (value === undefined) {
				return text;
			}
			let nested = value;
			for (let i = path.length - 1; i > depth; i--) {
				const outer = {};
				put(outer, path[i], nested);
				nested = outer;
			}
			return insert(text, node, key, nested);
		}
		if (depth === path.length - 1) {
			return value === undefined
				? removeAt(text, node, node.m.indexOf(member))
				: splice(text, member.v.s, member.v.e, render(value, indentOf(text, member.s), style(text)));
		}
		if (member.v.t !== 'o') {
			throw new Error(`"${key}" is not an object`);
		}
		node = member.v;
	}
	return text;
}

/** Adds `item` to the string array at `path`, or removes every occurrence of it. */
function toggleItem(text, path, item, present) {
	if (!text.trim()) {
		text = '{}\n';
	}
	let array = nodeAt(parse(text), path);
	if (!array) {
		return present ? set(text, path, [item]) : text;
	}
	if (array.t !== 'a') {
		throw new Error(`"${path[path.length - 1]}" is not a list`);
	}
	const holds = node => node.m.findIndex(entry => valueOf(text, entry.v) === item);
	if (present) {
		return holds(array) < 0 ? insert(text, array, undefined, item) : text;
	}
	for (let index = holds(array); index >= 0; index = holds(array)) {
		text = removeAt(text, array, index);
		array = nodeAt(parse(text), path);
	}
	return text;
}

module.exports = { JsoncError, parse, valueOf, find, nodeAt, set, toggleItem, put };
