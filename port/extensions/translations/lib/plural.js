'use strict';
// CLDR cardinal categories for integers and decimals, per language.
const sets = {
	'other': 'ja ko zh vi th id ms km lo my fa-none',
	'one other': 'en de nl sv da nb nn no fi et el hu tr bg it es ca gl eu af sq az ka kk ky mn ne ur sw ta te ml mr gu kn pa am bn hi fa is mk hy',
	'one many other': 'fr pt',
	'one few other': 'ro sr hr bs',
	'one few many other': 'ru uk be pl lt cs sk',
	'one two other': 'he iu',
	'zero one other': 'lv',
	'one two few other': 'sl',
	'one two few many other': 'ga mt',
	'zero one two few many other': 'ar cy',
};
const table = new Map();
for (const [categories, languages] of Object.entries(sets)) {
	for (const language of languages.split(' ')) {
		table.set(language, categories.split(' '));
	}
}
const CATEGORIES = ['zero', 'one', 'two', 'few', 'many', 'other'];
const language = locale => String(locale).split(/[-_]/)[0].toLowerCase();

/** The forms a translation must have; `many` of French and Portuguese is for millions and left optional. */
function required(locale) {
	const found = table.get(language(locale));
	if (!found) {
		return ['other'];
	}
	return found.join(' ') === 'one many other' ? ['one', 'other'] : found;
}

const LOCALE = /^(?:Base|[a-z]{2,3}(?:[-_](?:[A-Z]{2}|\d{3}|[A-Z][a-z]{3})){0,2})$/;
/** A locale name written inside a file is used only when it looks like one. */
const isLocaleName = name => typeof name === 'string' && LOCALE.test(name);
/** Plural forms of a file: known categories only, on an object without a prototype. */
function forms(pairs) {
	const out = Object.create(null);
	for (const [category, value] of pairs) {
		if (CATEGORIES.includes(category)) {
			out[category] = value;
		}
	}
	return out;
}

module.exports = { isLocaleName, forms, CATEGORIES, required, language, known: code => table.has(code) };
