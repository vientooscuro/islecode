// The String Catalog model: rows for the webview and the text edits an operation makes (no vscode API, test/xcstrings.test.ts).
// A catalog is Xcode's JSON: { sourceLanguage, strings: { key: { comment, extractionState, localizations: { lang:
// { stringUnit | variations } }, shouldTranslate } }, version }. Every edit is a range replacement on the document text,
// so what Xcode wrote stays as written.
const { parse, valueOf, find, detectFormat, serialize, lineIndent, replaceNode, insertMember, removeMember, JsonError } = require('./json');

class CatalogError extends Error {}

const PLURAL_ORDER = ['zero', 'one', 'two', 'few', 'many', 'other'];
const ENTRY_KEYS = new Set(['comment', 'extractionState', 'localizations', 'shouldTranslate']);

function put(object, key, value) {
	Object.defineProperty(object, key, { value, enumerable: true, writable: true, configurable: true });
}

function open(text) {
	const root = parse(text);
	if (root.t !== 'o') {
		throw new CatalogError('Not a string catalog: the top level is not an object');
	}
	const strings = find(root, 'strings')?.member.v;
	if (strings && strings.t !== 'o') {
		throw new CatalogError('Not a string catalog: "strings" is not an object');
	}
	const source = find(root, 'sourceLanguage')?.member.v;
	return { text, root, fmt: detectFormat(text, root), strings, source: source?.t === 's' ? valueOf(text, source) : 'en', cache: {} };
}

const str = (doc, node) => (node?.t === 's' ? valueOf(doc.text, node) : undefined);
const get = (node, key) => find(node, key)?.member.v;

function collect(doc, node, path, out, cell) {
	const unit = get(node, 'stringUnit');
	if (unit?.t === 'o') {
		out.push({ p: path, s: str(doc, get(unit, 'state')) ?? 'new', v: str(doc, get(unit, 'value')) ?? '' });
	}
	const variations = get(node, 'variations');
	if (variations?.t === 'o') {
		for (const kind of variations.m) {
			if ((kind.k === 'device' || kind.k === 'plural') && kind.v.t === 'o') {
				const cases = kind.k === 'plural' ? [...kind.v.m].sort((a, b) => PLURAL_ORDER.indexOf(a.k) - PLURAL_ORDER.indexOf(b.k)) : kind.v.m;
				for (const item of cases) {
					collect(doc, item.v, [...path, kind.k, item.k], out, cell);
				}
			}
		}
	}
}

function rowOf(doc, member) {
	const entry = member.v;
	const row = { k: member.k, l: {} };
	if (entry.t !== 'o') {
		return row;
	}
	const comment = str(doc, get(entry, 'comment'));
	if (comment) {
		row.c = comment;
	}
	const extraction = str(doc, get(entry, 'extractionState'));
	if (extraction) {
		row.x = extraction;
	}
	if (get(entry, 'shouldTranslate') && doc.text.slice(get(entry, 'shouldTranslate').s, get(entry, 'shouldTranslate').e) === 'false') {
		row.nt = true;
	}
	const extra = {};
	for (const item of entry.m) {
		if (!ENTRY_KEYS.has(item.k)) {
			put(extra, item.k, valueOf(doc.text, item.v));
		}
	}
	const localizations = get(entry, 'localizations');
	for (const loc of localizations?.t === 'o' ? localizations.m : []) {
		const units = [];
		collect(doc, loc.v, [], units);
		const cell = { u: units };
		const odd = loc.v.t === 'o' ? loc.v.m.filter(item => item.k !== 'stringUnit' && item.k !== 'variations') : [];
		const kinds = get(loc.v, 'variations');
		const unknownKinds = kinds?.t === 'o' ? kinds.m.filter(kind => kind.k !== 'device' && kind.k !== 'plural') : [];
		if (odd.length || unknownKinds.length) {
			cell.sub = true;
			const detail = {};
			for (const item of odd) {
				put(detail, item.k, valueOf(doc.text, item.v));
			}
			for (const item of unknownKinds) {
				put(detail, `variations.${item.k}`, valueOf(doc.text, item.v));
			}
			put(extra, `localizations.${loc.k}`, detail);
		}
		put(row.l, loc.k, cell);
	}
	if (Object.keys(extra).length) {
		row.extra = JSON.stringify(extra, null, 2);
	}
	return row;
}

function rowsOf(doc) {
	return doc.strings ? doc.strings.m.map(member => rowOf(doc, member)) : [];
}

function languagesOf(doc) {
	const found = new Set();
	for (const member of doc.strings?.m ?? []) {
		const localizations = get(member.v, 'localizations');
		for (const loc of localizations?.t === 'o' ? localizations.m : []) {
			found.add(loc.k);
		}
	}
	found.delete(doc.source);
	return [doc.source, ...[...found].sort()];
}

function entryOf(doc, key) {
	const found = doc.strings && find(doc.strings, key);
	if (!found) {
		throw new CatalogError(`The key "${key}" was not found`);
	}
	return found;
}

// Walks `path` from `node`; where a member is missing, inserts it with the rest of the path as nested objects.
function setIn(doc, node, path, value) {
	for (let i = 0; i < path.length; i++) {
		if (node.t !== 'o') {
			throw new CatalogError('The catalog has an unexpected shape here');
		}
		const found = find(node, path[i]);
		if (!found) {
			let nested = value;
			for (let j = path.length - 1; j > i; j--) {
				nested = { [path[j]]: nested };
			}
			return insertMember(doc.text, doc.fmt, node, path[i], nested);
		}
		if (i === path.length - 1) {
			return replaceNode(doc.text, doc.fmt, found.member.v, value);
		}
		node = found.member.v;
	}
	throw new CatalogError('Empty path');
}

function nodeAt(node, path) {
	for (const segment of path) {
		node = get(node, segment);
		if (!node) {
			return undefined;
		}
	}
	return node;
}

function removeAt(doc, node, path) {
	const parent = nodeAt(node, path.slice(0, -1));
	const found = parent && find(parent, path.at(-1));
	return found ? [removeMember(doc.text, doc.fmt, parent, found.index)] : [];
}

const unitPath = (lang, path) => ['localizations', lang, ...(path.length ? ['variations', ...path] : []), 'stringUnit'];

const operations = {
	setValue(doc, { key, lang, path, value }) {
		const entry = entryOf(doc, key).member.v;
		const unit = nodeAt(entry, unitPath(lang, path));
		if (unit?.t !== 'o') {
			return [setIn(doc, entry, unitPath(lang, path), { state: 'translated', value })];
		}
		const edits = [get(unit, 'value') ? setIn(doc, unit, ['value'], value) : insertMember(doc.text, doc.fmt, unit, 'value', value)];
		const state = str(doc, get(unit, 'state'));
		if (value !== '' && state === 'new') {
			edits.push(get(unit, 'state') ? setIn(doc, unit, ['state'], 'translated') : insertMember(doc.text, doc.fmt, unit, 'state', 'translated'));
		}
		return edits;
	},
	setState(doc, { key, lang, path, state }) {
		const entry = entryOf(doc, key).member.v;
		const unit = nodeAt(entry, unitPath(lang, path));
		if (unit?.t !== 'o') {
			return [setIn(doc, entry, unitPath(lang, path), { state, value: '' })];
		}
		return [get(unit, 'state') ? setIn(doc, unit, ['state'], state) : insertMember(doc.text, doc.fmt, unit, 'state', state)];
	},
	setComment(doc, { key, comment }) {
		const entry = entryOf(doc, key).member.v;
		if (comment === '') {
			return removeAt(doc, entry, ['comment']);
		}
		return [setIn(doc, entry, ['comment'], comment)];
	},
	setShouldTranslate(doc, { key, value }) {
		const entry = entryOf(doc, key).member.v;
		return value ? removeAt(doc, entry, ['shouldTranslate']) : [setIn(doc, entry, ['shouldTranslate'], false)];
	},
	setExtraction(doc, { key, value }) {
		return [setIn(doc, entryOf(doc, key).member.v, ['extractionState'], value)];
	},
	addKey(doc, { key, comment }) {
		if (doc.strings && find(doc.strings, key)) {
			throw new CatalogError(`The key "${key}" already exists`);
		}
		const entry = { extractionState: 'manual' };
		if (comment) {
			entry.comment = comment;
		}
		if (!doc.strings) {
			return [insertMember(doc.text, doc.fmt, doc.root, 'strings', { [key]: entry })];
		}
		return [insertMember(doc.text, doc.fmt, doc.strings, key, entry)];
	},
	deleteKey(doc, { key }) {
		return [removeMember(doc.text, doc.fmt, doc.strings, entryOf(doc, key).index)];
	},
	addLanguage(doc, { lang }) {
		if (languagesOf(doc).includes(lang)) {
			throw new CatalogError(`The language "${lang}" already exists`);
		}
		const edits = [];
		for (const member of doc.strings?.m ?? []) {
			const entry = member.v;
			if (entry.t !== 'o' || !entry.m.length || str(doc, get(entry, 'extractionState')) === 'stale' || doc.text.slice(get(entry, 'shouldTranslate')?.s, get(entry, 'shouldTranslate')?.e) === 'false') {
				continue;
			}
			const sourceLoc = nodeAt(entry, ['localizations', doc.source]);
			const blank = sourceLoc ? mirror(valueOf(doc.text, sourceLoc)) : { stringUnit: { state: 'new', value: '' } };
			edits.push(setIn(doc, entry, ['localizations', lang], blank));
		}
		return edits;
	},
	addPlural(doc, { key, lang }) {
		const loc = nodeAt(entryOf(doc, key).member.v, ['localizations', lang]);
		const found = loc && find(loc, 'stringUnit');
		if (!found) {
			throw new CatalogError('Only a plain string can become a plural');
		}
		const unit = valueOf(doc.text, found.member.v);
		const text = `${JSON.stringify('variations')}${doc.fmt.sep}${serialize({ plural: { one: { stringUnit: unit }, other: { stringUnit: unit } } }, doc.fmt, lineIndent(doc.text, found.member.s))}`;
		return [{ start: found.member.s, end: found.member.e, text }];
	},
	addCase(doc, { key, lang, path, name }) {
		const kind = nodeAt(entryOf(doc, key).member.v, ['localizations', lang, 'variations', ...path]);
		if (kind?.t !== 'o') {
			throw new CatalogError('There is no such variation');
		}
		if (find(kind, name)) {
			throw new CatalogError(`The case "${name}" already exists`);
		}
		return [insertMember(doc.text, doc.fmt, kind, name, { stringUnit: { state: 'new', value: '' } })];
	},
};

function mirror(value) {
	if (value && typeof value === 'object' && !Array.isArray(value)) {
		if (value.stringUnit) {
			return { stringUnit: { state: 'new', value: '' } };
		}
		const out = {};
		for (const [k, v] of Object.entries(value)) {
			if (k !== 'substitutions') {
				put(out, k, mirror(v));
			}
		}
		return out;
	}
	return value;
}

module.exports = { open, rowOf, rowsOf, languagesOf, operations, CatalogError, JsonError };
