'use strict';
// The model: per catalog each key with its entry in each locale, and the problems found in it.
const { read } = require('./formats');
const { differences, lacking } = require('./text');
const { language } = require('./plural');

const SYNTAX = { arb: 'icu', android: 'printf', strings: 'printf', xcstrings: 'printf', po: 'printf', yaml: 'ruby' };
const syntaxOf = catalog => SYNTAX[catalog.kind] ?? (catalog.flavor === 'i18next' ? 'i18next' : 'icu');
const PER_FILE = 500;

const filled = entry => entry && (entry.value !== '' || entry.forms);

/** `group` is detect's; `texts` maps a path to its content; `parsed` caches a parse per text. */
function build(group, texts, flavor, parsed = new Map()) {
	const catalog = { ...group, flavor, keys: new Map(), locales: [], duplicates: [], errors: [] };
	const locales = new Set();
	const add = (entry, locale, file) => {
		let row = catalog.keys.get(entry.key);
		if (!row) {
			catalog.keys.set(entry.key, row = new Map());
		}
		row.set(locale, { ...entry, locale, file });
	};
	for (const [locale, file] of group.files) {
		const text = texts.get(file);
		if (text === undefined) {
			continue;
		}
		if (flavor === undefined && catalog.kind === 'json') {
			catalog.flavor = flavor = text.includes('{{') ? 'i18next' : undefined;
		}
		let result;
		const cached = parsed.get(file);
		try {
			result = cached?.text === text && cached.flavor === catalog.flavor ? cached.result : read(text, { kind: catalog.kind, flavor: catalog.flavor, locale });
			parsed.set(file, { text, flavor: catalog.flavor, result });
		} catch {
			catalog.errors.push({ file, locale });
			continue;
		}
		if (catalog.kind === 'json' && locale === catalog.source) {
			catalog.nested = /:[ \t\r\n]{0,40}\{/.test(text);
		}
		result.duplicates.forEach(duplicate => catalog.duplicates.push({ ...duplicate, file }));
		if (catalog.kind === 'xcstrings') {
			catalog.source = result.source;
			result.locales.forEach(found => locales.add(found));
			result.entries.forEach(entry => add(entry, entry.locale, file));
		} else {
			locales.add(locale);
			result.entries.forEach(entry => add(entry, locale, file));
			if (result.sources) {
				// gettext: msgid is the source text, unless a catalog of that language translates it.
				result.sources.forEach(source => catalog.keys.get(source.key)?.has('en') || add(source, 'en', file));
				catalog.source = 'en';
				locales.add('en');
			}
		}
	}
	catalog.locales = [...locales].sort((a, b) => Number(b === catalog.source) - Number(a === catalog.source) || (a < b ? -1 : 1));
	return catalog;
}

const missingLocales = (catalog, row) => catalog.locales.filter(locale => locale !== catalog.source && !filled(row.get(locale)));

/** Keys that code reaches: literal calls, data literals, or a dynamic prefix. */
function reach(scans) {
	const used = new Set();
	const prefixes = new Map();
	const unknown = new Set();
	for (const scan of scans) {
		scan.uses.forEach(use => used.add(use.key));
		scan.literals.forEach(literal => used.add(literal));
		scan.prefixes.forEach(({ prefix, kinds }) => kinds.forEach(kind => (prefixes.get(kind) ?? prefixes.set(kind, new Set()).get(kind)).add(prefix)));
		scan.unknown.forEach(kind => unknown.add(kind));
	}
	return { used, prefixes, unknown, suffixes: [...used].filter(key => key.startsWith('.')) };
}

function isUsed(catalog, key, reached) {
	const full = catalog.namespace ? `${catalog.namespace}:${key}` : key;
	if (reached.used.has(key) || reached.used.has(full)) {
		return true;
	}
	for (const prefix of reached.prefixes.get(catalog.kind) ?? []) {
		if (key.startsWith(prefix) || full.startsWith(prefix)) {
			return true;
		}
	}
	// returnObjects, and Rails' lazy `t('.title')`.
	for (let at = key.lastIndexOf('.'); at > 0; at = key.lastIndexOf('.', at - 1)) {
		if (reached.used.has(key.slice(0, at))) {
			return true;
		}
	}
	return reached.suffixes.some(suffix => key.endsWith(suffix));
}

/** [{file, line, severity: 'warning' | 'hint', code, key, message}] of the locale files. */
function problems(catalog, reached) {
	const out = [];
	const count = new Map();
	const add = (entry, severity, code, key, message) => {
		const n = count.get(entry.file) ?? 0;
		if (n < PER_FILE) {
			count.set(entry.file, n + 1);
			out.push({ file: entry.file, line: entry.line, severity, code, key, message });
		}
	};
	const syntax = syntaxOf(catalog);
	// Unused is only said when every dynamic key has a fixed start, for the kinds that are named by a string.
	const sayUnused = reached && ['json', 'yaml'].includes(catalog.kind) && !reached.unknown.has(catalog.kind) && reached.used.size > 0;
	const prefixes = [...reached?.prefixes.get(catalog.kind) ?? []];
	const rule = prefixes.length ? ` and no dynamic key prefix (${prefixes.slice(0, 3).map(prefix => `${prefix}*`).join(', ')}) reaches it` : '';
	const file = catalog.files.get(catalog.source) ?? catalog.files.values().next().value;
	if (catalog.absent && file) {
		const name = file.slice(file.lastIndexOf('/') + 1);
		add({ file, line: 0 }, 'warning', 'file', name, `No ${name} in ${catalog.absent.join(', ')}.`);
	}
	for (const duplicate of catalog.duplicates) {
		add(duplicate, 'warning', 'duplicate', duplicate.key, `Duplicate key ${duplicate.key}.`);
	}
	for (const [key, row] of catalog.keys) {
		const source = row.get(catalog.source);
		const shownKey = key.replace('\u0004', ' | ');
		if (!source) {
			const first = row.values().next().value;
			add(first, 'warning', 'missing', key, `${shownKey}: missing in ${catalog.source}.`);
			continue;
		}
		const missing = missingLocales(catalog, row);
		if (missing.length) {
			add(source, 'warning', 'missing', key, `${shownKey}: missing in ${missing.join(', ')}.`);
		}
		for (const locale of catalog.locales) {
			const entry = row.get(locale);
			if (!filled(entry)) {
				continue;
			}
			const lacks = lacking(entry, locale, syntax);
			if (lacks.length) {
				add(entry, 'warning', 'plural', key, `${shownKey}: plural forms for ${locale} lack ${lacks.join(', ')}.`);
			}
			if (locale === catalog.source) {
				continue;
			}
			const differs = differences(source, entry, syntax);
			if (differs) {
				add(entry, 'warning', 'placeholders', key, `${shownKey}: placeholders differ from ${catalog.source}: ${differs}.`);
			} else if (entry.value === source.value && language(locale) !== language(catalog.source) && /\p{Ll}{4}/u.test(source.value.replace(/\{[^{}]{0,80}\}/g, ''))) {
				add(entry, 'hint', 'same', key, `${shownKey}: same text as ${catalog.source}.`);
			}
		}
		if (sayUnused && !isUsed(catalog, key, reached)) {
			add(source, 'hint', 'unused', key, `Unused: no call names ${shownKey}${rule}.`);
		}
	}
	return out;
}

/** Every catalog that answers to a key written in code of these kinds. */
function lookup(catalogs, key, kinds) {
	const found = [];
	const colon = key.indexOf(':');
	for (const catalog of catalogs) {
		if (kinds && !kinds.includes(catalog.kind)) {
			continue;
		}
		const row = catalog.keys.get(key) ?? (colon > 0 && catalog.namespace === key.slice(0, colon) ? catalog.keys.get(key.slice(colon + 1)) : undefined);
		if (row) {
			found.push({ catalog, row });
		}
	}
	return found;
}

/** Whether a key in code names nothing: said only when it could be nothing else. */
function unknownKey(catalogs, use, partial) {
	const own = catalogs.filter(catalog => use.kinds.includes(catalog.kind) && catalog.keys.size);
	// gettext msgids are the text itself, and SwiftUI literals may be verbatim text.
	if (!own.length || partial || use.optional || own.some(catalog => catalog.kind === 'po') || lookup(own, use.key).length) {
		return false;
	}
	if (own[0].kind === 'json' && (/\s/.test(use.key) || use.key.startsWith('.'))) {
		return false;
	}
	const bare = use.key.slice(use.key.indexOf(':') + 1);
	return !own.some(catalog => {
		for (const key of catalog.keys.keys()) {
			if (key.startsWith(`${bare}.`) || (use.key.startsWith('.') && key.endsWith(use.key))) {
				return true;
			}
		}
		return false;
	});
}

module.exports = { build, problems, reach, lookup, unknownKey, missingLocales, syntaxOf, filled };
