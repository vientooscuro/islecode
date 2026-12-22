'use strict';
// Version specifications of the ecosystems as unions of [low, high) intervals of [major, minor, patch]; high null is
// open. One form answers both "does this version satisfy it" and "do two files disagree".

function compare(a, b) {
	for (let i = 0; i < 3; i++) {
		if (a[i] !== b[i]) {
			return a[i] - b[i];
		}
	}
	return 0;
}

function parts(text) {
	const match = /^v?(\d{1,6})(?:\.(\d{1,6}|[x*]))?(?:\.(\d{1,6}|[x*]))?/.exec(text);
	if (!match) {
		return undefined;
	}
	const given = [];
	for (const part of match.slice(1)) {
		if (part === undefined || part === 'x' || part === '*') {
			break;
		}
		given.push(Number(part));
	}
	return given;
}

const pad = given => [given[0] ?? 0, given[1] ?? 0, given[2] ?? 0];
const bump = (given, index) => pad([...pad(given).slice(0, index), pad(given)[index] + 1]);
const prefix = given => [pad(given), bump(given, given.length - 1)];
const ZERO = [0, 0, 0];

function comparator(op, given) {
	const low = pad(given);
	switch (op) {
		case '>=': return [low, null];
		case '>': return [given.length < 3 ? prefix(given)[1] : bump(given, 2), null];
		case '<': return [ZERO, low];
		case '<=': return [ZERO, prefix(given)[1]];
		case '^': return [low, bump(given, low[0] ? 0 : low[1] || given.length < 3 ? Math.min(1, given.length - 1) : 2)];
		case '~': return [low, bump(given, given.length > 1 ? 1 : 0)];
		case '~>':
		case '~=': return [low, given.length > 1 ? bump(given, given.length - 2) : null];
		default: return prefix(given);
	}
}

function intersect(a, b) {
	const low = compare(a[0], b[0]) > 0 ? a[0] : b[0];
	const high = a[1] === null ? b[1] : b[1] === null || compare(a[1], b[1]) < 0 ? a[1] : b[1];
	return high === null || compare(low, high) < 0 ? [low, high] : undefined;
}

// npm, Python (`,` is and), RubyGems (`~>`) and bare pins. Undefined for what names no number (`lts/*`, `stable`).
function parseRange(spec) {
	if (typeof spec !== 'string' || spec.length > 200) {
		return undefined;
	}
	const union = [];
	for (const alternative of spec.split('||')) {
		const hyphen = /^\s*(v?[\d.x*]+)\s+-\s+(v?[\d.x*]+)\s*$/.exec(alternative);
		if (hyphen) {
			const [from, to] = [parts(hyphen[1]), parts(hyphen[2])];
			if (from?.length && to?.length) {
				union.push([pad(from), prefix(to)[1]]);
				continue;
			}
		}
		let interval = [ZERO, null];
		let any = false;
		for (const [, op = '', version] of alternative.matchAll(/(>=|<=|~>|~=|==|!=|>|<|=|\^|~)?\s*v?(\d[\w.*+-]*)/g)) {
			const given = parts(version);
			if (op === '!=' || !given?.length) {
				continue;
			}
			any = true;
			interval = interval && intersect(interval, comparator(op, given));
		}
		if (any && interval) {
			union.push(interval);
		} else if (/^\s*[*x]\s*$/.test(alternative)) {
			union.push([ZERO, null]);
		}
	}
	return union.length ? union : undefined;
}

const satisfies = (version, union) => union.some(([low, high]) => compare(version, low) >= 0 && (high === null || compare(version, high) < 0));
const overlaps = (a, b) => a.some(x => b.some(y => intersect(x, y)));

module.exports = { parts, pad, compare, parseRange, satisfies, overlaps };
