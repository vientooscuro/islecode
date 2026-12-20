'use strict';
// A reader and writer for XML property lists (Info.plist, .entitlements). It keeps what it does not edit: elements it does
// not model (data, date) stay as raw XML, and a file in Xcode's usual layout is written back byte for byte.

const ENTITIES = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&apos;': "'" };
const unescapeXml = text => text.replace(/&(amp|lt|gt|quot|apos);/g, entity => ENTITIES[entity]);
const escapeXml = text => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

const HEAD = `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0">\n`;

const MALFORMED = 'The property list is malformed.';
const MAX_DEPTH = 64;

function parse(text) {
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
	const body = text.slice(open + 1, close);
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
	const readText = name => {
		const end = find(`</${name}>`, at);
		const value = body.slice(at, end);
		at = end + name.length + 3;
		return value;
	};
	const node = depth => {
		if (depth > MAX_DEPTH) {
			throw new Error(MALFORMED);
		}
		next();
		const match = /<([A-Za-z]+)\s*(\/?)>/y;
		match.lastIndex = at;
		const found = match.exec(body);
		if (!found) {
			throw new Error(MALFORMED);
		}
		at = match.lastIndex;
		const [, name, selfClosing] = found;
		switch (name) {
			case 'dict': {
				const entries = [];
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
					at += 5;
					const key = unescapeXml(readText('key'));
					entries.push([key, node(depth + 1)]);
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
			case 'integer':
				return { t: 'integer', v: Number(readText('integer')) };
			case 'real':
				return { t: 'real', v: readText('real') };
			case 'true':
			case 'false':
				return { t: name };
			default:
				return { t: 'raw', xml: selfClosing ? `<${name}/>` : `<${name}>${readText(name)}</${name}>` };
		}
	};
	const root = node(0);
	next();
	if (at !== body.length) {
		throw new Error(MALFORMED);
	}
	return { root };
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

module.exports = { parse, serialize, dictGet, dictSet, dictRemove, toJs };
