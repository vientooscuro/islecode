'use strict';
// Enough TOML to read Codex's config.toml, with the offsets of every statement. Nothing here writes it.
const { put } = require('./jsonc');

const MAX_DEPTH = 100;

class TomlError extends Error {
	constructor(text, offset) {
		// A position only: the line may hold a secret.
		super(`not valid TOML at line ${text.slice(0, offset).split('\n').length}`);
		this.name = 'TomlError';
		this.offset = offset;
	}
}

const BARE = /[A-Za-z0-9_-]+/y;
const BASIC = /"((?:[^"\\\u0000-\u0008\u000a-\u001f]|\\.)*)"/y;
const LITERAL = /'([^'\u0000-\u0008\u000a-\u001f]*)'/y;
const SCALAR = /[^,\]}#\r\n]+/y;
const ESCAPES = { b: '\b', t: '\t', n: '\n', f: '\f', r: '\r', e: '\x1b', '"': '"', '\\': '\\' };

/** Statements in order: `{ type: 'table' | 'pair', path, value, array, start, end, valueStart, valueEnd }`, `start` at
 * the first byte of the statement's line and `end` past its newline. */
function parse(text) {
	let i = text.charCodeAt(0) === 0xfeff ? 1 : 0;
	const fail = () => {
		throw new TomlError(text, i);
	};
	const match = pattern => {
		pattern.lastIndex = i;
		const found = pattern.exec(text);
		if (found) {
			i = pattern.lastIndex;
		}
		return found;
	};
	const spaces = () => {
		while (text[i] === ' ' || text[i] === '\t') {
			i++;
		}
	};
	const blank = () => {
		for (;;) {
			spaces();
			if (text[i] === '#') {
				const end = text.indexOf('\n', i);
				i = end < 0 ? text.length : end;
			} else if (text[i] === '\n' || text[i] === '\r') {
				i++;
			} else {
				return;
			}
		}
	};
	const unescape = raw =>
		raw.replace(/\\(?:u([0-9a-fA-F]{4})|U([0-9a-fA-F]{8})|([ \t]*\r?\n\s*)|(.))/g, (_, short, long, join, one) => {
			if (join !== undefined) {
				return '';
			}
			if (one !== undefined) {
				return Object.hasOwn(ESCAPES, one) ? ESCAPES[one] : fail();
			}
			const code = parseInt(short ?? long, 16);
			return code <= 0x10ffff ? String.fromCodePoint(code) : fail();
		});
	const multiline = quote => {
		let start = i + 3;
		if (text[start] === '\r') {
			start++;
		}
		if (text[start] === '\n') {
			start++;
		}
		let end = start;
		for (;;) {
			end = text.indexOf(quote.repeat(3), end);
			if (end < 0) {
				fail();
			}
			let escapes = 0;
			while (quote === '"' && text[end - 1 - escapes] === '\\') {
				escapes++;
			}
			if (escapes % 2 === 0) {
				break;
			}
			end++;
		}
		// Up to two quotes may sit just before the closing three.
		while (text[end + 3] === quote) {
			end++;
		}
		i = end + 3;
		const raw = text.slice(start, end);
		return quote === '"' ? unescape(raw) : raw;
	};
	const key = () => {
		const path = [];
		for (;;) {
			spaces();
			let found;
			if ((found = match(BARE))) {
				path.push(found[0]);
			} else if ((found = match(BASIC))) {
				path.push(unescape(found[1]));
			} else if ((found = match(LITERAL))) {
				path.push(found[1]);
			} else {
				fail();
			}
			spaces();
			if (text[i] !== '.') {
				return path;
			}
			i++;
		}
	};
	const value = depth => {
		if (depth > MAX_DEPTH) {
			fail();
		}
		if (text.startsWith('"""', i)) {
			return multiline('"');
		}
		if (text.startsWith("'''", i)) {
			return multiline("'");
		}
		let found;
		if (text[i] === '"') {
			found = match(BASIC) ?? fail();
			return unescape(found[1]);
		}
		if (text[i] === "'") {
			found = match(LITERAL) ?? fail();
			return found[1];
		}
		if (text[i] === '[') {
			i++;
			const items = [];
			for (;;) {
				blank();
				if (text[i] === ']') {
					i++;
					return items;
				}
				items.push(value(depth + 1));
				blank();
				if (text[i] === ',') {
					i++;
				} else if (text[i] !== ']') {
					fail();
				}
			}
		}
		if (text[i] === '{') {
			i++;
			const table = {};
			for (;;) {
				blank();
				if (text[i] === '}') {
					i++;
					return table;
				}
				const path = key();
				if (text[i] !== '=') {
					fail();
				}
				i++;
				spaces();
				assign(table, path, value(depth + 1));
				blank();
				if (text[i] === ',') {
					i++;
				} else if (text[i] !== '}') {
					fail();
				}
			}
		}
		found = match(SCALAR) ?? fail();
		const raw = found[0].trimEnd();
		i = found.index + raw.length;
		if (raw === 'true' || raw === 'false') {
			return raw === 'true';
		}
		if (/^\d{4}-\d\d-\d\d|^\d\d:\d\d/.test(raw)) {
			return raw;
		}
		const number = /^[+-]?(inf|nan)$/.test(raw) ? (raw.endsWith('nan') ? NaN : raw.startsWith('-') ? -Infinity : Infinity) : Number(raw.replace(/(?<=[\da-fA-F])_(?=[\da-fA-F])/g, '').replace(/^\+/, ''));
		if (Number.isNaN(number) && !raw.endsWith('nan')) {
			i = found.index;
			fail();
		}
		return number;
	};
	const endOfLine = () => {
		spaces();
		if (text[i] === '#') {
			const end = text.indexOf('\n', i);
			i = end < 0 ? text.length : end;
		}
		if (text[i] === '\r') {
			i++;
		}
		if (i < text.length && text[i] !== '\n') {
			fail();
		}
		return Math.min(i + 1, text.length);
	};

	const statements = [];
	let table = [];
	const seen = new Set();
	for (blank(); i < text.length; blank()) {
		const start = text.lastIndexOf('\n', i - 1) + 1;
		if (text[i] === '[') {
			const array = text[i + 1] === '[';
			i += array ? 2 : 1;
			table = key();
			if (text[i] !== ']' || (array && text[i + 1] !== ']')) {
				fail();
			}
			i += array ? 2 : 1;
			const id = JSON.stringify(table);
			if (!array && seen.has(id)) {
				fail();
			}
			seen.add(id);
			i = endOfLine();
			statements.push({ type: 'table', path: table, array, start, end: i });
		} else {
			const path = key();
			if (text[i] !== '=') {
				fail();
			}
			i++;
			spaces();
			const valueStart = i;
			const parsed = value(0);
			const valueEnd = i;
			i = endOfLine();
			statements.push({ type: 'pair', table, path: [...table, ...path], value: parsed, start, end: i, valueStart, valueEnd });
		}
	}
	return statements;
}

function assign(object, path, value) {
	for (let index = 0; index < path.length - 1; index++) {
		if (!Object.hasOwn(object, path[index])) {
			put(object, path[index], {});
		}
		object = object[path[index]];
		if (Array.isArray(object)) {
			object = object[object.length - 1];
		}
		if (typeof object !== 'object' || object === null) {
			throw new Error('a TOML key is defined twice');
		}
	}
	const last = path[path.length - 1];
	if (Object.hasOwn(object, last)) {
		throw new Error('a TOML key is defined twice');
	}
	put(object, last, value);
}

/** The document as a plain object. */
function toObject(statements) {
	const root = {};
	const arrays = new Set();
	for (const statement of statements) {
		if (statement.type === 'pair') {
			assign(root, statement.path, statement.value);
			continue;
		}
		let node = root;
		statement.path.forEach((part, index) => {
			const id = JSON.stringify(statement.path.slice(0, index + 1));
			const isLast = index === statement.path.length - 1;
			if (statement.array && isLast) {
				if (!Object.hasOwn(node, part)) {
					put(node, part, []);
					arrays.add(id);
				}
				if (!arrays.has(id)) {
					throw new Error('a TOML key is defined twice');
				}
				node[part].push({});
			} else if (!Object.hasOwn(node, part)) {
				put(node, part, {});
			}
			node = node[part];
			if (Array.isArray(node)) {
				node = node[node.length - 1];
			}
		});
	}
	return root;
}

module.exports = { TomlError, parse, toObject };
