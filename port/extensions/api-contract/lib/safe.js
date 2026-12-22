'use strict';
// Every value of a description goes through here before it is part of a sentence or of Markdown.

const UNSAFE = /[\x00-\x1f\x7f-\x9f\u2028\u2029\u200b-\u200f\u202a-\u202e\u2066-\u2069]+/g;

/** One line without control or direction characters, bounded. */
function flat(value, max = 80) {
	const line = String(value).replace(UNSAFE, ' ');
	return line.length > max ? `${line.slice(0, max)}...` : line;
}

/** A code span nothing inside can close. */
const code = (value, max) => `\`${flat(value, max).replace(/`/g, "'") || ' '}\``;

/** A plain word stays as it is in a sentence; anything else is a code span. */
const word = value => /^[A-Za-z0-9_-]{1,20}$/.test(value) ? String(value) : code(value);

module.exports = { flat, code, word };
