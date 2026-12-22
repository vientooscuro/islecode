'use strict';
// Parses `git diff` output line by line into files and hunks, keeping a bounded number of lines per file.

const LIMITS = { fileLines: 3000, totalLines: 80_000, lineLength: 2000 };

/** git quotes a path holding a quote, a backslash or a control character, C style. */
function unquote(text) {
	if (!text.startsWith('"')) {
		return text;
	}
	const bytes = [];
	const escapes = { n: 10, t: 9, r: 13, '"': 34, '\\': 92, a: 7, b: 8, f: 12, v: 11 };
	for (let i = 1; i < text.length - 1; i++) {
		if (text[i] !== '\\') {
			const point = String.fromCodePoint(text.codePointAt(i));
			bytes.push(...Buffer.from(point));
			i += point.length - 1;
			continue;
		}
		const next = text[++i];
		if (next >= '0' && next <= '7') {
			bytes.push(parseInt(text.slice(i, i + 3), 8));
			i += 2;
		} else {
			bytes.push(escapes[next] ?? next.charCodeAt(0));
		}
	}
	return Buffer.from(bytes).toString();
}

const side = text => unquote(text.replace(/\t$/, '')).replace(/^[ab]\//, '');

/** The new path of a `diff --git` line. Without ---/+++ and rename lines both sides name the same file. */
function headerPath(rest) {
	if (rest.endsWith('"')) {
		return side(rest.slice(rest.lastIndexOf(' "') + 1));
	}
	return rest.slice((rest.length - 1) / 2 + 1).replace(/^b\//, '');
}

class PatchParser {
	constructor(limits = LIMITS) {
		this.limits = limits;
		this.files = new Map();
		this.total = 0;
		this.file = undefined;
		this.hunk = undefined;
	}

	/** Starts a file by its name as it is, for one git prints no header for. */
	begin(path) {
		// A type change prints two sections of one path.
		this.file = this.files.get(path) ?? { path, hunks: [], added: 0, removed: 0, kept: 0, truncated: false, binary: false };
		this.files.set(path, this.file);
		this.hunk = undefined;
	}

	push(line) {
		if (line.startsWith('diff --git ')) {
			this.begin(headerPath(line.slice(11)));
			return;
		}
		const { file } = this;
		if (!file) {
			return;
		}
		if (line.startsWith('@@ ')) {
			const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@ ?(.*)$/.exec(line);
			if (match) {
				this.hunk = { oldStart: Number(match[1]), oldCount: Number(match[2] ?? 1), newStart: Number(match[3]), newCount: Number(match[4] ?? 1), heading: match[5].slice(0, 200), lines: [], added: 0, removed: 0 };
				file.hunks.push(this.hunk);
			}
			return;
		}
		const { hunk } = this;
		if (!hunk) {
			if (line.startsWith('Binary files ') || line === 'GIT binary patch') {
				file.binary = true;
			} else if (line.startsWith('rename to ')) {
				this.rename(unquote(line.slice(10)));
			} else if (line.startsWith('+++ ') && line !== '+++ /dev/null') {
				this.rename(side(line.slice(4)));
			}
			return;
		}
		const sign = line[0];
		if (sign !== '+' && sign !== '-' && sign !== ' ') {
			return;
		}
		if (sign === '+') {
			hunk.added++;
			file.added++;
		} else if (sign === '-') {
			hunk.removed++;
			file.removed++;
		}
		if (file.kept >= this.limits.fileLines || this.total >= this.limits.totalLines || line.length > this.limits.lineLength) {
			file.truncated = true;
			if (file.kept >= this.limits.fileLines || this.total >= this.limits.totalLines) {
				return;
			}
		}
		file.kept++;
		this.total++;
		hunk.lines.push(line.slice(0, this.limits.lineLength));
	}

	rename(path) {
		if (path !== this.file.path) {
			this.files.delete(this.file.path);
			this.file.path = path;
			this.files.set(path, this.file);
		}
	}
}

/** Feeds chunks of bytes as lines, dropping what goes past `maxLine` of a line without holding it. */
function lineSplitter(onLine, maxLine = 4096) {
	const { StringDecoder } = require('node:string_decoder');
	const decoder = new StringDecoder('utf8');
	let rest = '';
	const feed = text => {
		let start = 0;
		let end = text.indexOf('\n');
		while (end >= 0) {
			const piece = rest.length < maxLine ? rest + text.slice(start, Math.min(end, start + maxLine)) : rest;
			onLine(piece.endsWith('\r') ? piece.slice(0, -1) : piece);
			rest = '';
			start = end + 1;
			end = text.indexOf('\n', start);
		}
		if (rest.length < maxLine) {
			rest += text.slice(start, start + maxLine - rest.length);
		}
	};
	return {
		write: chunk => feed(decoder.write(chunk)),
		end: () => {
			feed(decoder.end());
			if (rest) {
				onLine(rest);
				rest = '';
			}
		},
	};
}

module.exports = { PatchParser, lineSplitter, unquote, LIMITS };
