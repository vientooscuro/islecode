'use strict';
// Changes that need no reading: layout only, import order only, whole declarations moved, generated files.
const { layoutTokens } = require('./code');
const { extension, family, indentSensitive, isGeneratedPath, stopsRunning } = require('./paths');

const oldSide = hunk => hunk.lines.filter(line => line[0] !== '+').map(line => line.slice(1));
const newSide = hunk => hunk.lines.filter(line => line[0] !== '-').map(line => line.slice(1));
const same = (a, b) => a.length === b.length && a.every((value, i) => value === b[i]);

/** Where spacing is layout. Markup in code (JSX) and style sheets give it meaning. */
function lexerOf(path, file) {
	const ext = extension(path);
	const familyName = family(path);
	if (familyName === 'sql') {
		return 'sql';
	}
	if (familyName !== 'c' || /^(jsx|tsx|vue|svelte|css|scss|less)$/.test(ext)) {
		return undefined;
	}
	if (/^([mc]?[jt]s)$/.test(ext) && file.hunks.some(hunk => hunk.lines.some(line => /<\/[A-Za-z]*>|<>|<[A-Za-z][^>]*\/>/.test(line)))) {
		return undefined;
	}
	return /^(c|h|cc|cpp|cxx|hpp|m|mm|cs|swift)$/.test(ext) ? 'directives' : 'c';
}

function formattingOnly(path, file) {
	if (!file.hunks.length || file.truncated) {
		return false;
	}
	const lexer = lexerOf(path, file);
	// Elsewhere only trailing space is layout.
	if (!lexer) {
		const trim = lines => lines.map(line => line.trimEnd());
		return file.hunks.every(hunk => same(trim(oldSide(hunk)), trim(newSide(hunk))));
	}
	const braces = /^(kt|kts|swift)$/.test(extension(path));
	return file.hunks.every(hunk => {
		const before = layoutTokens(oldSide(hunk), lexer, braces);
		const after = layoutTokens(newSide(hunk), lexer, braces);
		return before !== undefined && after !== undefined && same(before, after);
	});
}

// A whole line that is one static import and nothing else. An import for its side effects binds no name and is none.
const NAMES = String.raw`[\w$.]+(\s+as\s+[\w$]+)?(\s*,\s*[\w$.]+(\s+as\s+[\w$]+)?)*`;
const IMPORTS = [
	[/^[mc]?[jt]sx?$/, /^\s*(import\s+(type\s+)?([\w$]+\s*,\s*)?(\{[^{}()]*\}|\*\s+as\s+[\w$]+|[\w$]+)\s+from\s+(['"])[^'"]*\5\s*;?|(const|let|var)\s+(\{[^{}()=]*\}|[\w$]+)\s*=\s*require\(\s*(['"])[^'"]*\8\s*\)\s*;?)\s*$/],
	[/^pyi?$/, new RegExp(String.raw`^\s*(from\s+[\w.]+\s+import\s+(\*|\(\s*${NAMES}\s*,?\s*\)|${NAMES})|import\s+${NAMES})\s*$`)],
	[/^rs$/, /^\s*(pub(\([\w\s]+\))?\s+)?use\s+[\w:{}, *]+;\s*$/],
	[/^(java|kt|kts|swift|scala)$/, /^\s*import\s+(static\s+)?[\w.*]+(\s+as\s+\w+)?\s*;?\s*$/],
	[/^cs$/, /^\s*using\s+(static\s+)?[\w.]+\s*;\s*$/],
	[/^(c|h|cc|cpp|cxx|hpp|m|mm)$/, /^\s*#\s*(include|import)\s*(<[^<>]*>|"[^"]*")\s*$/],
	[/^go$/, /^\s*import\s+([\w.]+\s+)?"[^"]*"\s*$/],
];

const isImport = (path, line) => IMPORTS.find(([ext]) => ext.test(extension(path)))?.[1].test(line) ?? false;

/** An import with the names inside its braces sorted, so reordering them compares equal. Indentation stays. */
const canonicalImport = line => line.trimEnd().replace(/\{([^{}]*)\}/, (_, names) => `{${names.split(',').map(name => name.trim()).filter(Boolean).sort().join(',')}}`);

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

function importOrderOnly(path, file) {
	if (file.truncated) {
		return false;
	}
	const added = changedLines(file, '+');
	const removed = changedLines(file, '-');
	return added.length > 0 && removed.length > 0 && added.every(line => isImport(path, line)) && removed.every(line => isImport(path, line))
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
// Indentation is part of a line where it is syntax.
const comparable = (path, line) => (indentSensitive(path) ? line.trimEnd() : line.trim());
const key = (path, lines) => lines.map(line => comparable(path, line)).join('\n');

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
		run.trimmed = run.lines.map(line => comparable(run.path, line));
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
		const trimmed = run.lines.map(line => comparable(run.path, line));
		for (let i = 0; i + MIN_BLOCK <= trimmed.length; i++) {
			if (run.used.has(i)) {
				continue;
			}
			let best;
			for (const start of starts.get(trimmed[i]) ?? []) {
				// Tests that land where no runner looks did not merely move.
				if (stopsRunning(start.run.path, run.path)) {
					continue;
				}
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
				if (block[n - 1].trim() && wholeDeclarations(block) && key(run.path, block) === key(best.run.path, best.run.lines.slice(best.i, best.i + n))) {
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
function movedOnly(path, file, moved) {
	if (!moved?.size || file.truncated) {
		return false;
	}
	return file.hunks.every((hunk, h) => hunk.lines.every((line, i) => line[0] === ' ' || moved.has(`${h}:${i}`) || !line.slice(1).trim() || isImport(path, line.slice(1))));
}

/** A name or a header any author can write: said in the row, never a reason to skip the file. */
function markedGenerated(path, file) {
	if (isGeneratedPath(path)) {
		return true;
	}
	const marker = /@generated\b|\bcode generated\b.*\bdo not edit\b|\bauto-?generated\b.*\bdo not (edit|modify)\b/i;
	const hunk = file?.hunks[0];
	return Boolean(hunk) && hunk.newStart <= 1 && hunk.lines.slice(0, 8).some(line => line[0] !== '-' && marker.test(line));
}

module.exports = { formattingOnly, importOrderOnly, movedLines, movedOnly, markedGenerated, isImport, wholeDeclarations };
