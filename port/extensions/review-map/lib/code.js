'use strict';
// A small scanner that separates code from comments and string literals, so a word in prose raises no signal.

const RULES = {
	c: { line: ['//'], block: [['/*', '*/']], quotes: ['"', "'", '`'] },
	hash: { line: ['#'], block: [['"""', '"""'], ["'''", "'''"]], quotes: ['"', "'"] },
	sql: { line: ['--'], block: [['/*', '*/']], quotes: ["'", '"'] },
	lua: { line: ['--'], block: [['--[[', ']]']], quotes: ['"', "'"] },
	markup: { line: [], block: [['<!--', '-->']], quotes: ['"', "'"] },
	other: { line: [], block: [], quotes: ['"'] },
};

/**
 * Scans consecutive lines of one side of a hunk. `scan(line)` returns the code with every literal replaced by
 * `""`, and the literals' contents. An open block comment or template literal carries to the next line.
 */
function scanner(familyName) {
	const rules = RULES[familyName] ?? RULES.other;
	let open; // { end, string }
	return line => {
		let code = '';
		const strings = [];
		let i = 0;
		// A hunk can start inside a block comment: a leading asterisk is taken for its continuation.
		if (!open && familyName === 'c' && /^\s*\*(\s|\/|$)/.test(line)) {
			return { code: '', strings };
		}
		while (i < line.length) {
			if (open) {
				const end = line.indexOf(open.end, i);
				if (open.string) {
					strings.push(line.slice(i, end < 0 ? line.length : end));
				}
				if (end < 0) {
					break;
				}
				i = end + open.end.length;
				open = undefined;
				continue;
			}
			const block = rules.block.find(([start]) => line.startsWith(start, i));
			if (block) {
				open = { end: block[1], string: block[0] === '"""' || block[0] === "'''" };
				// A Python docstring is prose, not a value.
				if (open.string && !code.trim()) {
					open.string = false;
				}
				code += open.string ? '""' : ' ';
				i += block[0].length;
				continue;
			}
			if (rules.line.some(start => line.startsWith(start, i)) && !(familyName === 'hash' && i > 0 && !/\s/.test(line[i - 1]))) {
				break;
			}
			const char = line[i];
			// A Rust lifetime ('a) is no character literal.
			if (rules.quotes.includes(char) && !(char === "'" && /^'[A-Za-z_]\w*(?!')\b/.test(line.slice(i)) && line.indexOf("'", i + 1) < 0)) {
				let j = i + 1;
				while (j < line.length && line[j] !== char) {
					j += line[j] === '\\' ? 2 : 1;
				}
				strings.push(line.slice(i + 1, j));
				code += '""';
				if (j >= line.length) {
					if (char === '`') {
						open = { end: '`', string: true };
					}
					break;
				}
				i = j + 1;
				continue;
			}
			code += char;
			i++;
		}
		return { code, strings };
	};
}

/** Identifiers of a piece of code split into lower-case words: `isAdminUser` gives is, admin, user. */
function words(code) {
	return code.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2').split(/[^A-Za-z0-9]+/).filter(Boolean).map(word => word.toLowerCase());
}

const TOKEN = /"(?:\\.|[^"\\])*"?|'(?:\\.|[^'\\])*'?|`(?:\\.|[^`\\])*`?|[A-Za-z0-9_$\u0080-\uffff]+|[^\s]/g;

/** Tokens of some lines: equal token lists differ in layout only. A line break after `return` stays, as it matters. */
function tokens(lines) {
	const out = [];
	for (const line of lines) {
		const found = line.match(TOKEN);
		if (!found) {
			continue;
		}
		// A comma a formatter leaves before a closing bracket on the next line is layout.
		if (/^[\]})]$/.test(found[0]) && out[out.length - 1] === ',') {
			out.pop();
		}
		for (const token of found) {
			out.push(token);
		}
		if (/^(return|break|continue|throw|yield)$/.test(found[found.length - 1])) {
			out.push('\n');
		}
	}
	return out;
}

const BLOCK = String.raw`\/\*[\s\S]*?(?:\*\/|$)`;
const LITERALS = String.raw`"""[\s\S]*?(?:"""|$)|"(?:\\.|[^"\\\n])*"?|'(?:\\.|[^'\\\n])*'?|\`(?:\\[\s\S]|[^\`\\])*\`?|\+\+|--|[A-Za-z0-9_$\u0080-\uffff]+|\n|[^\s]`;
const DIRECTIVE = String.raw`(?<=(?:^|\n)[ \t]*)#(?:[^\n]*\\\n)*[^\n]*`;
const LEXERS = {
	c: new RegExp(String.raw`\/\/[^\n]*|${BLOCK}|${LITERALS}`, 'g'),
	directives: new RegExp(String.raw`${DIRECTIVE}|\/\/[^\n]*|${BLOCK}|${LITERALS}`, 'g'),
	sql: new RegExp(String.raw`--[^\n]*|${BLOCK}|'(?:''|[^'])*'?|${LITERALS}`, 'g'),
};
const open = token => (token.startsWith('/*') && !(token.length > 3 && token.endsWith('*/')))
	|| (token.startsWith('"""') && !(token.length > 5 && token.endsWith('"""')))
	|| (/^["'`]/.test(token) && (token.length < 2 || !token.endsWith(token[0])));

/**
 * Tokens of one side of a hunk in a language where spacing is layout: comments and literals are whole, and a line
 * break stays where it can end a statement. `undefined` when a literal or comment is cut by the hunk's edge, as its
 * spacing cannot be judged. `lexer` is `c`, `directives` (C with a preprocessor) or `sql`; `braces` for languages
 * where a `{` on its own line means something else.
 */
function layoutTokens(lines, lexer, braces) {
	const out = [];
	let previous = '';
	let broken = false;
	for (const [token] of lines.join('\n').matchAll(LEXERS[lexer])) {
		if (token === '\n') {
			broken = true;
			continue;
		}
		const comment = /^(\/\/|\/\*)/.test(token) || (lexer === 'sql' && token.startsWith('--'));
		// Rust lifetimes read as an unclosed quote and stand as they are.
		if (open(token) && !/^'[A-Za-z_]/.test(token)) {
			return undefined;
		}
		if (comment) {
			out.push(token.split('\n').map(line => line.trim()).join('\n'));
		} else {
			if (broken) {
				// A formatter's trailing comma.
				if (/^[\])}]$/.test(token) && previous === ',') {
					out.pop();
				}
				const ends = /[\w$\u0080-\uffff"'`)\]}]$/.test(previous);
				if (/^(return|break|continue|throw|yield|\+\+|--)$/.test(previous) || (ends && (/^([([`+\-*/]|\+\+|--)/.test(token) || (braces && token === '{')))) {
					out.push('\n');
				}
			}
			out.push(token.startsWith('#') ? token.replace(/\s+/g, ' ').trimEnd() : token);
			previous = token;
		}
		broken = false;
	}
	return out;
}

module.exports = { scanner, words, tokens, layoutTokens };
