'use strict';
// Proves that a change is layout. No parsing of the language: any construct whose spacing could carry meaning,
// or that a line-by-line reading can be wrong about, fails the proof.
const { extension } = require('./paths');

const C_LIKE = /^([mc]?[jt]s|c|h|cc|cpp|cxx|hpp|m|mm|java|go|rs|cs|swift|kt|kts)$/;
const HASH = /^(py|pyi|sh|bash|zsh|yaml|yml|toml)$/;
/** Where blank lines and trailing space may be told from content at all. */
const SCANNABLE = new RegExp(`${C_LIKE.source}|${HASH.source}|^(sql|json)$`);

/**
 * The 1-based lines of `text` that open, close or stand inside a literal or block comment spanning lines.
 * `undefined` when that cannot be told: a slash that may start a regex beside a quote or a comment opener.
 */
function spanning(path, text, { slashes = false } = {}) {
	const ext = extension(path);
	const cLike = C_LIKE.test(ext);
	const out = new Set();
	const lines = text.split('\n');
	let open; // the closer awaited
	for (let n = 1; n <= lines.length; n++) {
		const line = lines[n - 1].replace(/\r$/, '');
		if (open) {
			out.add(n);
		}
		let lone = false;
		let i = 0;
		while (i < line.length) {
			if (open) {
				const end = line.indexOf(open, i);
				if (end < 0) {
					break;
				}
				i = end + open.length;
				open = undefined;
				continue;
			}
			const rest = line.slice(i, i + 3);
			if (cLike ? rest.startsWith('//') : ext === 'sql' ? rest.startsWith('--') : HASH.test(ext) && line[i] === '#' && (i === 0 || /\s/.test(line[i - 1]))) {
				break;
			}
			if (rest.startsWith('/*') && (cLike || ext === 'sql' || ext === 'json')) {
				if (lone || /[\\[]$/.test(line.slice(0, i))) {
					return undefined;
				}
				const end = line.indexOf('*/', i + 2);
				if (end < 0) {
					open = '*/';
					out.add(n);
					break;
				}
				i = end + 2;
				continue;
			}
			if (rest === '"""' || rest === "'''") {
				open = rest;
				out.add(n);
				i += 3;
				continue;
			}
			const char = line[i];
			// A Rust lifetime.
			if (ext === 'rs' && char === "'" && /^'[A-Za-z_]\w*(?!')/.test(line.slice(i)) && line[i + 2] !== "'") {
				i += 2;
				continue;
			}
			if (char === '"' || char === "'" || char === '`') {
				if (lone) {
					return undefined;
				}
				// Raw and verbatim strings have quoting of their own.
				if (char === '"' && /(\bR|\bb?r#*|@\$?|\$@)$/.test(line.slice(0, i))) {
					out.add(n);
					open = /#+$/.exec(line.slice(0, i))?.[0];
					open = open ? `"${open}` : '"';
					i++;
					continue;
				}
				let j = i + 1;
				while (j < line.length && line[j] !== char) {
					j += line[j] === '\\' ? 2 : 1;
				}
				if (j >= line.length) {
					// Only a template, a continued line, and Rust and shell strings go on; elsewhere the reading is off.
					if (char !== '`' && !line.endsWith('\\') && !(ext === 'rs' && char === '"') && !/^(sh|bash|zsh)$/.test(ext)) {
						return undefined;
					}
					open = char;
					out.add(n);
					break;
				}
				i = j + 1;
				continue;
			}
			if (char === '/' && cLike) {
				lone = true;
				if (slashes) {
					out.add(n);
				}
			}
			i++;
		}
		// A line continuation, a heredoc, a block scalar.
		if (line.endsWith('\\') || (/^(sh|bash|zsh)$/.test(ext) && line.includes('<<'))) {
			out.add(n);
			open ??= /^(sh|bash|zsh)$/.test(ext) && line.includes('<<') ? '\u0000' : undefined;
		}
		if (/^ya?ml$/.test(ext) && /(^|[:\-?])\s*[|>][0-9+-]*\s*(#.*)?$/.test(line)) {
			open = '\u0000';
			out.add(n);
		}
	}
	return out;
}

const side = (hunk, sign) => hunk.lines.filter(line => line[0] !== sign).map(line => line.slice(1));
const same = (a, b) => a.length === b.length && a.every((value, i) => value === b[i]);

/** `trailing`: the sides differ at most in trailing space, blank lines and line ends; `indent`: in indentation too. */
function level(path, file) {
	if (!file?.hunks.length || file.truncated) {
		return undefined;
	}
	const equal = trim => file.hunks.every(hunk => same(side(hunk, '+').map(trim).filter(Boolean), side(hunk, '-').map(trim).filter(Boolean)));
	if (equal(line => line.trimEnd())) {
		return 'trailing';
	}
	return (C_LIKE.test(extension(path)) || extension(path) === 'json') && equal(line => line.trim()) ? 'indent' : undefined;
}

/** True when the file's content is needed to prove its change is layout. */
function needsContent(path, file) {
	return level(path, file) !== undefined && SCANNABLE.test(extension(path));
}

/**
 * Whether the change of `path` is provably layout. `content` is the file as it is now, needed to see a literal that
 * opened above a hunk; without it only lines equal to the byte pass.
 */
function proven(path, file, content) {
	const found = level(path, file);
	if (!found) {
		return false;
	}
	// Equal lines: a change of line ends, in any language.
	if (file.hunks.every(hunk => same(side(hunk, '+'), side(hunk, '-')))) {
		return true;
	}
	if (content === undefined || !SCANNABLE.test(extension(path))) {
		return false;
	}
	// JSON strings cannot span lines and it has no comments.
	if (extension(path) === 'json') {
		return true;
	}
	const slashes = found === 'indent';
	const inFile = spanning(path, content);
	return Boolean(inFile) && file.hunks.every(hunk => {
		for (let n = hunk.newStart; n < hunk.newStart + hunk.newCount; n++) {
			if (inFile.has(n)) {
				return false;
			}
		}
		// The removed lines are no longer in the file.
		return ['+', '-'].every(sign => spanning(path, side(hunk, sign).join('\n'), { slashes })?.size === 0);
	});
}

module.exports = { proven, needsContent, spanning };
