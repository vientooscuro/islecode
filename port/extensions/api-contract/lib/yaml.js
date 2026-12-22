'use strict';
// The YAML that API descriptions use, and JSON with it, keeping where every node was written.
// Anything outside the subset throws: a wrong tree would give wrong warnings.

const MAX_DEPTH = 200;

class YamlError extends Error {
	constructor(message, line, column) {
		super(message);
		Object.assign(this, { line, column });
	}
}

const isBlank = c => c === ' ' || c === '\t' || c === '\r' || c === '\n' || c === undefined;
const isFlow = c => c === ',' || c === '[' || c === ']' || c === '{' || c === '}';
const ESCAPES = { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', 0: '\0', '"': '"', '\\': '\\', '/': '/', ' ': ' ' };

function typed(text) {
	if (text === '' || text === '~' || text === 'null' || text === 'Null' || text === 'NULL') {
		return null;
	}
	if (text === 'true' || text === 'True' || text === 'TRUE') {
		return true;
	}
	if (text === 'false' || text === 'False' || text === 'FALSE') {
		return false;
	}
	if (/^[-+]?(\.\d+|\d+(\.\d*)?)([eE][-+]?\d+)?$/.test(text) || /^0x[0-9a-fA-F]+$/.test(text)) {
		return Number(text);
	}
	return text;
}

class Parser {
	constructor(text) {
		this.s = text;
		this.pos = 0;
		this.line = 0;
		this.start = 0;
		this.depth = 0;
		this.anchors = new Map();
	}

	get column() {
		return this.pos - this.start;
	}

	fail(message) {
		throw new YamlError(message, this.line, this.column);
	}

	/** Past spaces, comments and line ends. */
	skip() {
		for (;;) {
			const c = this.s[this.pos];
			if (c === ' ' || c === '\t' || c === '\r') {
				this.pos++;
			} else if (c === '\n') {
				this.pos++;
				this.line++;
				this.start = this.pos;
			} else if (c === '#' && (this.pos === this.start || isBlank(this.s[this.pos - 1]))) {
				this.toLineEnd();
			} else {
				return c !== undefined;
			}
		}
	}

	toLineEnd() {
		const end = this.s.indexOf('\n', this.pos);
		this.pos = end < 0 ? this.s.length : end;
	}

	/** Past spaces on this line; true when nothing but a comment is left of it. */
	inline() {
		while (this.s[this.pos] === ' ' || this.s[this.pos] === '\t' || this.s[this.pos] === '\r') {
			this.pos++;
		}
		const c = this.s[this.pos];
		return c === undefined || c === '\n' || c === '#';
	}

	atDash() {
		return this.s[this.pos] === '-' && isBlank(this.s[this.pos + 1]);
	}

	atMarker() {
		return this.column === 0 && (this.s.startsWith('---', this.pos) || this.s.startsWith('...', this.pos)) && isBlank(this.s[this.pos + 3]);
	}

	/** Whether a `key:` starts here. */
	atKey() {
		const s = this.s;
		let i = this.pos;
		const quote = s[i];
		if (quote === '"' || quote === "'") {
			for (i++; i < s.length && s[i] !== '\n'; i++) {
				if (quote === '"' && s[i] === '\\') {
					i++;
				} else if (s[i] === quote) {
					if (quote === "'" && s[i + 1] === "'") {
						i++;
						continue;
					}
					break;
				}
			}
			for (i++; s[i] === ' ' || s[i] === '\t'; i++) { }
			return s[i] === ':' && isBlank(s[i + 1]);
		}
		if (quote === '[' || quote === '{' || quote === '|' || quote === '>') {
			return false;
		}
		for (; i < s.length && s[i] !== '\n'; i++) {
			if (s[i] === ':' && isBlank(s[i + 1])) {
				return true;
			}
			if (s[i] === '#' && (s[i - 1] === ' ' || s[i - 1] === '\t')) {
				return false;
			}
		}
		return false;
	}

	node(type, line, column, extra) {
		return { type, line, column, endLine: this.line, endColumn: this.column, ...extra };
	}

	nothing() {
		return this.node('scalar', this.line, this.column, { value: null });
	}

	anchorName() {
		const from = ++this.pos;
		while (!isBlank(this.s[this.pos]) && !isFlow(this.s[this.pos])) {
			this.pos++;
		}
		return this.s.slice(from, this.pos);
	}

	alias() {
		const name = this.anchorName();
		const found = this.anchors.get(name);
		if (!found) {
			this.fail(`The alias *${name} has no anchor before it.`);
		}
		return found;
	}

	/** Anchors and tags before a value. */
	properties() {
		let anchor;
		while (this.s[this.pos] === '&' || this.s[this.pos] === '!') {
			if (this.s[this.pos] === '&') {
				anchor = this.anchorName();
			} else {
				this.anchorName();
			}
			this.inline();
		}
		return anchor;
	}

	keep(anchor, node) {
		if (anchor) {
			this.anchors.set(anchor, node);
		}
		return node;
	}

	enter() {
		if (++this.depth > MAX_DEPTH) {
			this.fail('The document is nested too deeply.');
		}
	}

	/** A node that starts on a new line or after `- `, under a parent at `indent`. */
	block(indent) {
		this.enter();
		let anchor;
		if (this.s[this.pos] === '&' || this.s[this.pos] === '!') {
			anchor = this.properties();
			if (this.inline()) {
				this.skip();
				if (this.column <= indent && !(this.atDash() && this.column === indent)) {
					this.depth--;
					return this.keep(anchor, this.nothing());
				}
			}
		}
		let node;
		if (this.atDash()) {
			node = this.sequence();
		} else if (this.s[this.pos] === '?' && isBlank(this.s[this.pos + 1])) {
			this.fail('Complex keys (?) are not supported.');
		} else if (this.atKey()) {
			node = this.mapping();
		} else {
			node = this.value(indent);
		}
		this.depth--;
		return this.keep(anchor, node);
	}

	mapping() {
		const column = this.column;
		const line = this.line;
		const pairs = new Map();
		const merged = [];
		let last;
		for (;;) {
			const keyLine = this.line;
			const keyColumn = this.column;
			const quote = this.s[this.pos];
			let name;
			if (quote === '"' || quote === "'") {
				name = this.quoted();
				this.inline();
			} else {
				const from = this.pos;
				while (!(this.s[this.pos] === ':' && isBlank(this.s[this.pos + 1]))) {
					this.pos++;
				}
				name = this.s.slice(from, this.pos).trimEnd();
			}
			const key = { line: keyLine, column: keyColumn, endColumn: keyColumn + (this.pos - this.start - keyColumn) };
			this.pos++;
			let value;
			if (this.inline()) {
				this.skip();
				if (this.pos < this.s.length && (this.column > column || (this.column === column && this.atDash()))) {
					value = this.block(column);
				} else {
					value = { type: 'scalar', line: keyLine, column: key.endColumn, endLine: keyLine, endColumn: key.endColumn, value: null };
				}
			} else {
				value = this.value(column);
			}
			if (name === '<<' && value.type !== 'scalar') {
				merged.push(...(value.type === 'seq' ? value.items : [value]));
			} else {
				if (pairs.has(name)) {
					throw new YamlError(`The key ${name} is written twice.`, keyLine, keyColumn);
				}
				pairs.set(name, { name, key, value });
			}
			last = value;
			if (!this.skip() || this.column < column || this.atMarker()) {
				break;
			}
			if (this.column > column || !this.atKey()) {
				this.fail('Expected a key at this indentation.');
			}
		}
		for (const source of merged) {
			for (const [name, pair] of source.pairs ?? []) {
				if (!pairs.has(name)) {
					pairs.set(name, pair);
				}
			}
		}
		return { type: 'map', line, column, endLine: last.endLine, endColumn: last.endColumn, pairs };
	}

	sequence() {
		const column = this.column;
		const line = this.line;
		const items = [];
		for (;;) {
			this.pos++;
			let item;
			if (this.inline()) {
				this.skip();
				item = this.pos < this.s.length && this.column > column ? this.block(column) : this.nothing();
			} else {
				item = this.block(column);
			}
			items.push(item);
			if (!this.skip() || this.column < column || this.atMarker()) {
				break;
			}
			if (this.column > column) {
				this.fail('Expected a list item at this indentation.');
			}
			if (!this.atDash()) {
				break;
			}
		}
		const last = items[items.length - 1];
		return { type: 'seq', line, column, endLine: last.endLine, endColumn: last.endColumn, items };
	}

	/** A value that is not a block collection. `indent` is the column a continuation line must pass. */
	value(indent) {
		const anchor = this.properties();
		if (this.inline()) {
			this.skip();
			return this.keep(anchor, this.column > indent ? this.block(indent) : this.nothing());
		}
		const c = this.s[this.pos];
		if (c === '*') {
			const found = this.alias();
			return this.keep(anchor, found);
		}
		const line = this.line;
		const column = this.column;
		if (c === '{' || c === '[') {
			return this.keep(anchor, this.flow());
		}
		if (c === '|' || c === '>') {
			return this.keep(anchor, this.literal(indent));
		}
		if (c === '"' || c === "'") {
			const value = this.quoted();
			return this.keep(anchor, this.node('scalar', line, column, { value }));
		}
		const parts = [];
		let endLine = line;
		let endColumn = column;
		for (;;) {
			const from = this.pos;
			this.toLineEnd();
			let text = this.s.slice(from, this.pos);
			const comment = text.search(/[ \t]#/);
			if (comment >= 0) {
				text = text.slice(0, comment);
			}
			text = text.trimEnd();
			parts.push(text);
			endLine = this.line;
			endColumn = from - this.start + text.length;
			const back = [this.pos, this.line, this.start];
			if (comment >= 0 || !this.skipBlankLines() || this.column <= indent) {
				[this.pos, this.line, this.start] = back;
				break;
			}
			if (this.atKey()) {
				this.fail('A key is indented under a value.');
			}
		}
		const text = parts.join(' ');
		return this.keep(anchor, { type: 'scalar', line, column, endLine, endColumn, value: parts.length > 1 ? text : typed(text), plain: true });
	}

	/** To the next line with content that is not a comment. */
	skipBlankLines() {
		while (this.s[this.pos] === ' ' || this.s[this.pos] === '\t' || this.s[this.pos] === '\r' || this.s[this.pos] === '\n') {
			if (this.s[this.pos++] === '\n') {
				this.line++;
				this.start = this.pos;
			}
		}
		return this.pos < this.s.length && this.s[this.pos] !== '#' && !this.atMarker();
	}

	literal(indent) {
		const line = this.line;
		const column = this.column;
		const folded = this.s[this.pos] === '>';
		this.toLineEnd();
		const lines = [];
		let inner;
		let endLine = line;
		let endColumn = column + 1;
		while (this.pos < this.s.length) {
			const next = this.pos + 1;
			let end = this.s.indexOf('\n', next);
			end = end < 0 ? this.s.length : end;
			let spaces = next;
			while (this.s[spaces] === ' ') {
				spaces++;
			}
			const blank = spaces >= end || this.s[spaces] === '\r';
			if (!blank && spaces - next <= indent) {
				break;
			}
			if (!blank) {
				inner ??= spaces - next;
			}
			this.line++;
			this.start = next;
			this.pos = end;
			lines.push(blank ? '' : this.s.slice(next + inner, end).replace(/\r$/, ''));
			if (!blank) {
				endLine = this.line;
				endColumn = end - next;
			}
		}
		return { type: 'scalar', line, column, endLine, endColumn, value: lines.join(folded ? ' ' : '\n').trimEnd() };
	}

	quoted() {
		const s = this.s;
		const quote = s[this.pos++];
		const out = [];
		let from = this.pos;
		for (;;) {
			const c = s[this.pos];
			if (c === undefined) {
				this.fail('A quoted value is not closed.');
			}
			if (c === quote) {
				if (quote === "'" && s[this.pos + 1] === "'") {
					out.push(s.slice(from, this.pos + 1));
					this.pos += 2;
					from = this.pos;
					continue;
				}
				out.push(s.slice(from, this.pos++));
				return out.join('');
			}
			if (c === '\\' && quote === '"') {
				out.push(s.slice(from, this.pos));
				const next = s[this.pos + 1];
				const digits = next === 'u' ? 4 : next === 'x' ? 2 : next === 'U' ? 8 : 0;
				if (digits) {
					const code = parseInt(s.slice(this.pos + 2, this.pos + 2 + digits), 16);
					out.push(code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '\ufffd');
					this.pos += 2 + digits;
				} else if (next === '\n' || next === '\r') {
					this.pos++;
				} else {
					out.push(ESCAPES[next] ?? next);
					this.pos += 2;
				}
				from = this.pos;
				continue;
			}
			if (c === '\n') {
				out.push(s.slice(from, this.pos).trimEnd(), ' ');
				this.pos++;
				this.line++;
				this.start = this.pos;
				while (s[this.pos] === ' ' || s[this.pos] === '\t') {
					this.pos++;
				}
				from = this.pos;
				continue;
			}
			this.pos++;
		}
	}

	flow() {
		this.enter();
		const line = this.line;
		const column = this.column;
		const map = this.s[this.pos++] === '{';
		const close = map ? '}' : ']';
		const pairs = new Map();
		const items = [];
		for (;;) {
			if (!this.skip()) {
				this.fail(`A ${map ? '{' : '['} is not closed.`);
			}
			if (this.s[this.pos] === close) {
				this.pos++;
				break;
			}
			if (map) {
				const keyLine = this.line;
				const keyColumn = this.column;
				const key = this.flowScalar();
				const name = key.quoted ? key.value : key.text;
				const at = { line: keyLine, column: keyColumn, endColumn: this.column };
				this.skip();
				let value = this.nothing();
				if (this.s[this.pos] === ':') {
					this.pos++;
					this.skip();
					value = this.flowValue();
				}
				pairs.set(name, { name, key: at, value });
			} else {
				items.push(this.flowValue());
			}
			this.skip();
			if (this.s[this.pos] === ',') {
				this.pos++;
			} else if (this.s[this.pos] !== close) {
				this.fail(`Expected , or ${close}.`);
			}
		}
		this.depth--;
		return this.node(map ? 'map' : 'seq', line, column, map ? { pairs } : { items });
	}

	flowValue() {
		const anchor = this.properties();
		this.skip();
		const c = this.s[this.pos];
		if (c === '*') {
			return this.alias();
		}
		if (c === '{' || c === '[') {
			return this.keep(anchor, this.flow());
		}
		if (c === ',' || c === '}' || c === ']') {
			return this.keep(anchor, this.nothing());
		}
		const line = this.line;
		const column = this.column;
		const scalar = this.flowScalar();
		return this.keep(anchor, this.node('scalar', line, column, { value: scalar.quoted ? scalar.value : typed(scalar.text) }));
	}

	flowScalar() {
		if (this.s[this.pos] === '"' || this.s[this.pos] === "'") {
			return { quoted: true, value: this.quoted() };
		}
		const s = this.s;
		const from = this.pos;
		while (this.pos < s.length) {
			const c = s[this.pos];
			if (c === '\n' || isFlow(c) || (c === ':' && (isBlank(s[this.pos + 1]) || isFlow(s[this.pos + 1]))) || (c === '#' && isBlank(s[this.pos - 1]))) {
				break;
			}
			this.pos++;
		}
		if (this.pos === from) {
			this.fail('Expected a value.');
		}
		const text = s.slice(from, this.pos).trimEnd();
		this.pos = from + text.length;
		return { text };
	}

	document() {
		if (this.s.charCodeAt(0) === 0xfeff) {
			this.pos = this.start = 1;
		}
		while (this.skip() && this.s[this.pos] === '%') {
			this.toLineEnd();
		}
		if (this.atMarker()) {
			this.pos += 3;
		}
		if (!this.skip()) {
			return this.nothing();
		}
		const root = this.block(-1);
		if (this.skip()) {
			if (!this.atMarker()) {
				this.fail('Unexpected content after the document.');
			}
			this.pos += 3;
			if (this.skip()) {
				this.fail('Only one YAML document per file is supported.');
			}
		}
		return root;
	}
}

const parse = text => new Parser(text).document();

/** The value of a key of a mapping, or nothing. */
const get = (node, name) => node?.pairs?.get(name)?.value;
const text = (node, name) => {
	const value = get(node, name)?.value;
	return typeof value === 'string' ? value : undefined;
};

/** The plain value of a node; `budget` stops an alias bomb. */
function toValue(node, budget = { left: 20_000 }) {
	if (!node || --budget.left < 0) {
		return undefined;
	}
	if (node.type === 'scalar') {
		return node.value;
	}
	if (node.type === 'seq') {
		return node.items.map(item => toValue(item, budget));
	}
	return Object.fromEntries([...node.pairs].map(([name, pair]) => [name, toValue(pair.value, budget)]));
}

module.exports = { parse, get, text, toValue, YamlError };
