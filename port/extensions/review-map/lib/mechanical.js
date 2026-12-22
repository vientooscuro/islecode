'use strict';
// Changes that need no reading: layout only, import order only, whole declarations moved, generated files.
const { tokens } = require('./code');
const { family, indentSensitive, isGeneratedPath, isLockfile } = require('./paths');

const oldSide = hunk => hunk.lines.filter(line => line[0] !== '+').map(line => line.slice(1));
const newSide = hunk => hunk.lines.filter(line => line[0] !== '-').map(line => line.slice(1));
const same = (a, b) => a.length === b.length && a.every((value, i) => value === b[i]);

function formattingOnly(path, file) {
	if (!file.hunks.length || file.truncated) {
		return false;
	}
	// Without a known language, or where indentation is syntax, only trailing space and blank lines are layout.
	if (indentSensitive(path) || family(path) === 'other' || family(path) === 'markup') {
		const trim = lines => lines.map(line => line.trimEnd()).filter(Boolean);
		return file.hunks.every(hunk => same(trim(oldSide(hunk)), trim(newSide(hunk))));
	}
	return file.hunks.every(hunk => same(tokens(oldSide(hunk)), tokens(newSide(hunk))));
}

const IMPORT = /^\s*(import\b|from\s+\S+\s+import\b|use\s|pub\s+use\s|using\s|#include\b|#import\b|require(_relative)?\b|(const|let|var)\s+[\w{}\s,:]+=\s*require\()/;

const isImport = line => IMPORT.test(line);

/** An import with the names inside its braces sorted, so reordering them compares equal. */
const canonicalImport = line => line.trim().replace(/\{([^{}]*)\}/, (_, names) => `{${names.split(',').map(name => name.trim()).filter(Boolean).sort().join(',')}}`).replace(/\s+/g, ' ');

function changedLines(file, sign) {
	const out = [];
	for (const hunk of file.hunks) {
		for (const line of hunk.lines) {
			if (line[0] === sign && line.slice(1).trim()) {
				out.push(line.slice(1));
			}
		}
	}
	return out;
}

function importOrderOnly(file) {
	if (file.truncated) {
		return false;
	}
	const added = changedLines(file, '+');
	const removed = changedLines(file, '-');
	return added.length > 0 && removed.length > 0 && added.every(isImport) && removed.every(isImport)
		&& same(added.map(canonicalImport).sort(), removed.map(canonicalImport).sort());
}

const DECLARATION = /^\s*(@\w+|#\[|(export\s+)?(default\s+)?(pub(\([\w\s]+\))?\s+)?((public|private|protected|internal|static|final|override|abstract|async|unsafe|open)\s+)*(function|class|def|fn|func|const|let|var|type|interface|enum|struct|impl|trait|mod|module|extension|protocol|object)\b|((public|private|protected|static|async)\s+)+[\w<>\[\]]+\s*\(|(test|it|describe)\s*\()/;

/** A block that stands on its own: it starts with a declaration and every bracket it opens closes inside it. */
function wholeDeclarations(lines) {
	const first = lines.find(line => line.trim());
	if (!first || !DECLARATION.test(first)) {
		return false;
	}
	const indent = line => line.length - line.trimStart().length;
	if (lines.some(line => line.trim() && indent(line) < indent(first))) {
		return false;
	}
	let depth = 0;
	for (const line of lines) {
		for (const char of line.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\/\/.*$/g, '')) {
			depth += '([{'.includes(char) ? 1 : ')]}'.includes(char) ? -1 : 0;
			if (depth < 0) {
				return false;
			}
		}
	}
	return depth === 0;
}

/** Runs of consecutive changed lines of one sign, blank lines inside kept and at the ends dropped. */
function runs(file, path, sign) {
	const out = [];
	for (const hunk of file.hunks) {
		let run = [];
		let indexes = [];
		const flush = () => {
			while (run.length && !run[run.length - 1].trim()) {
				run.pop();
				indexes.pop();
			}
			while (run.length && !run[0].trim()) {
				run.shift();
				indexes.shift();
			}
			if (run.length) {
				out.push({ path, hunk, lines: run, indexes });
			}
			run = [];
			indexes = [];
		};
		hunk.lines.forEach((line, i) => {
			if (line[0] === sign) {
				run.push(line.slice(1));
				indexes.push(i);
			} else {
				flush();
			}
		});
		flush();
	}
	return out;
}

const MIN_BLOCK = 3;
const key = lines => lines.map(line => line.trim()).join('\n');

/**
 * Marks blocks removed in one place and added in another, across files. Returns, by path, the set of `hunk.lines`
 * entries that only moved (as `${hunkIndex}:${lineIndex}`). Git's diff may cut a block at a shared brace or blank
 * line, so a block is matched as a window inside the runs, not as a whole run.
 */
function movedLines(files) {
	const moved = new Map();
	const mark = (run, from, length) => {
		const set = moved.get(run.path) ?? new Set();
		moved.set(run.path, set);
		const hunkIndex = run.file.hunks.indexOf(run.hunk);
		for (let i = from; i < from + length; i++) {
			set.add(`${hunkIndex}:${run.indexes[i]}`);
			run.used.add(i);
		}
	};
	const collect = sign => [...files].flatMap(([path, file]) => runs(file, path, sign).map(run => Object.assign(run, { file, used: new Set() })));
	const removed = collect('-');
	const added = collect('+');
	// Where each trimmed line was removed, to try only windows that start alike.
	const starts = new Map();
	for (const run of removed) {
		run.trimmed = run.lines.map(line => line.trim());
		run.trimmed.forEach((line, i) => {
			if (line.length > 3) {
				const list = starts.get(line) ?? [];
				if (list.length < 20) {
					list.push({ run, i });
					starts.set(line, list);
				}
			}
		});
	}
	for (const run of added) {
		const trimmed = run.lines.map(line => line.trim());
		for (let i = 0; i + MIN_BLOCK <= trimmed.length; i++) {
			if (run.used.has(i)) {
				continue;
			}
			let best;
			for (const start of starts.get(trimmed[i]) ?? []) {
				let n = 0;
				while (i + n < trimmed.length && start.i + n < start.run.trimmed.length && !run.used.has(i + n) && !start.run.used.has(start.i + n) && trimmed[i + n] === start.run.trimmed[start.i + n]) {
					n++;
				}
				if (n >= MIN_BLOCK && n > (best?.n ?? 0)) {
					best = { ...start, n };
				}
			}
			// The longest prefix of the match that is a whole declaration.
			for (let n = best?.n ?? 0; n >= MIN_BLOCK; n--) {
				const block = run.lines.slice(i, i + n);
				if (block[n - 1].trim() && wholeDeclarations(block) && key(block) === key(best.run.lines.slice(best.i, best.i + n))) {
					mark(run, i, n);
					mark(best.run, best.i, n);
					i += n - 1;
					break;
				}
			}
		}
	}
	return moved;
}

/** True when every changed line of the file moved; blank lines and imports may come along. */
function movedOnly(file, moved) {
	if (!moved?.size || file.truncated) {
		return false;
	}
	return file.hunks.every((hunk, h) => hunk.lines.every((line, i) => line[0] === ' ' || moved.has(`${h}:${i}`) || !line.slice(1).trim() || isImport(line.slice(1))));
}

/** A marker only counts in the head of a new file or where it already was, so a change cannot hide itself by adding one. */
function generated(path, file, status) {
	if (isLockfile(path) || isGeneratedPath(path)) {
		return true;
	}
	const marker = /@generated\b|\bcode generated\b.*\bdo not edit\b|\bauto-?generated\b.*\bdo not (edit|modify)\b/i;
	const hunk = file?.hunks[0];
	return Boolean(hunk) && hunk.newStart <= 1 && hunk.lines.slice(0, 8).some(line => (line[0] === ' ' || (status === 'A' && line[0] === '+')) && marker.test(line));
}

module.exports = { formattingOnly, importOrderOnly, movedLines, movedOnly, generated, isImport, wholeDeclarations };
