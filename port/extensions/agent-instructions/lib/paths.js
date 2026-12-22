'use strict';
// Which pieces of an instruction file cite a path, and what a missing one most likely meant. A miss costs less
// than a false warning, so anything that may be a placeholder, an example or a thing to be made is left alone.
const { posix } = require('path');

const PLACEHOLDER = /[<>{}*?$|…\s"'=,;()[\]\\%!&^]|\.\.\.|(^|\/)(path\/to|to\/your|your[-_]|my[-_]|foo\b|bar\b|example[./-]|xxx|yyyy|NAME\b|FILE\b|N\b)/i;
const NOT_A_CLAIM = /\be\.g\.|\b(for example|for instance|such as|example|like|creat(e|es|ed|ing)|writes?|written|sav(e|es|ed)|generat(e|es|ed)|output|produc(e|es|ed)|add(s|ed)?|put|new|will|would|remov(e|es|ed)|delet(e|es|ed)|renam(e|es|ed)|replac(e|es|ed)|no longer|not exist|missing|never|don't|do not|skip|optional|if (it )?(exists|present))\b|не |например|созда|пиши|удал/i;
const EXTENSION = /\.[A-Za-z][A-Za-z0-9]{0,9}$/;

// The sentence around a column, to judge whether the path is claimed to exist.
function sentenceAt(line, start) {
	let from = 0;
	for (const match of line.matchAll(/[.;!?]\s+(?=[A-ZА-Я`[*-])/g)) {
		if (/\b(e\.g|i\.e|etc|vs|см|т\.е)$/i.test(line.slice(0, match.index))) {
			continue;
		}
		if (match.index >= start) {
			return line.slice(from, match.index);
		}
		from = match.index + match[0].length;
	}
	return line.slice(from);
}

// Drops `::symbol`, `:12` and `#anchor`.
const stripSuffix = text => text.replace(/(::|#).*$/, '').replace(/(:\d+)+$/, '');

function citedPath(text) {
	const value = stripSuffix(text);
	if (!value || value.length > 260 || PLACEHOLDER.test(value) || /^([a-z][\w+.-]*:|~|\/|@|#|-)/i.test(value)) {
		return undefined;
	}
	if (!value.includes('/') || /(^|\/)[^/]*\.(com|org|io|dev|net)(\/|$)/i.test(value) || /^[\d./]+$/.test(value)) {
		return undefined;
	}
	return value;
}

// The folders a relative citation may start from.
function basesOf(file) {
	const bases = [''];
	const parts = file.split('/').slice(0, -1);
	parts.forEach((_, i) => bases.push(parts.slice(0, i + 1).join('/')));
	return bases.reverse();
}

const resolveFrom = (base, value) => {
	const joined = posix.normalize(base ? `${base}/${value}` : value).replace(/\/$/, '');
	return joined === '..' || joined.startsWith('../') ? undefined : joined === '.' ? '' : joined;
};

function createIndex(names, dirs) {
	const files = new Set(names);
	const byName = new Map();
	for (const path of [...names, ...dirs]) {
		const name = posix.basename(path);
		if (!byName.has(name)) {
			byName.set(name, []);
		}
		byName.get(name).push(path);
	}
	return { files, dirs, byName, has: path => files.has(path) || dirs.has(path) };
}

function distance(a, b, limit = 2) {
	if (Math.abs(a.length - b.length) > limit) {
		return limit + 1;
	}
	let previous = Array.from({ length: b.length + 1 }, (_, i) => i);
	for (let i = 1; i <= a.length; i++) {
		const row = [i];
		for (let j = 1; j <= b.length; j++) {
			row[j] = Math.min(previous[j] + 1, row[j - 1] + 1, previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
		}
		previous = row;
	}
	return previous[b.length];
}

const closest = (name, candidates) => {
	const ranked = candidates.map(item => [distance(name.toLowerCase(), item.toLowerCase()), item]).filter(([d]) => d <= 2).sort((a, b) => a[0] - b[0]);
	return ranked[0]?.[1];
};

// `renames` maps old path to new, newest first.
function renamedTo(path, renames) {
	let current = path;
	for (let i = 0; i < 8 && renames.has(current); i++) {
		current = renames.get(current);
	}
	if (current !== path) {
		return current;
	}
	// A folder moved when several of its files went to the same place.
	const prefix = `${path}/`;
	const targets = new Set();
	let count = 0;
	for (const [from, to] of renames) {
		const rest = from.slice(prefix.length);
		if (from.startsWith(prefix) && to.endsWith(`/${rest}`)) {
			targets.add(to.slice(0, -rest.length - 1));
			count++;
		}
	}
	return count > 1 && targets.size === 1 ? [...targets][0] : undefined;
}

// Whether the cited path is there as written.
function holds(value, file, index, link) {
	const own = posix.dirname(file) === '.' ? '' : posix.dirname(file);
	const rooted = value.startsWith('/');
	return (rooted ? [''] : link ? [own] : basesOf(file)).some(base => index.has(resolveFrom(base, rooted ? value.slice(1) : value) ?? '\0'));
}

// Missing: undefined when the citation holds or cannot be judged, otherwise `{ path, suggestion, renamed }`.
function checkPath(value, file, index, renames, link) {
	const bases = link ? [posix.dirname(file) === '.' ? '' : posix.dirname(file)] : basesOf(file);
	const rooted = value.startsWith('/');
	const clean = rooted ? value.slice(1) : value;
	const candidates = (rooted ? [''] : bases).map(base => ({ base, path: resolveFrom(base, clean) }));
	// `../sibling` from the workspace folder is outside it, where nothing can be checked.
	if (!link && candidates.some(item => item.path === undefined)) {
		return undefined;
	}
	if (candidates.some(item => item.path === undefined) || candidates.some(item => index.has(item.path))) {
		return undefined;
	}
	const bare = posix.normalize(clean).replace(/^\.\//, '').replace(/\/$/, '');
	const suffix = `/${bare}`;
	// A shorter spelling of a path that exists deeper is not broken.
	if (!link && (index.byName.get(posix.basename(bare)) ?? []).some(path => path.endsWith(suffix))) {
		return undefined;
	}
	let renamed;
	let base = '';
	for (const item of candidates) {
		renamed = renamedTo(item.path, renames);
		if (renamed && index.has(renamed)) {
			base = item.base;
			break;
		}
		renamed = undefined;
	}
	const anchored = candidates.find(item => {
		const first = bare.split('/')[0];
		return first === '..' || index.has(item.base ? `${item.base}/${first}` : first);
	});
	if (!link && !renamed && !anchored) {
		return undefined;
	}
	let target = renamed;
	if (!target) {
		base = anchored?.base ?? candidates[0].base;
		const name = posix.basename(bare);
		const same = index.byName.get(name) ?? [];
		const dir = posix.dirname(resolveFrom(base, bare) ?? bare);
		const siblings = [...index.files, ...index.dirs].filter(path => posix.dirname(path) === dir).map(path => posix.basename(path));
		const near = closest(name, siblings);
		target = same.length === 1 ? same[0] : near ? posix.join(dir, near) : undefined;
	}
	let suggestion;
	if (target !== undefined) {
		suggestion = link || value.startsWith('.') ? posix.relative(base, target) : base && target.startsWith(`${base}/`) ? target.slice(base.length + 1) : target;
		suggestion = `${rooted ? '/' : value.startsWith('./') && !suggestion.startsWith('.') ? './' : ''}${suggestion}${value.endsWith('/') ? '/' : ''}`;
	}
	return { path: candidates.at(-1).path, suggestion, renamed: !!renamed };
}

// Every citation of a parsed file: `{ line, start, end, value, link }`.
function citations(doc) {
	const found = [];
	const claim = (line, start, heading) => !NOT_A_CLAIM.test(sentenceAt(doc.lines[line], start)) && !/example|пример/i.test(heading ?? '');
	for (const span of doc.spans) {
		const value = citedPath(span.text);
		if (value && claim(span.line, span.start, span.heading)) {
			found.push({ line: span.line, start: span.start, end: span.start + value.length, value, link: false });
		}
	}
	for (const link of doc.links) {
		const value = stripSuffix(link.text);
		if (value && !PLACEHOLDER.test(value) && !/^[a-z][\w+.-]*:/i.test(value) && !value.startsWith('~') && claim(link.line, link.start, link.heading)) {
			let decoded = value;
			try {
				decoded = decodeURI(value);
			} catch {
				// a stray % stays as written
			}
			found.push({ line: link.line, start: link.start, end: link.start + value.length, value: decoded, link: true });
		}
	}
	return found;
}

module.exports = { citations, citedPath, checkPath, holds, createIndex, closest, renamedTo, sentenceAt, NOT_A_CLAIM, PLACEHOLDER };
