'use strict';
// Names one edit away from a well-known package: the shape of a slopsquatted or typosquatted name.
const { TOP } = require('./top-names');
const { normalize } = require('./manifests');

/** One insertion, deletion, substitution or swap of neighbours. */
function oneEdit(a, b) {
	if (a === b || Math.abs(a.length - b.length) > 1) {
		return false;
	}
	let start = 0;
	while (start < a.length && a[start] === b[start]) {
		start++;
	}
	if (a.length === b.length) {
		const rest = start + 1;
		return a.slice(rest) === b.slice(rest) || (a[start] === b[rest] && a[rest] === b[start] && a.slice(rest + 1) === b.slice(rest + 1));
	}
	const [long, short] = a.length > b.length ? [a, b] : [b, a];
	return long.slice(start + 1) === short.slice(start);
}

const known = new Map();
function knownOf(ecosystem) {
	let set = known.get(ecosystem);
	if (!set) {
		known.set(ecosystem, (set = new Set([...(TOP[ecosystem] ?? [])].map(name => normalize(ecosystem, name)))));
	}
	return set;
}

/** The well-known name that `name` is one edit away from, unless it is well known itself. */
function typoOf(ecosystem, name) {
	const key = normalize(ecosystem, name);
	const set = knownOf(ecosystem);
	// Short names collide with each other by nature.
	if (set.has(key) || key.length < 4) {
		return undefined;
	}
	for (const other of set) {
		// `vue3` or `psycopg3` is a next generation, not a slip of the finger.
		if (other.length >= 4 && oneEdit(key, other) && key.replace(/\d+$/, '') !== other.replace(/\d+$/, '')) {
			return other;
		}
	}
	return undefined;
}

module.exports = { typoOf, oneEdit };
