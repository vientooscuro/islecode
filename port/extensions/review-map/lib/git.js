'use strict';
// git as lines, cut off at a byte limit.
const { git, pipe } = require('../../agent-workspace/lib/git');
const { lineSplitter } = require('./patch');

/** Feeds the output to `onLine`. Resolves `{ cut: true }` when `maxBytes` stopped it. */
async function gitLines(cwd, args, onLine, options) {
	const lines = lineSplitter(onLine);
	const result = await pipe(cwd, args, lines.write, options);
	lines.end();
	return result;
}

module.exports = { git, gitLines };
