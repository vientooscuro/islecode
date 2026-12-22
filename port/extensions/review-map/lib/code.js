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

module.exports = { scanner, words, tokens };
