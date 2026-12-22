'use strict';
const { PatchParser } = require('../lib/patch');
const { classify } = require('../lib/classify');

/** A patch of one hunk per array: lines start with +, - or a space. */
function patchOf(files) {
	const parser = new PatchParser();
	for (const [path, ...hunks] of files) {
		parser.push(`diff --git a/${path} b/${path}`);
		for (const lines of hunks) {
			const count = sign => lines.filter(line => line[0] !== sign).length;
			parser.push(`@@ -1,${count('+')} +1,${count('-')} @@`);
			lines.forEach(line => parser.push(line));
		}
	}
	return parser.files;
}

const run = (files, entries = {}) => {
	const list = files.map(([path]) => ({ path, status: 'M', ...entries[path] }));
	const patches = patchOf(files);
	// The file as it is now: a one-hunk patch starting at line 1 shows all of it.
	const contents = new Map([...patches].map(([path, file]) => [path, file.hunks.flatMap(hunk => hunk.lines.filter(line => line[0] !== '-').map(line => line.slice(1))).join('\n')]));
	return new Map(classify(list, patches, new Map(), { contents }).map(file => [file.path, file]));
};

const one = (path, lines, entry) => run([[path, lines]], { [path]: entry }).get(path);
const ids = file => file.signals.map(signal => signal.id);

module.exports = { patchOf, run, one, ids };
