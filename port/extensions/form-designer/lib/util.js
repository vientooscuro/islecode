'use strict';
// Text edits `{ start, end, text }` shared by the form formats and the code beside them. Nothing is ever re-serialized:
// what an edit does not name stays byte-identical.
const { applyEdits, eolOf } = require('../../xcode-storyboard/lib/xml');

class FormError extends Error {}

const need = (value, message) => {
	if (value === undefined || value === null || value === false) throw new FormError(message);
	return value;
};

const IDENT = /^[A-Za-z_][A-Za-z0-9_]{0,126}$/;
const checkName = name => {
	if (typeof name !== 'string' || !IDENT.test(name)) throw new FormError('A name starts with a letter and has only letters, digits and underscores.');
	return name;
};

/** The text with the content of comments, strings and characters blanked, same length: C++, C# and Java. */
function mask(text) {
	const out = [];
	let at = 0;
	const blank = (from, to) => { out.push(text.slice(at, from), text.slice(from, to).replace(/[^\r\n]/g, ' ')); at = to; };
	const token = /\/\/[^\r\n]*|\/\*[\s\S]*?(?:\*\/|$)|"""[\s\S]*?(?:"""|$)|R"([^\s()\\]{0,16})\([\s\S]*?(?:\)\1"|$)|(?:\$@|@\$|@)"(?:[^"]|"")*(?:"|$)|"(?:[^"\\\r\n]|\\[\s\S])*(?:"|$|(?=[\r\n]))|'(?:[^'\\\r\n]|\\.)*'/g;
	for (let found = token.exec(text); found; found = token.exec(text)) {
		// A digit separator of C++ (1'000) is no character.
		if (found[0][0] === "'" && /[0-9a-fA-F]/.test(text[found.index - 1] ?? '')) { token.lastIndex = found.index + 1; continue; }
		if (found[0].length === 0) { token.lastIndex++; continue; }
		blank(found.index, found.index + found[0].length);
	}
	out.push(text.slice(at));
	return out.join('');
}

/** The offset of the bracket that closes the one at `open` in masked text, or -1. */
function closing(masked, open) {
	const pairs = { '{': '}', '(': ')', '[': ']' };
	const [left, right] = [masked[open], pairs[masked[open]]];
	let depth = 0;
	for (let i = open; i < masked.length; i++) {
		if (masked[i] === left) depth++;
		else if (masked[i] === right && --depth === 0) return i;
	}
	return -1;
}

const lineStart = (text, at) => text.lastIndexOf('\n', at - 1) + 1;
const lineEnd = (text, at) => { const end = text.indexOf('\n', at); return end === -1 ? text.length : end + 1; };
const indentAt = (text, at) => /^[ \t]*/.exec(text.slice(lineStart(text, at), at + 200))[0];

/** The use of an identifier as this form's member: bare, or through `this`. Another object's member stays. */
function renameIn(text, from, to, { through = ['this'], bare = true } = {}) {
	const masked = mask(text);
	const edits = [];
	for (const found of masked.matchAll(new RegExp(`\\b${from}\\b`, 'g'))) {
		const before = masked.slice(Math.max(0, found.index - 40), found.index);
		const access = /(\w*)\s*(\.|->|::)\s*$/.exec(before);
		if (access ? through.includes(access[1]) : bare) edits.push({ start: found.index, end: found.index + from.length, text: to });
	}
	return edits;
}

/** Drops an edit that lies inside another deletion, for a selection of a container and its children. */
function outermost(edits) {
	const sorted = [...edits].sort((a, b) => a.start - b.start || b.end - a.end);
	const kept = [];
	for (const edit of sorted) {
		const last = kept.at(-1);
		if (last && edit.start < last.end && edit.end <= last.end && last.text === '') continue;
		if (last && last.start === edit.start && last.end === edit.end && last.text === edit.text && edit.end > edit.start) continue;
		kept.push(edit);
	}
	return kept;
}

/** `base1`, `base2`: the first number that no node has. */
function freshName(taken, base) {
	const lower = new Set([...taken].map(name => name.toLowerCase()));
	for (let i = 1; ; i++) if (!lower.has(`${base}${i}`.toLowerCase())) return `${base}${i}`;
}

const round = value => Math.round(value);

module.exports = { FormError, need, checkName, mask, closing, lineStart, lineEnd, indentAt, renameIn, outermost, freshName, applyEdits, eolOf, round };
