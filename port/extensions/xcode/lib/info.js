'use strict';
// Info.plist in Target Settings. Paths alternate dictionary keys and array indices as in
// jsonEdit.ts, but an edit replaces only XML spans from xmlplist.parse({ track: true }).
const xml = require('./xmlplist');

const KINDS = new Set(['string', 'bool', 'integer', 'real', 'dict', 'array']);
const RESERVED = new Set(['.', '..', '__proto__', 'constructor', 'prototype']);
const validKey = key => typeof key === 'string' && key.length > 0 && key.length <= 200 && key.trim() === key && !RESERVED.has(key) && xml.validText(key) && !/[\t\n\r/\\<>]/.test(key);

function validPath(path) {
	if (!Array.isArray(path) || !path.length || path.length > xml.MAX_DEPTH) return false;
	for (const part of path) {
		if (!(Number.isSafeInteger(part) && part >= 0) && !validKey(part)) return false;
	}
	return true;
}

function rows(container, enabled = true) {
	const entries = container.t === 'dict' ? container.entries : container.items.entries();
	const result = [];
	for (const [key, node] of entries) {
		const editable = enabled && node.t !== 'raw' && (typeof key === 'number' || validKey(key));
		if (node.t === 'dict' || node.t === 'array') {
			result.push({ key, kind: node.t, editable, value: '', children: rows(node, editable) });
		} else if (node.t === 'raw') {
			const kind = /^<(date|data)\b/.exec(node.xml)?.[1] ?? 'unknown';
			const text = node.xml.replace(/^<[^>]*>|<\/[^>]+>$/g, '').trim();
			result.push({ key, kind, editable, value: text.length > 256 ? text.slice(0, 256) + '…' : text });
		} else {
			const bool = node.t === 'true' || node.t === 'false';
			result.push({ key, kind: bool ? 'bool' : node.t, editable, value: bool ? node.t : String(node.v) });
		}
	}
	return result;
}

function typedValue(kind, value) {
	switch (kind) {
		case 'string':
			if (xml.validText(value)) return { t: kind, v: value };
			break;
		case 'bool':
			if (value === 'true' || value === 'false') return { t: value };
			break;
		case 'integer':
			if (/^-?\d{1,19}$/.test(value)) {
				const number = BigInt(value);
				if (BigInt.asIntN(64, number) === number) return { t: kind, v: String(number) };
			}
			break;
		case 'real':
			if (/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(value) && Number.isFinite(Number(value))) return { t: kind, v: value };
			break;
		case 'dict':
			if (value === '') return { t: kind, entries: [] };
			break;
		case 'array':
			if (value === '') return { t: kind, items: [] };
			break;
	}
	throw new Error(`Enter a valid ${kind} value for Info.plist.`);
}

function child(parent, key) {
	if (parent?.t === 'dict' && typeof key === 'string') return xml.dictGet(parent, key);
	if (parent?.t === 'array' && typeof key === 'number' && key <= parent.items.length) return parent.items[key];
	throw new Error('That key or array index is not valid here.');
}

function indent(text, pos) {
	const prefix = text.slice(text.lastIndexOf('\n', pos - 1) + 1, pos);
	return /^[\t ]*$/.test(prefix) ? prefix : undefined;
}

function erase(text, start, end) {
	const pad = indent(text, start);
	const newline = text.indexOf('\n', end);
	if (pad !== undefined && newline !== -1 && /^[\t \r]*$/.test(text.slice(end, newline))) {
		return text.slice(0, start - pad.length) + text.slice(newline + 1);
	}
	return text.slice(0, start) + text.slice(end);
}

function render(value, text, pad) {
	if (value.t !== 'array' || !value.items.length) return xml.fragment(value);
	// Background Modes writes a list of strings. A compact plist stays compact.
	const step = pad && !pad.includes('\t') ? '  ' : '\t';
	const separator = pad === undefined ? '' : (text.includes('\r\n') ? '\r\n' : '\n') + pad;
	const items = value.items.map(item => (separator ? step : '') + xml.fragment(item));
	return ['<array>', ...items, '</array>'].join(separator);
}

function insert({ text, spans }, parent, key, before, value) {
	const { start, end } = spans.get(parent);
	const self = text[end - 2] === '/';
	const at = before ? spans.get(before).start : self ? start : end - parent.t.length - 3;
	const first = parent.t === 'dict' ? parent.entries[0]?.[1] : parent.items[0];
	const span = spans.get(first);
	const line = indent(text, at);
	const parentIndent = indent(text, start) ?? '';
	const pad = span ? indent(text, span.keyStart ?? span.start) : undefined;
	const inner = pad ?? parentIndent + (parentIndent && !parentIndent.includes('\t') ? '  ' : '\t');
	const eol = text.includes('\r\n') ? '\r\n' : '\n';
	const separator = line === undefined ? '' : eol + inner;
	const name = parent.t === 'dict' ? `<key>${xml.escapeXml(key)}</key>${separator}` : '';
	const entry = name + render(value, text, line === undefined ? undefined : inner);
	if (self) {
		const close = line === undefined ? '' : eol + parentIndent;
		return text.slice(0, start) + `<${parent.t}>${separator}${entry}${close}</${parent.t}>` + text.slice(end);
	}
	if (line === undefined) return text.slice(0, at) + entry + text.slice(at);
	const pos = at - line.length;
	return text.slice(0, pos) + inner + entry + eol + text.slice(pos);
}

// The old key, comments, whitespace and all siblings are left alone for a replacement.
function patch(doc, parent, key, value, add) {
	const { text, spans } = doc;
	const old = child(parent, key);
	if (add) {
		if (parent.t === 'dict' && old) throw new Error('This dictionary already has that key.');
		return insert(doc, parent, key, old, value);
	}
	if (!old) throw new Error('The Info.plist entry no longer exists.');
	if (old.t === 'raw') throw new Error('This value is read-only.');
	const { start, end, keyStart, keyEnd } = spans.get(old);
	if (value) return text.slice(0, start) + render(value, text, indent(text, start)) + text.slice(end);
	const withoutValue = erase(text, start, end);
	return keyStart === undefined ? withoutValue : erase(withoutValue, keyStart, keyEnd);
}

function change(doc, message) {
	const { path, kind, value, add } = message;
	let parent = doc.root;
	for (const part of path.slice(0, -1)) {
		parent = child(parent, part);
	}
	const key = path.at(-1);
	const old = child(parent, key);
	if (message.type === 'removeInfoValue') return patch(doc, parent, key);
	if (!add && (old?.t === 'array' || old?.t === 'dict')) {
		throw new Error('Remove the collection before changing its type.');
	}
	return patch(doc, parent, key, typedValue(kind, value), add);
}

module.exports = { validPath, validKind: kind => KINDS.has(kind), rows, change, patch };
