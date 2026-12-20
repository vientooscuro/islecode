'use strict';
// A reader and writer for XML property lists (Info.plist, .entitlements). It keeps what it does not edit: elements it does
// not model (data, date) stay as raw XML, and a file in Xcode's usual layout is written back byte for byte.

const ENTITIES = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&apos;': "'" };
const validText = value => !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ud800-\udfff\ufffe\uffff]/u.test(value);
const unescapeXml = text => text.replace(/&(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);/g, entity => {
	if (entity[1] !== '#') return ENTITIES[entity];
	const point = entity[2] === 'x' ? parseInt(entity.slice(3, -1), 16) : Number(entity.slice(2, -1));
	if (point > 0x10ffff) throw new Error(MALFORMED);
	const character = String.fromCodePoint(point);
	if (!validText(character)) throw new Error(MALFORMED);
	return character;
});
const escapeXml = text => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

const HEAD = `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0">\n`;

const MALFORMED = 'The property list is malformed.';
const MAX_DEPTH = 64;

function parse(text, { track = false } = {}) {
	if (text.startsWith('bplist')) {
		throw new Error('This is a binary property list. Convert it to XML (plutil -convert xml1) to edit it here.');
	}
	const start = text.indexOf('<plist');
	if (start === -1) {
		throw new Error('This is not a property list.');
	}
	const open = text.indexOf('>', start);
	const close = text.lastIndexOf('</plist>');
	if (open === -1 || close === -1 || close < open) {
		throw new Error(MALFORMED);
	}
	if (track) {
		const header = text.slice(0, start);
		const trailer = text.slice(close + '</plist>'.length);
		if (!validText(text) || !/^<plist(?:\s|>)/.test(text.slice(start, open + 1))
			|| !/^(?:\s|<\?xml\s[^?]*\?>|<!--(?:[^-]|-(?!-))*-->|<!DOCTYPE\s+plist\s[^<>\[]*>)*$/.test(header)
			|| !/^(?:\s|<!--(?:[^-]|-(?!-))*-->)*$/.test(trailer)) {
			throw new Error(MALFORMED);
		}
	}
	const body = text.slice(open + 1, close);
	const spans = track ? new Map() : undefined;
	let at = 0;
	// Every scan of the text goes through here: a missing terminator is an error, never a position before `at`.
	const find = (needle, from) => {
		const found = body.indexOf(needle, from);
		if (found === -1 || found < from) {
			throw new Error(MALFORMED);
		}
		return found;
	};
	const next = () => {
		for (;;) {
			while (at < body.length && /\s/.test(body[at])) {
				at++;
			}
			if (!body.startsWith('<!--', at)) {
				return;
			}
			at = find('-->', at + 4) + 3;
		}
	};
	const readText = (name, opaque = false) => {
		const end = find(`</${name}>`, at);
		const value = body.slice(at, end);
		if (track && !opaque && /<|&(?!(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);)/.test(value)) throw new Error(MALFORMED);
		at = end + name.length + 3;
		return value;
	};
	const node = (depth, keyStart, keyEnd) => {
		if (depth > MAX_DEPTH) {
			throw new Error(MALFORMED);
		}
		next();
		const start = open + 1 + at;
		const value = readNode(depth);
		spans?.set(value, { start, end: open + 1 + at, keyStart, keyEnd });
		return value;
	};
	const readNode = depth => {
		const start = at;
		const match = /<([A-Za-z_][A-Za-z0-9_.:-]*)((?:\s+[\w.:-]+\s*=\s*(?:"[^"<]*"|'[^'<]*'))*)\s*(\/?)>/y;
		match.lastIndex = at;
		const found = match.exec(body);
		if (!found) {
			throw new Error(MALFORMED);
		}
		at = match.lastIndex;
		const [, name, attributes, selfClosing] = found;
		if (attributes && /^(dict|array|string|integer|real|true|false)$/.test(name)) throw new Error(MALFORMED);
		switch (name) {
			case 'dict': {
				const entries = [];
				const keys = track ? new Set() : undefined;
				while (!selfClosing) {
					const before = at;
					next();
					if (body.startsWith('</dict>', at)) {
						at += 7;
						break;
					}
					if (!body.startsWith('<key>', at)) {
						throw new Error(MALFORMED);
					}
					const keyStart = open + 1 + at;
					at += 5;
					const key = unescapeXml(readText('key'));
					if (keys?.has(key)) throw new Error('The property list contains a duplicate key.');
					keys?.add(key);
					entries.push([key, node(depth + 1, keyStart, open + 1 + at)]);
					if (at <= before) {
						throw new Error(MALFORMED);
					}
				}
				return { t: 'dict', entries };
			}
			case 'array': {
				const items = [];
				while (!selfClosing) {
					const before = at;
					next();
					if (body.startsWith('</array>', at)) {
						at += 8;
						break;
					}
					items.push(node(depth + 1));
					if (at <= before) {
						throw new Error(MALFORMED);
					}
				}
				return { t: 'array', items };
			}
			case 'string':
				return { t: 'string', v: selfClosing ? '' : unescapeXml(readText('string')) };
			case 'integer': {
				const integer = readText('integer');
				// JSON numbers cannot represent every signed 64-bit integer in a plist.
				return { t: 'integer', v: track ? integer.trim() : Number(integer) };
			}
			case 'real':
				return { t: 'real', v: readText('real') };
			case 'true':
			case 'false':
				if (!selfClosing && readText(name).trim()) throw new Error(MALFORMED);
				return { t: name };
			default:
				if (!selfClosing) readText(name, true);
				return { t: 'raw', xml: body.slice(start, at) };
		}
	};
	const root = node(0);
	next();
	if (at !== body.length) {
		throw new Error(MALFORMED);
	}
	return track ? { root, text, spans } : { root };
}

function write(value, depth) {
	const pad = '\t'.repeat(depth);
	switch (value.t) {
		case 'dict':
			return value.entries.length === 0 ? `${pad}<dict/>\n` : `${pad}<dict>\n${value.entries.map(([key, item]) => `${pad}\t<key>${escapeXml(key)}</key>\n${write(item, depth + 1)}`).join('')}${pad}</dict>\n`;
		case 'array':
			return value.items.length === 0 ? `${pad}<array/>\n` : `${pad}<array>\n${value.items.map(item => write(item, depth + 1)).join('')}${pad}</array>\n`;
		case 'string':
			return `${pad}<string>${escapeXml(value.v)}</string>\n`;
		case 'integer':
			return `${pad}<integer>${value.v}</integer>\n`;
		case 'real':
			return `${pad}<real>${value.v}</real>\n`;
		case 'true':
		case 'false':
			return `${pad}<${value.t}/>\n`;
		default:
			return `${pad}${value.xml}\n`;
	}
}

const serialize = doc => `${HEAD}${write(doc.root, 0)}</plist>\n`;
const dictGet = (dict, key) => dict.entries.find(([name]) => name === key)?.[1];

function dictSet(dict, key, node) {
	const found = dict.entries.find(([name]) => name === key);
	if (found) {
		found[1] = node;
	} else {
		dict.entries.push([key, node]);
	}
}

function dictRemove(dict, key) {
	dict.entries = dict.entries.filter(([name]) => name !== key);
}

function toJs(node) {
	switch (node.t) {
		case 'dict':
			return Object.fromEntries(node.entries.map(([key, item]) => [key, toJs(item)]));
		case 'array':
			return node.items.map(toJs);
		case 'true':
			return true;
		case 'false':
			return false;
		case 'integer':
			return node.v;
		case 'raw':
			return { raw: node.xml };
		default:
			return node.v;
	}
}

const fragment = value => write(value, 0).slice(0, -1);

module.exports = { parse, serialize, dictGet, dictSet, dictRemove, toJs, validText, escapeXml, fragment, MAX_DEPTH };
