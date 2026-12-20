'use strict';
// The conditional-compilation directives of a document, found without tokenizing it: a native regex jumps from one
// `/`, `"` or `#` to the next and each comment or string is skipped whole, so the JavaScript work grows with the
// comments and strings, not with the characters. A directive inside a block comment or a multi-line string is
// skipped, as the compiler skips it.
const { parse } = require('./expr');

const DIALECT = {
	swift: 'swift',
	'objective-c': 'c',
	'objective-cpp': 'c',
	c: 'c',
	cpp: 'c',
};

// Only these characters can start a comment, a string or a directive. Jumping between them with a one-character
// class lets the regex engine skip the rest at native speed; an alternation of whole tokens tests every position.
const SWIFT_START = /[/"#]/g;
const C_START = /[/"'#]/g;
const SWIFT_DIRECTIVE = /#(if|elseif|else|endif)\b/y;
const C_DIRECTIVE = /#[ \t]*(if|ifdef|ifndef|elif|elifdef|elifndef|else|endif|define|undef)\b/y;
const PLAIN_STRING = /(?:[^"\\\n]|\\.)*/y;
const CHAR_LITERAL = /(?:[^'\\\n]|\\.)*/y;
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

// Past the closing quote of a one-line string whose text starts at `at`, or the line end. A raw string (`hashes` > 0)
// has no escapes and closes with the quote and as many `#`.
function lineStringEnd(text, at, quote, hashes) {
	if (hashes === 0) {
		const pattern = quote === '"' ? PLAIN_STRING : CHAR_LITERAL;
		pattern.lastIndex = at;
		pattern.exec(text);
		return text[pattern.lastIndex] === quote ? pattern.lastIndex + 1 : pattern.lastIndex;
	}
	const end = lineEnd(text, at);
	const close = text.indexOf(quote + '#'.repeat(hashes), at);
	return close === -1 || close > end ? end : close + 1 + hashes;
}

// Whether only spaces and tabs stand between the line start and `at`.
function atLineStart(text, at) {
	for (let index = at - 1; index >= 0; index--) {
		const char = text[index];
		if (char === '\n') return true;
		if (char !== ' ' && char !== '\t') return false;
	}
	return true;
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
	const swift = dialect === 'swift';
	const pattern = swift ? SWIFT_START : C_START;
	const keyword = swift ? SWIFT_DIRECTIVE : C_DIRECTIVE;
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
		const char = text[at];
		if (char === '/') {
			const next = text[at + 1];
			if (next === '*') pattern.lastIndex = swift ? swiftCommentEnd(text, at) : cCommentEnd(text, at);
			else if (next === '/') pattern.lastIndex = lineEnd(text, at);
			continue;
		}
		if (char === "'") {
			pattern.lastIndex = lineStringEnd(text, at + 1, "'", 0);
			continue;
		}
		let hashes = 0;
		if (swift && char === '#') while (text[at + hashes] === '#') hashes++;
		if (text[at + hashes] === '"') {
			const open = at + hashes;
			if (swift && text.startsWith('"""', open)) {
				const closing = '"""' + '#'.repeat(hashes);
				const close = text.indexOf(closing, open + 3);
				pattern.lastIndex = close === -1 ? text.length : close + closing.length;
			} else {
				pattern.lastIndex = lineStringEnd(text, open + 1, '"', hashes);
			}
			continue;
		}
		if (char !== '#') continue;
		keyword.lastIndex = at;
		const found = keyword.exec(text);
		if (!found || !atLineStart(text, at)) {
			pattern.lastIndex = at + Math.max(1, hashes);
			continue;
		}
		pattern.lastIndex = keyword.lastIndex;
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
		let kind = found[1];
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
	return { dialect, directives, defines };
}

module.exports = { scan, DIALECT };
