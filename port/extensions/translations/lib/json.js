'use strict';
// JSON with the offset of every key and value, and insertion that keeps the surrounding layout.
const MAX_DEPTH = 64;

function parse(text) {
	let at = 0;
	const fail = () => {
		throw new SyntaxError(`Unexpected JSON at offset ${at}`);
	};
	const skip = () => {
		for (;;) {
			const code = text.charCodeAt(at);
			if (code === 32 || code === 9 || code === 10 || code === 13 || code === 0xfeff) {
				at++;
			} else {
				return;
			}
		}
	};
	const string = () => {
		const start = at;
		if (text[at] !== '"') {
			fail();
		}
		for (at++; at < text.length && text[at] !== '"'; at++) {
			if (text[at] === '\\') {
				at++;
			}
		}
		if (text[at] !== '"') {
			fail();
		}
		at++;
		return JSON.parse(text.slice(start, at));
	};
	const value = depth => {
		if (depth > MAX_DEPTH) {
			fail();
		}
		skip();
		const start = at;
		const open = text[at];
		if (open === '"') {
			const read = string();
			return { type: 'string', value: read, start, end: at };
		}
		if (open === '{' || open === '[') {
			const close = open === '{' ? '}' : ']';
			const members = [];
			at++;
			skip();
			while (text[at] !== close) {
				const member = { start: at };
				if (open === '{') {
					member.key = string();
					skip();
					if (text[at++] !== ':') {
						fail();
					}
				}
				member.value = value(depth + 1);
				members.push(member);
				skip();
				if (text[at] === ',') {
					at++;
					skip();
				} else if (text[at] !== close) {
					fail();
				}
			}
			at++;
			return { type: open === '{' ? 'object' : 'array', members, start, end: at };
		}
		const literal = /true|false|null|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
		literal.lastIndex = at;
		const match = literal.exec(text) ?? fail();
		at += match[0].length;
		return { type: 'literal', value: JSON.parse(match[0]), start, end: at };
	};
	const root = value(0);
	skip();
	if (at < text.length) {
		fail();
	}
	return root;
}

const member = (node, key) => node?.type === 'object' ? node.members.findLast(item => item.key === key) : undefined;

function style(text) {
	const indent = /\n([ \t]+)\S/.exec(text)?.[1] ?? '\t';
	return { indent, eol: text.includes('\r\n') ? '\r\n' : '\n', colon: /"[ \t]{0,4}:[ \t]{1,4}/.test(text) || !text.includes('":') ? (/"[ \t]+:/.test(text) ? ' : ' : ': ') : ':' };
}

const indentOf = (text, offset) => /^[ \t]*/.exec(text.slice(text.lastIndexOf('\n', offset - 1) + 1, offset))[0];

function serialize(value, format, indent) {
	if (value === null || typeof value !== 'object') {
		return JSON.stringify(value);
	}
	const inner = indent + format.indent;
	const lines = Object.entries(value).map(([key, item]) => `${inner}${JSON.stringify(key)}${format.colon}${serialize(item, format, inner)}`);
	return lines.length ? `{${format.eol}${lines.join(`,${format.eol}`)}${format.eol}${indent}}` : '{}';
}

/**
 * The text with `key: value` added to `node`, after the first of `after` that the object has,
 * else before the first of `before`, else last.
 */
function insert(text, node, key, value, after = [], before = []) {
	const format = style(text);
	const items = node.members;
	const oneLine = items.length > 0 && !text.slice(node.start, node.end).includes('\n');
	const outer = indentOf(text, node.start);
	const indent = items.length ? indentOf(text, items[0].start) : outer + format.indent;
	const entry = `${JSON.stringify(key)}${format.colon}${serialize(value, format, indent)}`;
	const separator = oneLine ? ', ' : `,${format.eol}${indent}`;
	const splice = (from, to, added) => text.slice(0, from) + added + text.slice(to);
	if (!items.length) {
		return splice(node.start, node.end, `{${format.eol}${indent}${entry}${format.eol}${outer}}`);
	}
	const find = names => names.map(name => items.findLast(item => item.key === name)).find(Boolean);
	const previous = find(after);
	const next = previous ? undefined : find(before);
	if (next) {
		return splice(next.start, next.start, entry + separator);
	}
	const end = (previous ?? items[items.length - 1]).value.end;
	return splice(end, end, separator + entry);
}

module.exports = { parse, member, insert, serialize, style };
