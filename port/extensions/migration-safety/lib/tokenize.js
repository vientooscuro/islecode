'use strict';
// One pass over the text: every branch either advances past what it read or to the end, so the cost stays linear.

const WORD = /[A-Za-z_\u0080-\uffff][\w$\u0080-\uffff]*/y;
const NUMBER = /\d+(?:\.\d*)?(?:[eE][+-]?\d+)?|\.\d+/y;
const DOLLAR = /\$(?:[A-Za-z_\u0080-\uffff][\w\u0080-\uffff]*)?\$/y;
const PUNCT = ['::', '<=', '>=', '<>', '!=', ':=', '||'];
const DELIMITER = /delimiter[ \t]+(\S+)[^\n]*/iy;

function match(re, text, at) {
	re.lastIndex = at;
	return re.exec(text)?.[0];
}

/** The offset after the closing quote, or the end of the text. */
function quoted(text, at, close, backslash) {
	for (let i = at + 1; i < text.length; i++) {
		const c = text[i];
		if (backslash && c === '\\') i++;
		else if (c === close) {
			if (text[i + 1] === close) i++;
			else return i + 1;
		}
	}
	return text.length;
}

/**
 * Statements and comments of one SQL text. `dialect` is 'postgresql', 'mysql', 'mariadb', 'sqlite' or undefined.
 * A token is { t: 'word'|'ident'|'string'|'number'|'punct'|'body', v, u, start, end }.
 */
function scan(text, dialect, base = 0) {
	const mysql = dialect === 'mysql' || dialect === 'mariadb';
	const statements = [];
	const comments = [];
	let tokens = [];
	let delimiter = ';';
	// Trigger and BEGIN ATOMIC bodies hold semicolons of their own.
	let depth = 0;
	let compound = false;
	let lineStart = true;
	const flush = end => {
		if (tokens.length) statements.push({ tokens, start: tokens[0].start, end: tokens[tokens.length - 1].end, terminated: end !== undefined });
		tokens = [];
		depth = 0;
		compound = false;
	};
	const push = (t, start, end, v) => {
		tokens.push({ t, v, u: t === 'word' ? v.toUpperCase() : undefined, start: base + start, end: base + end });
	};
	const comment = (start, end, body) => comments.push({ start: base + start, end: base + end, text: body });
	let executable = 0;
	let i = 0;
	while (i < text.length) {
		const c = text[i];
		if (c === '\n') { lineStart = true; i++; continue; }
		if (c === ' ' || c === '\t' || c === '\r' || c === '\f' || c === '\ufeff') { i++; continue; }
		const atLineStart = lineStart;
		lineStart = false;
		if (atLineStart && !tokens.length && (c === 'd' || c === 'D')) {
			DELIMITER.lastIndex = i;
			const found = DELIMITER.exec(text);
			if (found) { delimiter = found[1]; i += found[0].length; continue; }
		}
		if (c === '\\' && atLineStart && !mysql) {
			const end = text.indexOf('\n', i);
			i = end < 0 ? text.length : end;
			continue;
		}
		if (delimiter !== ';' && text.startsWith(delimiter, i)) { flush(i); i += delimiter.length; continue; }
		if ((c === '-' && text[i + 1] === '-' && (!mysql || i + 2 >= text.length || /\s/.test(text[i + 2]))) || (c === '#' && mysql)) {
			let end = text.indexOf('\n', i);
			if (end < 0) end = text.length;
			comment(i, end, text.slice(i + (c === '#' ? 1 : 2), end).trim());
			i = end;
			continue;
		}
		if (c === '/' && text[i + 1] === '*') {
			// MySQL runs the text of /*! ... */, so it is code.
			const run = mysql && (text[i + 2] === '!' || (text[i + 2] === 'M' && text[i + 3] === '!'));
			if (run) {
				i += text[i + 2] === 'M' ? 4 : 3;
				while (i < text.length && text[i] >= '0' && text[i] <= '9') i++;
				executable++;
				continue;
			}
			let level = 1;
			let j = i + 2;
			for (; j < text.length && level; j++) {
				if (text[j] === '*' && text[j + 1] === '/') { level--; j++; }
				else if (dialect === 'postgresql' && text[j] === '/' && text[j + 1] === '*') { level++; j++; }
			}
			comment(i, j, text.slice(i + 2, j - 2).trim());
			i = j;
			continue;
		}
		if (executable && c === '*' && text[i + 1] === '/') { executable--; i += 2; continue; }
		if (c === '\'') {
			const escape = mysql || ((text[i - 1] === 'e' || text[i - 1] === 'E') && !/[\w$]/.test(text[i - 2] ?? ''));
			const end = quoted(text, i, '\'', escape);
			push('string', i, end, text.slice(i + 1, end - 1));
			i = end;
			continue;
		}
		if (c === '"' || c === '`' || (c === '[' && dialect === 'sqlite')) {
			const close = c === '[' ? ']' : c;
			const end = quoted(text, i, close, mysql && c === '"');
			push(mysql && c === '"' ? 'string' : 'ident', i, end, text.slice(i + 1, end - 1));
			i = end;
			continue;
		}
		if (c === '$' && !mysql) {
			const tag = match(DOLLAR, text, i);
			if (tag) {
				let close = text.indexOf(tag, i + tag.length);
				if (close < 0) close = text.length;
				const end = Math.min(close + tag.length, text.length);
				push('body', i, end, text.slice(i + tag.length, close));
				tokens[tokens.length - 1].inner = base + i + tag.length;
				i = end;
				continue;
			}
		}
		const word = match(WORD, text, i);
		if (word) {
			push('word', i, i + word.length, word);
			const u = word.toUpperCase();
			if (u === 'BEGIN' && tokens.length > 1 && tokens[0].u === 'CREATE') { compound = true; depth++; }
			else if (compound && u === 'CASE' && tokens[tokens.length - 2].u !== 'END') depth++;
			else if (compound && u === 'END' && !/^(?:IF|LOOP|WHILE|REPEAT)$/i.test(match(WORD, text, skipSpace(text, i + 3)) ?? '')) depth--;
			i += word.length;
			continue;
		}
		const number = match(NUMBER, text, i);
		if (number) { push('number', i, i + number.length, number); i += number.length; continue; }
		if (c === ';' && delimiter === ';' && depth <= 0) { flush(i); i++; continue; }
		const two = text.slice(i, i + 2);
		const punct = PUNCT.includes(two) ? two : c;
		push('punct', i, i + punct.length, punct);
		i += punct.length;
	}
	flush();
	return { statements, comments };
}

function skipSpace(text, at) {
	while (at < text.length && /\s/.test(text[at])) at++;
	return at;
}

/** Guesses the dialect from what only one of them writes; undefined when nothing or more than one does. */
function sniffDialect(text) {
	const { statements } = scan(text.length > 200000 ? text.slice(0, 200000) : text);
	const seen = new Set();
	for (const { tokens } of statements) {
		for (let i = 0; i < tokens.length; i++) {
			const { t, v, u } = tokens[i];
			if (t === 'body' || v === '::') seen.add('postgresql');
			else if (t === 'ident' && text[tokens[i].start] === '`') seen.add('mysql');
			else if (t !== 'word') continue;
			else if (/^(?:SERIAL|BIGSERIAL|JSONB|TIMESTAMPTZ|CONCURRENTLY|BYTEA|PLPGSQL)$/.test(u)) seen.add('postgresql');
			else if (u === 'AUTO_INCREMENT' || (u === 'ENGINE' && tokens[i + 1]?.v === '=')) seen.add('mysql');
			else if (u === 'AUTOINCREMENT' || u === 'PRAGMA' || (u === 'WITHOUT' && tokens[i + 1]?.u === 'ROWID')) seen.add('sqlite');
		}
	}
	// SQLite accepts backticks too.
	if (seen.has('sqlite')) seen.delete('mysql');
	return seen.size === 1 ? [...seen][0] : undefined;
}

module.exports = { scan, sniffDialect };
