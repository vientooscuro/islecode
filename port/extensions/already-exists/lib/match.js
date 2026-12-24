'use strict';
// What a declaration is compared by, and how alike two of them are.
const { lex, ID, KEYWORD, NUMBER, STRING } = require('./lex');
const { blocks } = require('./blocks');
const { hook } = require('./rules');

const SHINGLE = 4;
const MAX_SHINGLES = 400;
const LIMITS = {
	// Tokens after the name: below these, two bodies being alike says nothing.
	same: 26,
	near: 50,
	nearSimilarity: 0.7,
	sharedCalls: 0.5,
	constantItems: 5,
	typeFields: 4,
	listSimilarity: 0.8,
};

/** A copy of a slice: the slice itself keeps the whole text it was cut from in memory. */
const own = slice => Buffer.from(slice).toString();

function fnv(text, seed = 0x811c9dc5) {
	let hash = seed;
	for (let i = 0; i < text.length; i++) {
		hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193);
	}
	return hash >>> 0;
}

/** Sorted and unique, the smallest first when there are too many, so two cut lists still compare. */
function sorted(values) {
	const all = Uint32Array.from(values).sort();
	let size = 0;
	for (let i = 0; i < all.length && size < MAX_SHINGLES; i++) {
		if (i === 0 || all[i] !== all[i - 1]) {
			all[size++] = all[i];
		}
	}
	return all.slice(0, size);
}

function jaccard(a, b) {
	if (!a.length || !b.length) {
		return 0;
	}
	let i = 0;
	let j = 0;
	let both = 0;
	while (i < a.length && j < b.length) {
		if (a[i] === b[j]) {
			both++;
			i++;
			j++;
		} else if (a[i] < b[j]) {
			i++;
		} else {
			j++;
		}
	}
	return both / (a.length + b.length - both);
}

const unquote = text => text.replace(/^[a-z]{0,2}#*(["'`])/i, '').replace(/(["'`])#*$/, '');

/** The entries of a constant: its literals and keys. */
function constantItems(tokens, block) {
	const items = [];
	let numbers = true;
	for (let i = block.from; i <= block.to; i++) {
		const { v, k } = tokens[i];
		if (k === STRING || k === NUMBER) {
			numbers &&= k === NUMBER;
			items.push(fnv(unquote(v)));
		} else if (k === ID && tokens[i + 1]?.v === ':') {
			numbers = false;
			items.push(fnv(v));
		}
	}
	return { items: sorted(items), numbers };
}

/** The field or case names of a type. */
function typeFields(tokens, block, language) {
	const items = [];
	let depth = 0;
	for (let i = block.from; i <= block.to; i++) {
		const { v, k, l } = tokens[i];
		if (v === '{') {
			depth++;
		} else if (v === '}') {
			depth--;
		} else if (k === ID && (depth === 1 || language === 'python' || (language === 'kotlin' && depth === 0))) {
			const after = tokens[i + 1]?.v;
			const goField = language === 'go' && tokens[i - 1]?.l < l;
			if (i !== block.nameAt && (goField || after === ':' || after === ';' || after === '?' || (depth === 1 && (after === ',' || after === '=')))) {
				items.push(fnv(v.replace(/_/g, '').toLowerCase()));
			}
		}
	}
	return sorted(items);
}

/** `formatPrice`, `price_format` and `PriceFormat` are all `format price`. */
function nameKey(name) {
	const words = name.split(/_+|(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])/).filter(Boolean).map(word => word.toLowerCase());
	return words.length < 2 ? '' : words.sort().join(' ');
}

// A name made only of these says what kind of thing is done, not what to.
const GENERIC = new Set('get set is has on to of for from the a an do handle make create new init load save read write update add remove delete find check parse build run process data value values item items list all id name type key info result by with into'.split(' '));
const distinctive = key => key !== '' && key.split(' ').filter(word => !GENERIC.has(word)).length >= 1;

function fingerprint(tokens, block, language) {
	const exact = [];
	const normal = [];
	const calls = [];
	const locals = new Map();
	// `function f(a)` and `const f = (a) =>` declare the same thing.
	let arrow = tokens[block.from]?.v === '=';
	for (let i = block.from + (arrow ? 1 : 0); i <= block.to; i++) {
		const { v, k } = tokens[i];
		if (arrow && v === '=>') {
			arrow = false;
		} else if (language === 'swift' && k === ID && tokens[i + 1]?.k === ID) {
			// An argument label.
			continue;
		} else if (k === ID) {
			const before = tokens[i - 1]?.v;
			// What is called or reached into is what the code does; every other name is the author's choice.
			if (v === block.name) {
				exact.push('@self');
				normal.push('@self');
			} else if (before === '.' || before === '?.' || before === '::' || tokens[i + 1]?.v === '(') {
				exact.push(v);
				normal.push(v);
				calls.push(fnv(v));
			} else {
				let number = locals.get(v);
				if (number === undefined) {
					locals.set(v, number = locals.size);
				}
				exact.push(`$${number}`);
				normal.push('I');
			}
		} else if (k === STRING || k === NUMBER) {
			exact.push(v);
			normal.push('L');
			if (k === STRING) {
				calls.push(fnv(unquote(v)));
			}
		} else if (k === KEYWORD || (v !== ';' && v !== ',')) {
			exact.push(v);
			normal.push(v);
		}
	}
	const shingles = [];
	for (let i = 0; i + SHINGLE <= normal.length; i++) {
		shingles.push(fnv(normal.slice(i, i + SHINGLE).join(' ')));
	}
	const joined = exact.join(' ');
	return { size: exact.length, exact: `${fnv(joined)}:${fnv(joined, 0x97)}`, shingles: sorted(shingles), calls: sorted(calls), language };
}

/** The declarations of a file that can be compared, without their tokens. */
function entries(text, file, language) {
	const tokens = lex(text, language);
	const found = [];
	for (const block of blocks(tokens, language)) {
		if (hook(block)) {
			continue;
		}
		const name = tokens[block.nameAt];
		const entry = {
			path: file, name: own(block.name), kind: block.kind, arity: block.arity, language,
			line: name.l, column: name.c, start: tokens[Math.min(block.nameAt, block.from)].l, end: tokens[block.to].l,
		};
		if (block.kind === 'function') {
			// A function with a static of its own (a counter, a cache) is meant to have its own.
			if (language === 'rust' && tokens.slice(block.from, block.to).some(t => t.v === 'static')) {
				continue;
			}
			Object.assign(entry, fingerprint(tokens, block, language), { nameKey: nameKey(block.name) });
			if (entry.size < LIMITS.same && !distinctive(entry.nameKey)) {
				continue;
			}
		} else {
			Object.assign(entry, block.kind === 'constant' ? constantItems(tokens, block) : { items: typeFields(tokens, block, language) });
			if (entry.items.length < (block.kind === 'constant' ? LIMITS.constantItems : LIMITS.typeFields)) {
				continue;
			}
		}
		found.push(entry);
	}
	return found;
}

/** `{ how, similarity }` when `b` already does what `a` does, else undefined. */
function compare(a, b) {
	if (a.kind !== b.kind || a.language !== b.language || (a.path === b.path && a.name === b.name)) {
		return undefined;
	}
	if (a.kind !== 'function') {
		const small = Math.min(a.items.length, b.items.length);
		if (small < a.items.length * LIMITS.listSimilarity) {
			return undefined;
		}
		const similarity = jaccard(a.items, b.items);
		// Bytes and tables of numbers that differ at all are different data.
		return similarity >= (a.numbers || b.numbers ? 1 : LIMITS.listSimilarity) ? { how: a.kind === 'constant' ? 'entries' : 'fields', similarity } : undefined;
	}
	if (Math.min(a.size, b.size) >= LIMITS.same) {
		if (a.exact === b.exact) {
			return { how: 'same', similarity: 1 };
		}
		if (Math.min(a.size, b.size) >= LIMITS.near && Math.min(a.size, b.size) >= Math.max(a.size, b.size) * LIMITS.nearSimilarity) {
			const similarity = jaccard(a.shingles, b.shingles);
			if (similarity >= LIMITS.nearSimilarity && (a.calls.length || b.calls.length) && jaccard(a.calls, b.calls) >= LIMITS.sharedCalls) {
				return { how: 'near', similarity };
			}
		}
	}
	// The same words in another order or style: a hint, the code was not found alike.
	if (a.arity > 0 && a.arity === b.arity && a.nameKey === b.nameKey && a.name !== b.name && distinctive(a.nameKey)) {
		return { how: 'name', similarity: 0 };
	}
	return undefined;
}

const RANK = { same: 3, entries: 2, fields: 2, near: 1, name: 0 };
const better = (a, b) => !b || RANK[a.how] > RANK[b.how] || (a.how === b.how && a.similarity > b.similarity);

module.exports = { entries, compare, better, nameKey, jaccard, LIMITS };
