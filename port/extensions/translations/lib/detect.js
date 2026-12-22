'use strict';
// Which files of a folder are catalogs, from their paths and the manifests.
const { known, language } = require('./plural');

const LOCALE = /^([a-z]{2,3})(?:[-_](?:[A-Z]{2}|[A-Z][a-z]{3}|r[A-Z]{2}|\d{3})){0,2}$/;
const isLocale = name => LOCALE.test(name) && known(language(name));
const JSON_DIRS = /(^|\/)(locales?|i18n|lang|langs|messages|translations)(\/|$)/i;
// A namespace ends up in generated code.
const NAMESPACE = /^[A-Za-z0-9][\w.-]{0,63}$/;
const normal = locale => locale.replace('_', '-').replace('-r', '-');

/** { kind, template, locale } of a catalog file, else undefined. */
function classify(file) {
	const parts = file.split('/');
	const base = parts.at(-1);
	const dir = parts.slice(0, -1).join('/');
	const at = base.lastIndexOf('.');
	const stem = base.slice(0, at);
	const extension = base.slice(at + 1);
	const parent = parts.at(-2) ?? '';
	const grand = parts.slice(0, -2).join('/');
	const join = (...names) => names.filter(Boolean).join('/');
	if (extension === 'xcstrings') {
		return { kind: 'xcstrings', template: file };
	}
	if (extension === 'strings' && parent.endsWith('.lproj')) {
		const locale = parent.slice(0, -6);
		return locale === 'Base' || isLocale(locale) ? { kind: 'strings', template: join(grand, '{locale}.lproj', base), locale } : undefined;
	}
	if (extension === 'xml' && /^values(-[a-z]{2,3}(-r[A-Z]{2})?)?$/.test(parent) && /(^|\/)res$/.test(grand) && /strings|plurals/.test(stem)) {
		const locale = parent.slice(7);
		return !locale || isLocale(normal(locale)) ? { kind: 'android', template: join(grand, 'values-{locale}', base), locale: normal(locale) } : undefined;
	}
	if (extension === 'arb') {
		const match = /^(.*?)_([a-z]{2,3}(?:_[A-Z][a-z]{3})?(?:_[A-Z]{2})?)$/.exec(stem);
		return match && isLocale(match[2]) ? { kind: 'arb', template: join(dir, `${match[1]}_{locale}.arb`), locale: match[2] } : undefined;
	}
	if (extension === 'po' || extension === 'pot') {
		if (parent === 'LC_MESSAGES') {
			const locale = parts.at(-3);
			return isLocale(locale ?? '') ? { kind: 'po', template: join(parts.slice(0, -3).join('/'), '{locale}', 'LC_MESSAGES', base), locale } : undefined;
		}
		return extension === 'po' && isLocale(stem) ? { kind: 'po', template: join(dir, '{locale}.po'), locale: stem } : undefined;
	}
	if (extension === 'yml' || extension === 'yaml') {
		const match = /^(?:(.*)\.)?([^.]+)$/.exec(stem);
		return JSON_DIRS.test(dir) && match && isLocale(match[2]) ? { kind: 'yaml', template: join(dir, `${match[1] ? `${match[1]}.` : ''}{locale}.${extension}`), locale: match[2] } : undefined;
	}
	if (extension === 'json' && JSON_DIRS.test(dir)) {
		if (isLocale(stem)) {
			return { kind: 'json', template: join(dir, '{locale}.json'), locale: stem };
		}
		if (isLocale(parent)) {
			return { kind: 'json', template: join(grand, '{locale}', base), locale: parent, namespace: NAMESPACE.test(stem) ? stem : undefined };
		}
	}
	return undefined;
}

// Separate globs: not every matcher takes a brace inside a brace.
const PATTERNS = ['**/*.{arb,xcstrings,strings,po,pot}', '**/{locales,locale,i18n,lang,langs,messages,translations}/**/*.{json,yml,yaml}', '**/res/values*/*.xml'];

function flavorOf(dependencies) {
	const has = name => Object.hasOwn(dependencies, name);
	return has('react-intl') || has('@formatjs/intl') ? 'react-intl' : has('vue-i18n') || has('@nuxtjs/i18n') ? 'vue-i18n' : has('i18next') || has('react-i18next') || has('next-i18next') ? 'i18next' : undefined;
}

function sourceOf(locales, preferred) {
	const wanted = [preferred, 'en', 'en-US', 'en-GB', 'Base'].filter(Boolean);
	return wanted.find(locale => locales.includes(locale)) ?? locales.find(locale => language(locale) === 'en') ?? locales[0];
}

/**
 * Catalogs from relative paths: files that differ only in their locale belong together.
 * A .pot template, and Android's values/, hold the source language.
 */
function group(files, preferred) {
	const catalogs = new Map();
	for (const file of files) {
		const found = classify(file);
		if (!found) {
			continue;
		}
		const id = found.template;
		let catalog = catalogs.get(id);
		if (!catalog) {
			catalogs.set(id, catalog = { id, kind: found.kind, namespace: found.namespace, files: new Map() });
		}
		if (found.kind === 'xcstrings') {
			catalog.files.set('', file);
		} else {
			const locale = found.kind === 'android' && !found.locale ? preferred || 'en' : found.locale;
			catalog.files.set(locale, file);
		}
	}
	for (const catalog of catalogs.values()) {
		catalog.source = sourceOf([...catalog.files.keys()], preferred);
	}
	return [...catalogs.values()].sort((a, b) => a.id < b.id ? -1 : 1);
}

/**
 * Per template, the locales that have the sibling files of its folder layout but not this one.
 */
function absent(groups) {
	const families = new Map();
	for (const group of groups) {
		const at = group.template ?? group.id;
		const folder = /\{locale\}(?:\.lproj)?(?:\/LC_MESSAGES)?\//.exec(at);
		const family = folder ? `${group.kind} ${at.slice(0, folder.index)}` : group.kind === 'yaml' ? `yaml ${at.slice(0, at.lastIndexOf('/') + 1)}` : undefined;
		if (family) {
			(families.get(family) ?? families.set(family, []).get(family)).push(group);
		}
	}
	const out = new Map();
	for (const members of families.values()) {
		const locales = [...new Set(members.flatMap(group => [...group.files.keys()]))].filter(locale => locale !== 'Base').sort();
		for (const group of members) {
			const lacking = locales.filter(locale => !group.files.has(locale));
			if (lacking.length) {
				out.set(group.id, lacking);
			}
		}
	}
	return out;
}

module.exports = { absent, classify, group, flavorOf, sourceOf, isLocale, PATTERNS };
