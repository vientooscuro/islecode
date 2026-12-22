'use strict';
// Reading classes and methods in C++, C# and Java by brackets, with comments and strings blanked.
const { mask, closing, lineStart, lineEnd, indentAt, eolOf } = require('../util');

/** The body of a class: { at, open, close } offsets, or undefined. */
function classBody(masked, name) {
	const short = name.split(/[.:]+/).at(-1).replace(/^.*\$/, '');
	for (const found of masked.matchAll(new RegExp(`\\b(?:class|struct|record)\\s+(?:[A-Z_][A-Z0-9_]*\\s+)?${short}\\b(?!\\s*[;*&])[^;{}]*\\{`, 'g'))) {
		const open = found.index + found[0].length - 1;
		const close = closing(masked, open);
		if (close !== -1) return { at: found.index, open, close };
	}
	return undefined;
}

/** The method `name` with a body inside [from, to): { at, open, close }. */
function methodBody(masked, name, from = 0, to = masked.length) {
	const pattern = new RegExp(`\\b${name}\\s*\\(`, 'g');
	pattern.lastIndex = from;
	for (let found = pattern.exec(masked); found && found.index < to; found = pattern.exec(masked)) {
		const end = closing(masked, found.index + found[0].length - 1);
		if (end === -1) return undefined;
		const after = /^[\s\w,.<>:]*\{/.exec(masked.slice(end + 1, end + 400));
		if (!after || /[.>=(,]\s*$/.test(masked.slice(Math.max(0, found.index - 20), found.index))) continue;
		const open = end + after[0].length;
		return { at: found.index, open, close: closing(masked, open) };
	}
	return undefined;
}

/** Where the caret goes in a method's body: its first empty line, else after the bracket. */
function bodyOffset(text, method) {
	const body = text.slice(method.open + 1, method.close);
	const blank = /\n([ \t]+)(?=\r?\n)/.exec(body);
	return blank ? method.open + 1 + blank.index + 1 + blank[1].length : method.open + 1;
}

/** Puts lines before the bracket that closes a class. */
function atEndOf(text, body, lines) {
	const eol = eolOf(text);
	const start = lineStart(text, body.close);
	const alone = text.slice(start, body.close).trim() === '';
	const at = alone ? start : body.close;
	return { start: at, end: at, text: (alone ? '' : eol) + lines.join(eol) + eol };
}

const unitOf = (text, body) => {
	const line = /\n([ \t]+)\S/.exec(text.slice(body.open, body.close));
	const outer = indentAt(text, body.at);
	return line && line[1].length > outer.length && line[1].startsWith(outer) ? line[1].slice(outer.length) : '    ';
};
const afterLine = (text, at, added) => { const end = lineEnd(text, at); return { start: end, end, text: (text[end - 1] === '\n' ? '' : eolOf(text)) + added }; };
const wholeLine = (text, start, end) => ({ start: lineStart(text, start), end: lineEnd(text, end), text: '' });

function classBases(files, pattern) {
	const bases = new Map();
	for (const { text } of files) for (const found of mask(text).matchAll(pattern)) if (!bases.has(found[1])) bases.set(found[1], found[2].split(/[.:]+/).at(-1));
	return bases;
}

module.exports = { classBody, methodBody, bodyOffset, atEndOf, unitOf, afterLine, wholeLine, classBases };
