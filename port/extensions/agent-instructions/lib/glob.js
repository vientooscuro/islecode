'use strict';

// The subset of globs that rule frontmatter uses: **, *, ?, {a,b} and [ab]. Globs come from the repository, so no
// regular expression is built from them: matching is linear in pattern times path, within the limits below.
const MAX_GLOB = 256;
const MAX_WILDCARDS = 32;
const MAX_ALTERNATIVES = 64;
const MAX_PATH = 4096;

// {a,b} written out, or nothing when there would be too many.
function expandBraces(glob) {
	const found = [];
	const queue = [glob];
	while (queue.length) {
		const item = queue.pop();
		const match = /\{([^{}]*)\}/.exec(item);
		if (!match) {
			found.push(item);
		} else {
			for (const choice of match[1].split(',')) {
				queue.push(item.slice(0, match.index) + choice + item.slice(match.index + match[0].length));
			}
		}
		if (found.length + queue.length > MAX_ALTERNATIVES) {
			return [];
		}
	}
	return found;
}

function tokens(segment) {
	const found = [];
	for (let i = 0; i < segment.length; i++) {
		const c = segment[i];
		const end = c === '[' ? segment.indexOf(']', i + 2) : -1;
		if (c === '*' || c === '?') {
			found.push({ kind: c });
		} else if (end > 0) {
			const negated = segment[i + 1] === '!' || segment[i + 1] === '^';
			found.push({ kind: '[', negated, set: segment.slice(i + (negated ? 2 : 1), end) });
			i = end;
		} else {
			found.push({ kind: 'c', c });
		}
	}
	return found;
}

function inSet(set, c) {
	for (let i = 0; i < set.length; i++) {
		if (set[i + 1] === '-' && i + 2 < set.length) {
			if (c >= set[i] && c <= set[i + 2]) {
				return true;
			}
			i += 2;
		} else if (set[i] === c) {
			return true;
		}
	}
	return false;
}

const one = (token, c) => token.kind === '?' || (token.kind === 'c' ? token.c === c : inSet(token.set, c) !== token.negated);

// Only the last * is ever retried, which is enough within one segment.
function matchSegment(pattern, text) {
	let p = 0;
	let t = 0;
	let star = -1;
	let resume = 0;
	while (t < text.length) {
		if (pattern[p]?.kind === '*') {
			star = p++;
			resume = t;
		} else if (p < pattern.length && one(pattern[p], text[t])) {
			p++;
			t++;
		} else if (star >= 0) {
			p = star + 1;
			t = ++resume;
		} else {
			return false;
		}
	}
	while (pattern[p]?.kind === '*') {
		p++;
	}
	return p === pattern.length;
}

function matchSegments(pattern, path) {
	const known = new Map();
	const at = (p, s) => {
		if (p === pattern.length) {
			return s === path.length;
		}
		const key = p * (path.length + 1) + s;
		let result = known.get(key);
		if (result === undefined) {
			if (pattern[p] === null) {
				// A trailing ** stands for at least one segment.
				result = p === pattern.length - 1 ? s < path.length : at(p + 1, s) || (s < path.length && at(p, s + 1));
			} else {
				result = s < path.length && matchSegment(pattern[p], path[s]) && at(p + 1, s + 1);
			}
			known.set(key, result);
		}
		return result;
	};
	return at(0, 0);
}

// `**` is null; glued to other characters it also crosses folders, as in `**.ts`.
function segments(glob) {
	const found = [];
	for (const part of glob.split('/')) {
		const at = part.indexOf('**');
		if (at < 0) {
			found.push(tokens(part));
			continue;
		}
		const before = part.slice(0, at);
		const after = part.slice(at).replace(/^\*+/, '');
		if (before) {
			found.push(tokens(`${before}*`));
		}
		if (found.at(-1) !== null || !found.length) {
			found.push(null);
		}
		if (after) {
			found.push(tokens(`*${after}`));
		}
	}
	return found;
}

function globMatch(glob, path) {
	if (glob.length > MAX_GLOB || path.length > MAX_PATH || (glob.match(/[*?[]/g)?.length ?? 0) > MAX_WILDCARDS) {
		return false;
	}
	const parts = path.toLowerCase().split('/');
	return expandBraces(glob.toLowerCase()).some(alternative => matchSegments(segments(alternative), parts));
}

// Splits a comma list without cutting inside {a,b}.
function splitGlobs(value) {
	const parts = [];
	let depth = 0;
	let part = '';
	for (const c of value) {
		depth += c === '{' ? 1 : c === '}' ? -1 : 0;
		if (c === ',' && depth <= 0) {
			parts.push(part);
			part = '';
		} else {
			part += c;
		}
	}
	parts.push(part);
	return parts.map(item => item.trim().replace(/^["']|["']$/g, '')).filter(Boolean);
}

// `anywhere` says when a relative pattern may start at any depth.
function matchesAny(patterns, path, anywhere) {
	return patterns.slice(0, 100).some(pattern => {
		if (pattern === '*' || pattern === '**' || pattern === '**/*') {
			return true;
		}
		if (!path) {
			return false;
		}
		const clean = pattern.replace(/^\.?\//, '');
		const prefix = !pattern.startsWith('/') && !clean.startsWith('**/') && anywhere(clean) ? '**/' : '';
		return globMatch(prefix + clean, path);
	});
}

module.exports = { globMatch, splitGlobs, matchesAny };
