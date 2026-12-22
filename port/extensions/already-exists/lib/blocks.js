'use strict';
// Declarations of a file: functions and methods, constant maps and lists, types. Nested ones stay part of their parent.
const { ID, KEYWORD, PUNCT } = require('./lex');

const OPEN = { '(': ')', '[': ']', '{': '}' };

/** For every opening bracket the index of its closing one, -1 elsewhere. */
function pairs(tokens) {
	const match = new Int32Array(tokens.length).fill(-1);
	const stack = [];
	for (let i = 0; i < tokens.length; i++) {
		const { v, k } = tokens[i];
		if (k !== PUNCT) {
			continue;
		}
		if (OPEN[v]) {
			stack.push(i);
		} else if (v === ')' || v === ']' || v === '}') {
			// A stray bracket (JSX text, a macro) drops the openers it does not close.
			for (let at = stack.length - 1; at >= 0; at--) {
				if (OPEN[tokens[stack[at]].v] === v) {
					match[stack[at]] = i;
					stack.length = at;
					break;
				}
			}
		}
	}
	return match;
}

/** The parameters between `(` at `open` and its partner, the receiver not counted. */
function arity(tokens, open, close) {
	let count = 0;
	let depth = 0;
	let filled = false;
	let receiver = false;
	for (let i = open + 1; i < close; i++) {
		const v = tokens[i].v;
		if (v === '(' || v === '[' || v === '{' || v === '<') {
			depth++;
		} else if (v === ')' || v === ']' || v === '}' || v === '>') {
			depth = Math.max(0, depth - 1);
		}
		if (v === ',' && depth === 0) {
			count += filled && !receiver ? 1 : 0;
			filled = receiver = false;
		} else {
			filled = true;
			receiver ||= depth === 0 && count === 0 && (v === 'self' || v === 'cls');
		}
	}
	return count + (filled && !receiver ? 1 : 0);
}

/** The `{` that starts a body after a parameter list, past a return type. */
function body(tokens, match, from) {
	for (let i = from; i < tokens.length && i < from + 200; i++) {
		const v = tokens[i].v;
		if (v === '{') {
			const before = tokens[i - 1].v;
			if (before === ':' || before === '|' || before === '&' || before === '<' || before === 'interface' || before === 'struct') {
				if (match[i] < 0) {
					return -1;
				}
				i = match[i];
				continue;
			}
			return match[i] < 0 ? -1 : i;
		}
		if ((v === '(' || v === '[') && match[i] > 0) {
			i = match[i];
		} else if (v === ';' || v === '}' || v === ')' || v === '=') {
			return -1;
		}
	}
	return -1;
}

/** The end of an expression that is not in braces: a `;`, a closer, or a line that does not continue it. */
function expressionEnd(tokens, match, from) {
	let last = from;
	for (let i = from; i < tokens.length; i++) {
		const { v, l } = tokens[i];
		if (v === ';' || v === ',' || v === ')' || v === ']' || v === '}') {
			break;
		}
		if (i > from && l > tokens[last].l && !/^[.?:+\-*/|&=]/.test(v) && !/[.?:+\-*/|&=(]$/.test(tokens[last].v)) {
			break;
		}
		if (match[i] > 0) {
			i = match[i];
		}
		last = i;
	}
	return last;
}

/** Past `<...>` that starts at `i`. */
function generics(tokens, i) {
	if (tokens[i]?.v !== '<') {
		return i;
	}
	let depth = 0;
	for (; i < tokens.length; i++) {
		const v = tokens[i].v;
		if (v === '<') {
			depth++;
		} else if (v === '>' && --depth === 0) {
			return i + 1;
		} else if (v === '{' || v === ';') {
			break;
		}
	}
	return i;
}

/** The words before a declaration on its own statement: modifiers, annotations, attributes. */
function prefix(tokens, at) {
	const found = [];
	let line = tokens[at].l;
	for (let i = at - 1; i >= 0 && found.length < 40; i--) {
		const { v, l } = tokens[i];
		if (v === ';' || v === '{' || v === '}' || l < line - 1) {
			break;
		}
		line = l;
		found.push(v);
	}
	return found;
}

const CONTAINERS = {
	js: new Set(['class']),
	rust: new Set(['impl', 'trait', 'mod']),
	go: new Set(),
	swift: new Set(['class', 'struct', 'enum', 'extension', 'actor', 'protocol']),
	kotlin: new Set(['class', 'object', 'interface']),
	java: new Set(['class', 'interface', 'enum', 'record']),
};
const TYPES = {
	js: new Set(['class', 'interface', 'type', 'enum']),
	rust: new Set(['struct', 'enum', 'trait']),
	go: new Set(['type']),
	swift: new Set(['class', 'struct', 'enum', 'protocol', 'actor']),
	kotlin: new Set(['class', 'interface']),
	java: new Set(['class', 'interface', 'enum', 'record']),
};
const NOT_METHODS = new Set(['if', 'for', 'while', 'switch', 'catch', 'synchronized', 'return', 'new', 'function', 'constructor', 'super']);

function braceBlocks(tokens, match, language) {
	const found = [];
	const containers = [];
	let depth = 0;
	const add = (kind, nameAt, from, to, extra) => {
		found.push({ kind, name: tokens[nameAt].v, nameAt, from, to, arity: 0, method: containers.length > 0, ...extra });
	};
	for (let i = 0; i < tokens.length; i++) {
		const { v, k } = tokens[i];
		while (containers.length && i > containers[containers.length - 1].end) {
			containers.pop();
		}
		if (v === '{') {
			depth++;
			continue;
		}
		if (v === '}') {
			depth--;
			continue;
		}
		const inside = containers[containers.length - 1];
		const member = inside && depth === inside.depth;
		const next = tokens[i + 1];
		if (!next) {
			break;
		}

		if (language === 'rust' && v === 'macro_rules') {
			// What a macro expands to is not a declaration of its own.
			i = match[i + 3] > 0 ? match[i + 3] : i;
			continue;
		}
		if (language === 'rust' && v === '#' && next.v === '[' && match[i + 1] > 0) {
			const end = match[i + 1];
			if (tokens.slice(i + 2, end).some(t => t.v === 'test' || t.v === 'bench')) {
				// The whole item the attribute is on.
				let at = end + 1;
				while (at < tokens.length && tokens[at].v !== '{' && tokens[at].v !== ';') {
					at = match[at] > 0 ? match[at] + 1 : at + 1;
				}
				i = tokens[at]?.v === '{' && match[at] > 0 ? match[at] : at;
			} else {
				i = end;
			}
			continue;
		}

		// Types and containers.
		const typeWord = TYPES[language].has(v) && next.k === ID && tokens[i - 1]?.v !== '.';
		if (CONTAINERS[language].has(v) && tokens[i - 1]?.v !== '.' && tokens[i - 1]?.v !== '::') {
			let at = i + 1;
			let trait = false;
			let conforms = false;
			while (at < tokens.length && tokens[at].v !== '{' && tokens[at].v !== ';') {
				trait ||= tokens[at].v === 'for';
				conforms ||= tokens[at].v === ':' || tokens[at].v === 'implements' || tokens[at].v === 'extends';
				at = match[at] > 0 ? match[at] + 1 : at + 1;
			}
			const end = tokens[at]?.v === '{' ? match[at] : -1;
			if (typeWord) {
				const last = end > 0 ? end : language === 'kotlin' || language === 'rust' ? match[i + 2] : -1;
				if (last > 0) {
					add('type', i + 1, i, last, { conforms });
				}
			}
			if (end > 0) {
				// Methods of a trait impl or of a trait or protocol are there because the interface says so.
				if (v === 'trait' || v === 'protocol' || (v === 'impl' && trait)) {
					i = end;
				} else {
					containers.push({ end, depth: depth + 1, conforms });
					depth++;
					i = at;
				}
				continue;
			}
		}
		if (typeWord && (v === 'type' || v === 'struct' || v === 'interface' || v === 'enum')) {
			let at = i + 2;
			at = generics(tokens, at);
			while (at < i + 12 && tokens[at] && tokens[at].v !== '{' && tokens[at].v !== ';' && tokens[at].v !== '(') {
				at++;
			}
			if (tokens[at] && match[at] > 0) {
				add('type', i + 1, i, match[at]);
				i = match[at];
				continue;
			}
		}

		// Functions.
		if ((language === 'js' && v === 'function') || (language === 'rust' && v === 'fn') || (language === 'swift' && v === 'func') || (language === 'kotlin' && v === 'fun') || (language === 'go' && v === 'func')) {
			let at = i + 1;
			let method = containers.length > 0;
			if (tokens[at]?.v === '*') {
				at++;
			}
			if (language === 'go' && tokens[at]?.v === '(' && match[at] > 0) {
				at = match[at] + 1;
				method = true;
			}
			if (language === 'kotlin') {
				at = generics(tokens, at);
				while (tokens[at + 1]?.v === '.' || tokens[at + 1]?.v === '?.') {
					at += 2;
				}
			}
			if (tokens[at]?.k !== ID) {
				continue;
			}
			const open = generics(tokens, language === 'go' && tokens[at + 1]?.v === '[' && match[at + 1] > 0 ? match[at + 1] + 1 : at + 1);
			if (tokens[open]?.v !== '(' || match[open] < 0) {
				continue;
			}
			const close = match[open];
			let brace = body(tokens, match, close + 1);
			let end = brace < 0 ? -1 : match[brace];
			if (language === 'kotlin') {
				let equals = close + 1;
				while (equals < close + 12 && tokens[equals] && tokens[equals].v !== '=' && tokens[equals].v !== '{') {
					equals++;
				}
				if (tokens[equals]?.v === '=') {
					end = expressionEnd(tokens, match, equals + 1);
				}
			}
			if (end < 0) {
				continue;
			}
			const before = prefix(tokens, i);
			add('function', at, at + 1, end, { arity: arity(tokens, open, close), method, override: before.includes('override') || before.includes('IBAction') });
			i = end;
			continue;
		}

		if (language === 'java' && member && k === ID && next.v === '(' && !NOT_METHODS.has(v) && match[i + 1] > 0) {
			const before = tokens[i - 1];
			const brace = body(tokens, match, match[i + 1] + 1);
			if (brace > 0 && before && (before.k === ID || before.k === KEYWORD || before.v === '>' || before.v === ']') && before.v !== 'new') {
				add('function', i, i + 1, match[brace], { arity: arity(tokens, i + 1, match[i + 1]), override: prefix(tokens, i).includes('Override') });
				i = match[brace];
				continue;
			}
		}

		if (language === 'js' && member && k === ID && !NOT_METHODS.has(v) && tokens[i - 1]?.v !== '.') {
			const open = generics(tokens, i + 1);
			if (tokens[open]?.v === '(' && match[open] > 0) {
				const brace = body(tokens, match, match[open] + 1);
				if (brace > 0) {
					add('function', i, i + 1, match[brace], { arity: arity(tokens, open, match[open]), override: prefix(tokens, i).includes('override') });
					i = match[brace];
					continue;
				}
			}
		}

		// `name = value` declarations: arrow functions and constants.
		const declares = language === 'js' ? v === 'const' || v === 'let' || v === 'var'
			: language === 'rust' ? v === 'const' || v === 'static'
				: language === 'go' ? v === 'const' || v === 'var'
					: language === 'swift' ? v === 'let' : language === 'kotlin' ? v === 'val' : false;
		const field = (language === 'java' && member && next.v === '=') || (language === 'js' && member && next.v === '=');
		if ((declares && next.k === ID && (depth === 0 || member)) || (field && k === ID)) {
			const nameAt = field ? i : i + 1;
			let equals = nameAt + 1;
			while (equals < nameAt + 40 && tokens[equals] && tokens[equals].v !== '=' && tokens[equals].v !== ';') {
				equals = match[equals] > 0 ? match[equals] + 1 : equals + 1;
			}
			if (tokens[equals]?.v !== '=') {
				continue;
			}
			let at = equals + 1;
			if (language === 'js') {
				while (tokens[at]?.v === 'async') {
					at++;
				}
				let arrow = -1;
				let params = 1;
				if (tokens[at]?.v === 'function') {
					continue;
				}
				const open = generics(tokens, at);
				if (tokens[open]?.v === '(' && match[open] > 0) {
					for (let a = match[open] + 1; a < match[open] + 30 && tokens[a] && tokens[a].v !== ';'; a++) {
						if (tokens[a].v === '=>') {
							arrow = a;
							params = arity(tokens, open, match[open]);
							break;
						}
					}
				} else if (tokens[at + 1]?.v === '=>') {
					arrow = at + 1;
				}
				if (arrow > 0) {
					const end = tokens[arrow + 1]?.v === '{' ? match[arrow + 1] : expressionEnd(tokens, match, arrow + 1);
					if (end > 0) {
						add('function', nameAt, nameAt + 1, end, { arity: params });
						i = end;
					}
					continue;
				}
			}
			// The first bracket of the value: `{`, `[`, `mapOf(`, `&[`, `new Map(`, `Object.freeze({`.
			while (at < equals + 14 && tokens[at] && !OPEN[tokens[at].v] && tokens[at].v !== ';') {
				at++;
			}
			const end = tokens[at] ? match[at] : -1;
			const called = tokens[at]?.v === '(' && !/^(mapOf|listOf|setOf|of|Map|Set|freeze|ofEntries|entries)$/.test(tokens[at - 1].v);
			if (end > 0 && !called) {
				add('constant', nameAt, nameAt + 1, end);
				i = end;
			}
		}
	}
	return found;
}

function pythonBlocks(tokens, match) {
	const found = [];
	const classes = [];
	const first = i => i === 0 || tokens[i - 1].l < tokens[i].l;
	const blockEnd = (from, column) => {
		for (let i = from; i < tokens.length; i++) {
			if (first(i) && tokens[i].c <= column) {
				return i - 1;
			}
			if (match[i] > 0) {
				i = match[i];
			}
		}
		return tokens.length - 1;
	};
	let decorators = [];
	for (let i = 0; i < tokens.length; i++) {
		const { v, c, k } = tokens[i];
		if (!first(i)) {
			continue;
		}
		while (classes.length && c <= classes[classes.length - 1]) {
			classes.pop();
		}
		if (v === '@') {
			let at = i + 1;
			for (; at < tokens.length && tokens[at].l === tokens[i].l; at++) {
				decorators.push(tokens[at].v);
				if (match[at] > 0) {
					at = match[at];
				}
			}
			i = at - 1;
			continue;
		}
		const def = v === 'def' ? i : v === 'async' && tokens[i + 1]?.v === 'def' ? i + 1 : -1;
		if (def >= 0 && tokens[def + 1]?.k === ID && tokens[def + 2]?.v === '(' && match[def + 2] > 0) {
			const close = match[def + 2];
			const end = blockEnd(close + 1, c);
			const override = decorators.some(d => /^(override|property|setter|overload|abstractmethod|fixture)$/.test(d));
			found.push({ kind: 'function', name: tokens[def + 1].v, nameAt: def + 1, from: def + 2, to: end, arity: arity(tokens, def + 2, close), method: classes.length > 0, override });
			i = end;
		} else if (v === 'class' && tokens[i + 1]?.k === ID) {
			const end = blockEnd(i + 2, c);
			found.push({ kind: 'type', name: tokens[i + 1].v, nameAt: i + 1, from: i, to: end, arity: 0, method: false, conforms: tokens[i + 2]?.v === '(' });
			classes.push(c);
		} else if (c === 0 && k === ID) {
			let at = i + 1;
			while (tokens[at] && tokens[at].l === tokens[i].l && tokens[at].v !== '=') {
				at = match[at] > 0 ? match[at] + 1 : at + 1;
			}
			const open = at + 1;
			if (tokens[at]?.v === '=' && tokens[open] && match[open] > 0) {
				found.push({ kind: 'constant', name: v, nameAt: i, from: i + 1, to: match[open], arity: 0, method: false });
				i = match[open];
			}
		}
		decorators = [];
	}
	return found;
}

function blocks(tokens, language) {
	const match = pairs(tokens);
	return language === 'python' ? pythonBlocks(tokens, match) : braceBlocks(tokens, match, language);
}

module.exports = { blocks, arity };
