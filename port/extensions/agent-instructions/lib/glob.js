'use strict';

// The subset of globs that rule frontmatter uses: **, *, ?, {a,b} and [ab].
function globToRegExp(glob) {
	let source = '';
	let group = 0;
	for (let i = 0; i < glob.length; i++) {
		const c = glob[i];
		if (c === '*') {
			if (glob[i + 1] === '*') {
				i++;
				if (glob[i + 1] === '/') {
					i++;
					source += '(?:.*/)?';
				} else {
					source += '.*';
				}
			} else {
				source += '[^/]*';
			}
		} else if (c === '?') {
			source += '[^/]';
		} else if (c === '{') {
			group++;
			source += '(?:';
		} else if (c === '}' && group) {
			group--;
			source += ')';
		} else if (c === ',' && group) {
			source += '|';
		} else if (c === '[' && glob.indexOf(']', i + 1) > i) {
			const end = glob.indexOf(']', i + 1);
			source += `[${glob.slice(i + 1, end).replace(/\\/g, '\\\\').replace(/^!/, '^')}]`;
			i = end;
		} else {
			source += c.replace(/[.+^$()|[\]\\{}]/g, '\\$&');
		}
	}
	try {
		return new RegExp(`^${source}$`, 'i');
	} catch {
		return /$^/;
	}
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
	return patterns.some(pattern => {
		if (pattern === '*' || pattern === '**' || pattern === '**/*') {
			return true;
		}
		if (!path) {
			return false;
		}
		const clean = pattern.replace(/^\.?\//, '');
		const prefix = !pattern.startsWith('/') && !clean.startsWith('**/') && anywhere(clean) ? '**/' : '';
		return globToRegExp(prefix + clean).test(path);
	});
}

module.exports = { globToRegExp, splitGlobs, matchesAny };
