'use strict';
// The part of TOML that Cargo, uv and Poetry files use. Dates and special floats stay strings.

const ESCAPES = { b: '\b', t: '\t', n: '\n', f: '\f', r: '\r', '"': '"', '\\': '\\' };

function parseToml(text) {
	let at = 0;
	const root = Object.create(null);
	let table = root;

	const fail = () => {
		throw new Error(`TOML: cannot read line ${text.slice(0, at).split('\n').length}`);
	};
	const skip = newlines => {
		for (;;) {
			const c = text[at];
			if (c === ' ' || c === '\t' || c === '\r' || (newlines && c === '\n')) {
				at++;
			} else if (c === '#') {
				while (at < text.length && text[at] !== '\n') {
					at++;
				}
			} else {
				return;
			}
		}
	};

	const string = () => {
		const quote = text[at];
		const triple = text.startsWith(quote.repeat(3), at);
		const close = triple ? quote.repeat(3) : quote;
		at += close.length;
		if (triple && text[at] === '\n') {
			at++;
		}
		let out = '';
		while (at < text.length) {
			if (text.startsWith(close, at)) {
				at += close.length;
				return out;
			}
			const c = text[at++];
			if (!triple && c === '\n') {
				fail();
			}
			if (c === '\\' && quote === '"') {
				const e = text[at++];
				if (e === 'u' || e === 'U') {
					const size = e === 'u' ? 4 : 8;
					out += String.fromCodePoint(Math.min(parseInt(text.slice(at, at + size), 16) || 0, 0x10ffff));
					at += size;
				} else if (e === '\n' || e === ' ' || e === '\r') {
					while (/\s/.test(text[at] ?? '')) {
						at++;
					}
				} else {
					out += ESCAPES[e] ?? e;
				}
			} else {
				out += c;
			}
		}
		return fail();
	};

	const key = () => {
		const parts = [];
		for (;;) {
			skip(false);
			if (text[at] === '"' || text[at] === "'") {
				parts.push(string());
			} else {
				const match = /[A-Za-z0-9_-]+/y;
				match.lastIndex = at;
				const found = match.exec(text) ?? fail();
				at += found[0].length;
				parts.push(found[0]);
			}
			skip(false);
			if (text[at] !== '.') {
				return parts;
			}
			at++;
		}
	};

	const descend = (from, parts) =>
		parts.reduce((node, part) => {
			const next = (node[part] ??= Object.create(null));
			return Array.isArray(next) ? next[next.length - 1] : next;
		}, from);

	const assign = (into, parts, value) => {
		descend(into, parts.slice(0, -1))[parts[parts.length - 1]] = value;
	};

	const value = depth => {
		if (depth > 32) {
			fail();
		}
		const c = text[at];
		if (c === '"' || c === "'") {
			return string();
		}
		if (c === '[' || c === '{') {
			const close = c === '[' ? ']' : '}';
			const out = c === '[' ? [] : Object.create(null);
			at++;
			for (;;) {
				skip(true);
				if (text[at] === close) {
					at++;
					return out;
				}
				if (c === '[') {
					out.push(value(depth + 1));
				} else {
					const parts = key();
					if (text[at++] !== '=') {
						fail();
					}
					skip(false);
					assign(out, parts, value(depth + 1));
				}
				skip(true);
				if (text[at] === ',') {
					at++;
				} else if (text[at] !== close) {
					fail();
				}
			}
		}
		const match = /[^,\]}\n#]+/y;
		match.lastIndex = at;
		const found = (match.exec(text) ?? fail())[0];
		at += found.length;
		const word = found.trim();
		if (word === 'true' || word === 'false') {
			return word === 'true';
		}
		const number = Number(word.replace(/_/g, ''));
		return word && !Number.isNaN(number) ? number : word;
	};

	for (;;) {
		skip(true);
		if (at >= text.length) {
			return root;
		}
		if (text[at] === '[') {
			const array = text[at + 1] === '[';
			at += array ? 2 : 1;
			const parts = key();
			if (!text.startsWith(array ? ']]' : ']', at)) {
				fail();
			}
			at += array ? 2 : 1;
			if (array) {
				const parent = descend(root, parts.slice(0, -1));
				const list = (parent[parts[parts.length - 1]] ??= []);
				table = Object.create(null);
				list.push(table);
			} else {
				table = descend(root, parts);
			}
		} else {
			const parts = key();
			if (text[at++] !== '=') {
				fail();
			}
			skip(false);
			assign(table, parts, value(0));
		}
	}
}

module.exports = { parseToml };
