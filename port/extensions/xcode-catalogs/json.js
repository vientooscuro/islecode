// A lossless JSON layer: a parse that keeps the offset of every node, and edits that replace only the text of what
// changed. Xcode's catalogs are written by Xcode in its own layout, so a re-serialized file would differ everywhere.
// Nodes: object { t: 'o', s, e, m: [{ k, s, e, ks, ke, v }] }, array { t: 'a', s, e, m: [node] }, string { t: 's', s, e },
// literal { t: 'l', s, e }. Strings are decoded on demand.

const MAX_DEPTH = 200;
const plainString = /[^"\\\u0000-\u001f]*/y;
const number = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;

class JsonError extends Error {
	constructor(message, text, offset) {
		const before = text.slice(0, offset);
		const line = before.split('\n').length;
		const column = offset - before.lastIndexOf('\n');
		super(`${message} (line ${line}, column ${column})`);
		this.name = 'JsonError';
		this.offset = offset;
		this.line = line;
		this.column = column;
	}
}

function parse(text) {
	let i = 0;
	const fail = message => {
		throw new JsonError(message, text, i);
	};
	const space = () => {
		for (;;) {
			const c = text.charCodeAt(i);
			if (c === 32 || c === 10 || c === 13 || c === 9) {
				i++;
			} else {
				return;
			}
		}
	};
	const string = () => {
		const s = i++;
		for (;;) {
			plainString.lastIndex = i;
			plainString.exec(text);
			i = plainString.lastIndex;
			const c = text[i];
			if (c === '"') {
				return { t: 's', s, e: ++i };
			}
			if (c !== '\\') {
				fail(c === undefined ? 'Unterminated string' : 'Invalid character in string');
			}
			const escape = text[i + 1];
			if (escape === 'u') {
				if (!/^[0-9a-fA-F]{4}$/.test(text.slice(i + 2, i + 6))) {
					i += 2;
					fail('Invalid unicode escape');
				}
				i += 6;
			} else if (escape !== undefined && '"\\/bfnrt'.includes(escape)) {
				i += 2;
			} else {
				i++;
				fail('Invalid escape');
			}
		}
	};
	const value = depth => {
		if (depth > MAX_DEPTH) {
			fail('Nesting too deep');
		}
		space();
		const c = text[i];
		if (c === '{') {
			const node = { t: 'o', s: i++, e: 0, m: [] };
			space();
			if (text[i] === '}') {
				node.e = ++i;
				return node;
			}
			for (;;) {
				space();
				if (text[i] !== '"') {
					fail('Expected a property name');
				}
				const key = string();
				space();
				if (text[i] !== ':') {
					fail('Expected ":"');
				}
				const ke = key.e;
				i++;
				const v = value(depth + 1);
				node.m.push({ k: decode(text, key), s: key.s, e: v.e, ks: key.s, ke, v });
				space();
				if (text[i] === ',') {
					i++;
				} else if (text[i] === '}') {
					node.e = ++i;
					return node;
				} else {
					fail('Expected "," or "}"');
				}
			}
		}
		if (c === '[') {
			const node = { t: 'a', s: i++, e: 0, m: [] };
			space();
			if (text[i] === ']') {
				node.e = ++i;
				return node;
			}
			for (;;) {
				node.m.push(value(depth + 1));
				space();
				if (text[i] === ',') {
					i++;
				} else if (text[i] === ']') {
					node.e = ++i;
					return node;
				} else {
					fail('Expected "," or "]"');
				}
			}
		}
		if (c === '"') {
			return string();
		}
		for (const word of ['true', 'false', 'null']) {
			if (text.startsWith(word, i)) {
				const s = i;
				i += word.length;
				return { t: 'l', s, e: i };
			}
		}
		number.lastIndex = i;
		const match = number.exec(text);
		if (!match) {
			fail('Unexpected token');
		}
		const s = i;
		i += match[0].length;
		return { t: 'l', s, e: i };
	};
	const root = value(0);
	space();
	if (i < text.length) {
		fail('Unexpected content after the value');
	}
	return root;
}

function decode(text, node) {
	if (node.t === 's') {
		const raw = text.slice(node.s + 1, node.e - 1);
		return raw.includes('\\') ? JSON.parse(`"${raw}"`) : raw;
	}
	return JSON.parse(text.slice(node.s, node.e));
}

/** The plain value of a node. Objects get null prototypes' worth of care: keys are defined, never assigned. */
function valueOf(text, node) {
	if (node.t === 'o') {
		const object = {};
		for (const member of node.m) {
			Object.defineProperty(object, member.k, { value: valueOf(text, member.v), enumerable: true, writable: true, configurable: true });
		}
		return object;
	}
	return node.t === 'a' ? node.m.map(item => valueOf(text, item)) : decode(text, node);
}

/** The last member named `key` of an object node (JSON.parse's rule), with its index. */
function find(node, key) {
	if (node?.t !== 'o') {
		return undefined;
	}
	for (let index = node.m.length - 1; index >= 0; index--) {
		if (node.m[index].k === key) {
			return { member: node.m[index], index };
		}
	}
	return undefined;
}

function detectFormat(text, root) {
	const first = root.t === 'o' ? root.m[0] : undefined;
	const sep = first ? text.slice(first.ke, first.v.s) : ' : ';
	const empty = /[{[]\s*[}\]]/.exec(text);
	return {
		eol: text.includes('\r\n') ? '\r\n' : '\n',
		indent: /^([ \t]+)\S/m.exec(text)?.[1] ?? '  ',
		sep: /^\s*:\s*$/.test(sep) ? sep : ' : ',
		empty: empty ? (empty[0].includes('\n') ? 'xcode' : 'compact') : sep.startsWith(' ') ? 'xcode' : 'compact',
	};
}

function serialize(value, fmt, indent) {
	if (Array.isArray(value) || (value && typeof value === 'object')) {
		const inner = indent + fmt.indent;
		const lines = Array.isArray(value)
			? value.map(item => inner + serialize(item, fmt, inner))
			: Object.keys(value)
					.filter(key => value[key] !== undefined)
					.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
					.map(key => `${inner}${JSON.stringify(key)}${fmt.sep}${serialize(value[key], fmt, inner)}`);
		const [open, close] = Array.isArray(value) ? '[]' : '{}';
		return lines.length ? `${open}${fmt.eol}${lines.join(`,${fmt.eol}`)}${fmt.eol}${indent}${close}` : emptyOf(open, close, fmt, indent);
	}
	return JSON.stringify(value);
}

function emptyOf(open, close, fmt, indent) {
	return fmt.empty === 'xcode' ? `${open}${fmt.eol}${fmt.eol}${indent}${close}` : open + close;
}

/** The whitespace that starts the line `offset` is on. */
function lineIndent(text, offset) {
	const start = text.lastIndexOf('\n', offset - 1) + 1;
	return /^[ \t]*/.exec(text.slice(start, offset))[0];
}

function replaceNode(text, fmt, node, value) {
	return { start: node.s, end: node.e, text: serialize(value, fmt, lineIndent(text, node.s)) };
}

function sortedBy(keys) {
	return keys.every((key, index) => index === 0 || keys[index - 1] <= key);
}

/** Adds a member to an object node: in its place when the keys are in order, else last. */
function insertMember(text, fmt, object, key, value) {
	const indent = lineIndent(text, object.s);
	if (!object.m.length || !text.slice(object.s, object.e).includes('\n')) {
		const members = object.m.map(member => [member.k, valueOf(text, member.v)]);
		const next = Object.fromEntries([...members, [key, value]]);
		return { start: object.s, end: object.e, text: serialize(next, fmt, indent) };
	}
	const member = `${JSON.stringify(key)}${fmt.sep}`;
	const keys = object.m.map(item => item.k);
	const before = sortedBy(keys) ? object.m.find(item => item.k > key) : undefined;
	if (before) {
		const at = lineIndent(text, before.s);
		return { start: before.s, end: before.s, text: `${member}${serialize(value, fmt, at)},${fmt.eol}${at}` };
	}
	const last = object.m.at(-1);
	const at = lineIndent(text, last.s);
	return { start: last.e, end: last.e, text: `,${fmt.eol}${at}${member}${serialize(value, fmt, at)}` };
}

/** Adds an item to an array node at `index` (the end when omitted). */
function insertItem(text, fmt, array, value, index = array.m.length) {
	const indent = lineIndent(text, array.s);
	if (!array.m.length || !text.slice(array.s, array.e).includes('\n')) {
		const items = array.m.map(item => valueOf(text, item));
		items.splice(index, 0, value);
		return { start: array.s, end: array.e, text: serialize(items, fmt, indent) };
	}
	if (index < array.m.length) {
		const at = lineIndent(text, array.m[index].s);
		return { start: array.m[index].s, end: array.m[index].s, text: `${serialize(value, fmt, at)},${fmt.eol}${at}` };
	}
	const last = array.m.at(-1);
	const at = lineIndent(text, last.s);
	return { start: last.e, end: last.e, text: `,${fmt.eol}${at}${serialize(value, fmt, at)}` };
}

/** Removes member or item `index` of a container node. */
function removeMember(text, fmt, container, index) {
	const members = container.m;
	if (members.length === 1) {
		const [open, close] = container.t === 'o' ? '{}' : '[]';
		return { start: container.s, end: container.e, text: emptyOf(open, close, fmt, lineIndent(text, container.s)) };
	}
	const start = members[index].s;
	if (index < members.length - 1) {
		return { start, end: members[index + 1].s, text: '' };
	}
	return { start: members[index - 1].e, end: members[index].e, text: '' };
}

/** Applies non-overlapping edits given against `text`. */
function applyEdits(text, edits) {
	let result = text;
	for (const edit of [...edits].sort((a, b) => b.start - a.start || b.end - a.end)) {
		result = result.slice(0, edit.start) + edit.text + result.slice(edit.end);
	}
	return result;
}

module.exports = { JsonError, parse, decode, valueOf, find, detectFormat, serialize, lineIndent, replaceNode, insertMember, insertItem, removeMember, applyEdits };
