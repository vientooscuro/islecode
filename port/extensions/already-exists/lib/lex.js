'use strict';
// A small tokenizer: enough to find declarations and compare them, not to compile them.

const ID = 0;
const KEYWORD = 1;
const NUMBER = 2;
const STRING = 3;
const PUNCT = 4;

const LANGUAGES = {
	ts: 'js', tsx: 'js', mts: 'js', cts: 'js', js: 'js', jsx: 'js', mjs: 'js', cjs: 'js',
	py: 'python', rs: 'rust', go: 'go', swift: 'swift', kt: 'kotlin', kts: 'kotlin', java: 'java',
};

const words = text => new Set(text.split(' '));
const KEYWORDS = {
	js: words('as async await break case catch class const continue default delete do else enum export extends false finally for from function get if implements import in instanceof interface let new null of private protected public readonly return set static super switch this throw true try type typeof undefined var void while yield'),
	python: words('False None True and as assert async await break class continue def del elif else except finally for from global if import in is lambda nonlocal not or pass raise return try while with yield self cls'),
	rust: words('Self as async await break const continue crate dyn else enum extern false fn for if impl in let loop match mod move mut pub ref return self static struct super trait true type unsafe use where while'),
	go: words('break case chan const continue default defer else fallthrough for func go goto if import interface map package range return select struct switch type var nil true false'),
	swift: words('Self actor as associatedtype async await break case catch class continue default defer do else enum extension false fileprivate final for func guard if import in init inout internal is let mutating nil open override private protocol public repeat return self static struct super switch throw throws true try typealias var weak where while'),
	kotlin: words('as break by class companion continue data do else false final for fun if in interface internal is null object open override package private protected public return sealed super suspend this throw true try typealias val var when while'),
	java: words('abstract assert boolean break byte case catch char class continue default do double else enum extends final finally float for if implements import instanceof int interface long native new null package private protected public record return short static super switch synchronized this throw throws transient true false try var void volatile while'),
};

const OPERATORS = ['===', '!==', '...', '..=', '=>', '->', '::', ':=', '==', '!=', '<=', '>=', '&&', '||', '??', '?.', '+=', '-=', '*=', '/=', '++', '--', '..'];
const IDENTIFIER = /[A-Za-z_$\u0080-\uffff][\w$\u0080-\uffff]*/y;
const NUMERIC = /\d[\w.]*/y;
// After these a slash starts a regular expression, not a division.
const BEFORE_REGEX = words('( [ { , ; : = == === != !== ! && || ?? ? + - * / => return typeof case');

/** The index after the closing `quote`, or -1 when it is not closed (before the end of the line, unless `multiline`). */
function closing(text, from, quote, multiline, escapes = true) {
	for (let i = from; i < text.length; i++) {
		const c = text[i];
		if (escapes && c === '\\') {
			i++;
		} else if (c === '\n' && !multiline) {
			return -1;
		} else if (text.startsWith(quote, i)) {
			return i + quote.length;
		}
	}
	return -1;
}

/** The index after the template literal that starts at `from`. */
function template(text, from) {
	let braces = 0;
	for (let i = from + 1; i < text.length; i++) {
		const c = text[i];
		if (c === '\\') {
			i++;
		} else if (braces === 0) {
			if (c === '`') {
				return i + 1;
			}
			if (c === '$' && text[i + 1] === '{') {
				braces = 1;
				i++;
			}
		} else if (c === '{') {
			braces++;
		} else if (c === '}') {
			braces--;
		} else if (c === '"' || c === '\'') {
			const end = closing(text, i + 1, c, false);
			i = end < 0 ? i : end - 1;
		} else if (c === '`') {
			const end = closing(text, i + 1, '`', true);
			i = end < 0 ? i : end - 1;
		}
	}
	return text.length;
}

function regexEnd(text, from) {
	let set = false;
	for (let i = from + 1; i < text.length; i++) {
		const c = text[i];
		if (c === '\\') {
			i++;
		} else if (c === '\n') {
			return -1;
		} else if (c === '[') {
			set = true;
		} else if (c === ']') {
			set = false;
		} else if (c === '/' && !set) {
			return i + 1;
		}
	}
	return -1;
}

function blockComment(text, from, nests) {
	let depth = 1;
	for (let i = from + 2; i < text.length; i++) {
		if (text[i] === '*' && text[i + 1] === '/') {
			i++;
			if (--depth === 0) {
				return i + 1;
			}
		} else if (nests && text[i] === '/' && text[i + 1] === '*') {
			i++;
			depth++;
		}
	}
	return text.length;
}

/** Tokens as `{ v, k, l, c }`: text, kind, line and column, both from zero. */
function lex(text, language) {
	const tokens = [];
	const keywords = KEYWORDS[language];
	const python = language === 'python';
	const nests = language === 'rust' || language === 'swift' || language === 'kotlin';
	const triple = python || language === 'swift' || language === 'kotlin' || language === 'java';
	let line = 0;
	let lineStart = 0;
	let i = 0;
	const push = (v, k, end) => {
		tokens.push({ v, k, l: line, c: i - lineStart });
		for (let at = text.indexOf('\n', i); at >= 0 && at < end; at = text.indexOf('\n', at + 1)) {
			line++;
			lineStart = at + 1;
		}
		i = end;
	};
	while (i < text.length) {
		const c = text[i];
		const code = text.charCodeAt(i);
		if (c === '\n') {
			i++;
			line++;
			lineStart = i;
		} else if (code <= 32) {
			i++;
		} else if (python ? c === '#' : c === '/' && text[i + 1] === '/') {
			const end = text.indexOf('\n', i);
			i = end < 0 ? text.length : end;
		} else if (!python && c === '/' && text[i + 1] === '*') {
			const end = blockComment(text, i, nests);
			push('', PUNCT, end);
			tokens.pop();
		} else if (triple && (text.startsWith('"""', i) || (python && text.startsWith("'''", i)))) {
			const end = closing(text, i + 3, text.slice(i, i + 3), true);
			const stop = end < 0 ? text.length : end;
			push(text.slice(i, stop), STRING, stop);
		} else if (c === '\'' && language === 'js' && /[A-Za-z]/.test(text[i - 1] ?? '') && !/(^|[^\w$])(return|typeof|case|from|in|of|import)$/.test(text.slice(Math.max(0, i - 8), i))) {
			// An apostrophe in JSX text.
			push(c, PUNCT, i + 1);
		} else if (c === '"' || c === '\'') {
			const lifetime = language === 'rust' && c === '\'' && /^'[A-Za-z_]\w*(?![\w'])/.exec(text.slice(i, i + 40));
			if (lifetime) {
				i += lifetime[0].length;
				continue;
			}
			const end = closing(text, i + 1, c, language === 'rust' && c === '"');
			if (end < 0) {
				push(c, PUNCT, i + 1);
			} else {
				push(text.slice(i, end), STRING, end);
			}
		} else if (c === '`' && (language === 'js' || language === 'go')) {
			const end = language === 'js' ? template(text, i) : closing(text, i + 1, '`', true, false);
			const stop = end < 0 ? text.length : end;
			push(text.slice(i, stop), STRING, stop);
		} else if (language === 'rust' && c === 'r' && (text[i + 1] === '"' || text[i + 1] === '#') && /^r#{0,8}"/.test(text.slice(i, i + 10))) {
			const hashes = text.indexOf('"', i) - i - 1;
			const end = closing(text, i + 2 + hashes, '"' + '#'.repeat(hashes), true, false);
			const stop = end < 0 ? text.length : end;
			push(text.slice(i, stop), STRING, stop);
		} else if (code >= 48 && code <= 57) {
			NUMERIC.lastIndex = i;
			const v = NUMERIC.exec(text)[0];
			push(v, NUMBER, i + v.length);
		} else {
			IDENTIFIER.lastIndex = i;
			const word = IDENTIFIER.exec(text);
			if (word) {
				push(word[0], keywords.has(word[0]) ? KEYWORD : ID, i + word[0].length);
				continue;
			}
			if (c === '/' && language === 'js' && (!tokens.length || BEFORE_REGEX.has(tokens[tokens.length - 1].v))) {
				const end = regexEnd(text, i);
				if (end > 0) {
					push(text.slice(i, end), STRING, end);
					continue;
				}
			}
			const operator = OPERATORS.find(op => op[0] === c && text.startsWith(op, i)) ?? c;
			push(operator, PUNCT, i + operator.length);
		}
	}
	return tokens;
}

module.exports = { lex, LANGUAGES, ID, KEYWORD, NUMBER, STRING, PUNCT };
