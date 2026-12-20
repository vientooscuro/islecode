'use strict';
// The conditional-compilation directives of a document, found without tokenizing it: one native regex pass jumps from
// one comment, string or directive start to the next, so the JavaScript work grows with those, not with the
// characters. A directive inside a block comment or a multi-line string is skipped, as the compiler skips it.
const { parse } = require('./expr');

const DIALECT = {
	swift: 'swift',
	'objective-c': 'c',
	'objective-cpp': 'c',
	c: 'c',
	cpp: 'c',
};

const SWIFT = /(\/\*)|(\/\/)|(#*""")|(#*")|^[ \t]*#(if|elseif|else|endif)\b/gm;
const C = /(\/\*)|(\/\/)|(")|(')|^[ \t]*#[ \t]*(if|ifdef|ifndef|elif|elifdef|elifndef|else|endif|define|undef)\b/gm;
const NESTED_COMMENT = /\/\*|\*\//g;
const CONTINUES = /(?:&&|\|\|)\s*$/;
const MAX_CONTINUATION = 8;

function lineEnd(text, at) {
	const end = text.indexOf('\n', at);
	return end === -1 ? text.length : end;
}

// Past the end of a Swift block comment that opens at `at`; Swift comments nest.
function swiftCommentEnd(text, at) {
	NESTED_COMMENT.lastIndex = at + 2;
	let depth = 1;
	for (let match; (match = NESTED_COMMENT.exec(text));) {
		depth += match[0] === '/*' ? 1 : -1;
		if (depth === 0) return NESTED_COMMENT.lastIndex;
	}
	return text.length;
}

function cCommentEnd(text, at) {
	const end = text.indexOf('*/', at + 2);
	return end === -1 ? text.length : end + 2;
}

// Past the closing quote of a one-line string opening at `at` (after `hashes` `#` and the quote), or the line end.
function lineStringEnd(text, at, quote, hashes) {
	const end = lineEnd(text, at);
	const closing = quote + '#'.repeat(hashes);
	for (let index = at; index < end; index++) {
		if (hashes === 0 && text[index] === '\\') {
			index++;
			continue;
		}
		if (text.startsWith(closing, index)) return index + closing.length;
	}
	return end;
}

const balanced = text => {
	let depth = 0;
	for (const char of text) depth += char === '(' ? 1 : char === ')' ? -1 : 0;
	return depth <= 0;
};

/**
 * `{ directives, defines }` of a document's text. A directive is { line, endLine, kind: 'if'|'elseif'|'else'|'endif',
 * text, parsed } with `text` the condition; `defines` holds the names a C file defines or undefines itself.
 */
function scan(text, languageId) {
	const dialect = DIALECT[languageId];
	const directives = [];
	const defines = new Set();
	if (!dialect || !text.includes('#')) return { dialect, directives, defines };
	const pattern = dialect === 'swift' ? SWIFT : C;
	pattern.lastIndex = 0;
	let counted = 0;
	let line = 0;
	const lineOf = at => {
		for (let next = text.indexOf('\n', counted); next !== -1 && next < at; next = text.indexOf('\n', next + 1)) {
			line++;
			counted = next + 1;
		}
		return line;
	};
	for (let match; (match = pattern.exec(text));) {
		const at = match.index;
		if (match[1]) {
			pattern.lastIndex = dialect === 'swift' ? swiftCommentEnd(text, at) : cCommentEnd(text, at);
		} else if (match[2]) {
			pattern.lastIndex = lineEnd(text, at);
		} else if (match[3]) {
			if (dialect === 'swift') {
				const hashes = match[3].length - 3;
				const closing = '"""' + '#'.repeat(hashes);
				const end = text.indexOf(closing, at + match[3].length);
				pattern.lastIndex = end === -1 ? text.length : end + closing.length;
			} else {
				pattern.lastIndex = lineStringEnd(text, at + 1, '"', 0);
			}
		} else if (match[4]) {
			const hashes = dialect === 'swift' ? match[4].length - 1 : 0;
			pattern.lastIndex = lineStringEnd(text, at + match[4].length, dialect === 'swift' ? '"' : "'", hashes);
		} else {
			const start = lineOf(at);
			let end = lineEnd(text, pattern.lastIndex);
			let rest = text.slice(pattern.lastIndex, end);
			let endLine = start;
			let next = end;
			// A comment that opens on the directive line ends the condition; the scan goes on from it.
			const cut = rest.search(/\/\*|\/\//);
			if (cut !== -1) {
				next = pattern.lastIndex + cut;
				rest = rest.slice(0, cut);
			}
			if (dialect === 'c') {
				while (cut === -1 && rest.endsWith('\\') && end < text.length && endLine - start < MAX_CONTINUATION) {
					const following = lineEnd(text, end + 1);
					rest = rest.slice(0, -1) + ' ' + text.slice(end + 1, following);
					end = next = following;
					endLine++;
				}
			} else {
				while (cut === -1 && (CONTINUES.test(rest) || !balanced(rest)) && end < text.length && endLine - start < MAX_CONTINUATION) {
					const following = lineEnd(text, end + 1);
					const more = text.slice(end + 1, following);
					if (/^\s*#/.test(more)) break;
					rest += ' ' + more.replace(/\/\/.*$/, '');
					end = next = following;
					endLine++;
				}
			}
			pattern.lastIndex = next;
			const condition = rest.trim();
			let kind = match[5];
			if (kind === 'define' || kind === 'undef') {
				const name = /^[A-Za-z_][A-Za-z0-9_]*/.exec(condition)?.[0];
				if (name) defines.add(name);
				continue;
			}
			let source = condition;
			if (kind === 'ifdef' || kind === 'elifdef') source = `defined(${condition})`;
			if (kind === 'ifndef' || kind === 'elifndef') source = `!defined(${condition})`;
			kind = kind.startsWith('elif') ? 'elseif' : kind.startsWith('if') ? 'if' : kind;
			const directive = { line: start, endLine: lineOf(end), kind, text: source };
			if (kind === 'if' || kind === 'elseif') directive.parsed = parse(dialect, source);
			directives.push(directive);
		}
	}
	return { dialect, directives, defines };
}

module.exports = { scan, DIALECT };
