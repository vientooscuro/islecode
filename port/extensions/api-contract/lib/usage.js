'use strict';
// Where the code spells a route. Parameters may be written any way: {id}, :id, ${id}, %s.

const isWord = c => c !== undefined && /[A-Za-z0-9_-]/.test(c);
const STOP = new Set(['/', '"', "'", '`', ' ', '\n', '?']);

/** The literal parts between the parameters of a route, or nothing when too little is literal to search. */
function literals(route) {
	const parts = route.replace(/\/+$/, '').split(/\{[^}/]*\}/);
	return parts.join('').replace(/\//g, '').length >= 3 ? parts : undefined;
}

/** The offset of the first use, or -1. */
function find(content, parts) {
	const [first, ...rest] = parts;
	for (let from = content.indexOf(first); from >= 0; from = content.indexOf(first, from + 1)) {
		let at = from + first.length;
		const matched = rest.every(part => {
			// The parameter: at least one character, to the next literal or the end of the segment.
			let end = at;
			while (end - at < 60 && end < content.length && !STOP.has(content[end]) && !(part && content.startsWith(part, end) && end > at)) {
				end++;
			}
			if (end === at || (part && !content.startsWith(part, end))) {
				return false;
			}
			at = end + part.length;
			return true;
		});
		if (matched && !isWord(content[at]) && !(content[at] === '/' && content[at + 1] !== '"' && content[at + 1] !== "'" && content[at + 1] !== '`')) {
			return from;
		}
	}
	return -1;
}

module.exports = { literals, find };
