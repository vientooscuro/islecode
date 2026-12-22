'use strict';
// `files.exclude` patterns matched without regular expressions, since the workspace writes them.

/** `*` and `?` against one path segment, linear in the pattern times the name. */
function segment(pattern, name) {
	let p = 0;
	let n = 0;
	let star = -1;
	let resume = 0;
	while (n < name.length) {
		if (pattern[p] === '?' || (pattern[p] !== '*' && pattern[p] === name[n])) {
			p++;
			n++;
		} else if (pattern[p] === '*') {
			star = p++;
			resume = n;
		} else if (star >= 0) {
			p = star + 1;
			n = ++resume;
		} else {
			return false;
		}
	}
	while (pattern[p] === '*') {
		p++;
	}
	return p === pattern.length;
}

function braces(pattern, out = []) {
	const open = pattern.indexOf('{');
	const close = open < 0 ? -1 : pattern.indexOf('}', open);
	if (close < 0) {
		out.push(pattern);
	} else {
		for (const choice of pattern.slice(open + 1, close).split(',')) {
			if (out.length < 32) {
				braces(pattern.slice(0, open) + choice + pattern.slice(close + 1), out);
			}
		}
	}
	return out;
}

/** Whether the pattern names the path or one of its folders. */
function covers(parts, names) {
	let reached = new Set([0]);
	for (const name of names) {
		const next = new Set();
		for (let at of reached) {
			while (parts[at] === '**') {
				next.add(at);
				at++;
			}
			if (at < parts.length && segment(parts[at], name)) {
				next.add(at + 1);
			}
		}
		if ([...next].some(at => parts.slice(at).every(part => part === '**'))) {
			return true;
		}
		reached = next;
	}
	return false;
}

/** A test of relative paths against the patterns set to true. */
function excluder(settings) {
	const patterns = Object.entries(settings ?? {})
		.filter(([pattern, on]) => on === true && pattern.length < 300)
		.slice(0, 100)
		.flatMap(([pattern]) => braces(pattern))
		.map(pattern => pattern.split('/').filter(Boolean));
	return file => {
		const names = file.split('/');
		return patterns.some(parts => covers(parts, names));
	};
}

module.exports = { excluder, segment };
