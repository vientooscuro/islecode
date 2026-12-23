'use strict';
// The exchange with a coding agent: what is missing as JSON, and the filled JSON back.
const { required, forms: pluralForms } = require('./plural');
const { differences, lacking, union, shown } = require('./text');
const { missingLocales, syntaxOf, filled } = require('./catalog');
const { write } = require('./formats');

const MAX_ITEMS = 500;
const MAX_PASTE = 2_000_000;
// Ids, locales and keys come from files: `__proto__` and `constructor` must be plain names.
const bare = () => Object.create(null);

function copyMissing(catalogs, contextOf, most = MAX_ITEMS) {
	const out = bare();
	let count = 0;
	let omitted = 0;
	for (const catalog of catalogs) {
		const syntax = syntaxOf(catalog);
		for (const [key, row] of catalog.keys) {
			const source = row.get(catalog.source);
			if (!source) {
				continue;
			}
			for (const locale of missingLocales(catalog, row)) {
				if (count >= most) {
					omitted++;
					continue;
				}
				count++;
				const holders = [...union(source, syntax)].map(shown);
				const item = { source: source.forms ?? source.value };
				if (source.forms) {
					item.pluralCategories = required(locale);
					item.translation = pluralForms(required(locale).map(category => [category, '']));
				} else {
					item.translation = '';
					if (/, ?plural,/.test(source.value)) {
						item.pluralCategories = required(locale);
					}
				}
				const context = contextOf?.(catalog, key);
				const limit = source.maxLength ?? (Number(/\bmax(?:imum)?(?: length)?[ :=]{1,3}(\d{1,4})\b/i.exec(source.description ?? '')?.[1]) || undefined);
				Object.assign(item, holders.length && { placeholders: holders }, context && { context }, source.description && { note: source.description.slice(0, 500) }, limit && { maxLength: limit });
				((out[catalog.id] ??= bare())[locale] ??= bare())[key] = item;
			}
		}
	}
	return {
		count,
		text: `${JSON.stringify({
			instructions: 'Fill every "translation". Keep placeholders exactly, give every plural category, respect maxLength. Answer with this JSON only.',
			sources: catalogs.reduce((all, catalog) => Object.assign(all, { [catalog.id]: catalog.source }), bare()),
			catalogs: out,
			...omitted && { omitted },
		}, null, '\t')}\n`,
	};
}

function fromClipboard(text) {
	if (text.length > MAX_PASTE) {
		throw new Error('The clipboard is too large.');
	}
	const from = text.indexOf('{');
	const to = text.lastIndexOf('}');
	let data;
	try {
		data = JSON.parse(text.slice(from, to + 1));
	} catch {
		throw new Error('The clipboard holds no valid JSON.');
	}
	if (!data?.catalogs || typeof data.catalogs !== 'object') {
		throw new Error('The clipboard has no "catalogs". Use Copy Missing for an Agent.');
	}
	return data.catalogs;
}

/** Validated changes per file, and why the others were refused. Nothing is written here. */
function plan(catalogs, pasted) {
	const files = new Map();
	const rejected = [];
	let accepted = 0;
	for (const [id, locales] of Object.entries(pasted)) {
		const catalog = catalogs.find(item => item.id === id);
		for (const [locale, keys] of Object.entries(locales ?? {})) {
			for (const [key, item] of Object.entries(keys ?? {})) {
				const refuse = why => rejected.push(`${locale} ${key.slice(0, 80)}: ${why}`);
				const row = catalog?.keys.get(key);
				const source = row?.get(catalog.source);
				const given = item?.translation ?? item;
				if (!source || !catalog.locales.includes(locale) || locale === catalog.source) {
					refuse('no such key or locale');
					continue;
				}
				if (filled(row.get(locale))) {
					refuse('already translated');
					continue;
				}
				const forms = source.forms && typeof given === 'object' ? pluralForms(Object.entries(given ?? {}).filter(([category, value]) => required(locale).concat('zero').includes(category) && typeof value === 'string' && value)) : undefined;
				const value = forms ? forms.other : given;
				if (typeof value !== 'string' || !value || value.length > 20_000) {
					refuse(source.forms ? 'needs every plural form' : 'no translation');
					continue;
				}
				const entry = { value, forms };
				const syntax = syntaxOf(catalog);
				const lacks = lacking(entry, locale, syntax);
				const differs = differences(source, entry, syntax);
				if (lacks.length || differs) {
					refuse(lacks.length ? `plural forms lack ${lacks.join(', ')}` : differs);
					continue;
				}
				const file = catalog.files.get(catalog.kind === 'xcstrings' ? '' : locale);
				if (!file) {
					refuse('no file for this locale');
					continue;
				}
				accepted++;
				const change = { key, locale, value, forms, sourceForms: source.forms, nested: catalog.nested, ...neighbours(catalog, key) };
				(files.get(file) ?? files.set(file, { catalog, locale, changes: [] }).get(file)).changes.push(change);
			}
		}
	}
	return { files, rejected, accepted };
}

/** The source keys around a key, nearest first: where it goes to keep the source order. */
function neighbours(catalog, key) {
	catalog.order ??= [...catalog.keys].filter(([, row]) => row.has(catalog.source)).sort((a, b) => a[1].get(catalog.source).line - b[1].get(catalog.source).line).map(([name]) => name);
	const at = catalog.order.indexOf(key);
	return at < 0 ? {} : { after: catalog.order.slice(Math.max(0, at - 20), at).reverse(), before: catalog.order.slice(at + 1, at + 21) };
}

const apply = (text, { catalog, locale, changes }) => write(text, changes, { kind: catalog.kind, flavor: catalog.flavor, locale });

module.exports = { copyMissing, fromClipboard, plan, apply, neighbours };
