'use strict';
// Placeholders and ICU plurals of a message.
const { CATEGORIES, required } = require('./plural');

const INTEGER = '(?:hh|h|ll|l|z|j|t)?[du]';
const COUNT = new RegExp(`^(?:\\{\\{(?:- )?count(?:, [^}]*)?\\}\\}$|%\\{count\\}$|\\{count\\}$|%(?:1|count):${INTEGER}$)`);
const CONVERSION = '@dDiuoxXfFeEgGcCsSpaAn';
const FLAGS = '-+ #0\'';

/** Each `{{…}}` as i18next reads it: the whole content, trimmed; a leading `-` leaves it unescaped. */
function interpolations(text) {
	const found = [];
	for (let at = text.indexOf('{{'); at >= 0;) {
		const end = text.indexOf('}}', at + 3);
		if (end < 0) {
			// Never closed: a token of its own, which no source has unless it says the same.
			found.push(text.slice(at));
			break;
		}
		let content = text.slice(at + 2, end);
		const unescaped = content.startsWith('-');
		content = (unescaped ? content.slice(1) : content).trim();
		const comma = content.indexOf(',');
		const name = comma < 0 ? content : `${content.slice(0, comma).trim()}, ${content.slice(comma + 1).trim()}`;
		found.push(`{{${unescaped ? '- ' : ''}${name}}}`);
		at = text.indexOf('{{', end + 2);
	}
	return found;
}

/**
 * The arguments a printf format takes, one scan per `%`. What looks like a specification and is not a
 * known one is returned as written, so that a translation holding it differs from its source.
 */
function printf(text) {
	const found = [];
	let next = 1;
	let at = 0;
	const run = accept => {
		const from = at;
		while (at < text.length && accept(text[at])) {
			at++;
		}
		return text.slice(from, at);
	};
	const digit = char => char >= '0' && char <= '9';
	const take = char => text[at] === char && ++at > 0;
	/** `*` or `*2$`: the argument it takes, else ''. */
	const star = () => {
		if (!take('*')) {
			run(digit);
			return '';
		}
		const from = at;
		const position = run(digit);
		if (position && take('$')) {
			return position;
		}
		at = from;
		return String(next++);
	};
	for (let start = text.indexOf('%'); start >= 0; start = text.indexOf('%', at)) {
		at = start + 1;
		if (take('%')) {
			continue;
		}
		let position = run(digit);
		if (!position || !take('$')) {
			position = '';
			at = start + 1;
		}
		let name = '';
		if (take('(')) {
			name = run(char => char !== ')' && char !== '%');
			take(')');
		}
		const flags = run(char => FLAGS.includes(char));
		const before = next;
		const stars = [];
		const widthAt = at;
		stars.push(star());
		const width = at > widthAt;
		const precision = take('.');
		const precisionAt = at;
		if (precision) {
			stars.push(star());
		}
		const sized = at > precisionAt;
		const length = ['hh', 'll', 'h', 'l', 'L', 'z', 'j', 't', 'q'].find(item => text.startsWith(item, at)) ?? '';
		at += length.length;
		const type = text[at] ?? '';
		if (type && CONVERSION.includes(type)) {
			at++;
			found.push(...stars.filter(Boolean).map(item => `%${item}:*`));
			// Only true equivalents: %i and %D are %d, %lf is %f, %q is %ll.
			const conversion = type === 'i' || type === 'D' ? 'd' : type;
			const size = length === 'q' ? 'll' : length === 'l' && 'fFeEgGaA'.includes(type) ? '' : length;
			found.push(`%${name || position || next++}:${size}${conversion}`);
			continue;
		}
		next = before;
		// "50 % more" is text: spaces alone make no specification.
		const marked = position || name || width || sized || [...flags].some(flag => flag !== ' ');
		const letter = /[A-Za-z]/.test(type) && !flags;
		if (marked || letter) {
			found.push(text.slice(start, /[A-Za-z]/.test(type) ? at + 1 : at));
		}
	}
	return found;
}

/** Walks `{name}` and `{name, plural, one {…} other {…}}`; returns the argument names and the plural branches. */
function icu(text) {
	const names = new Set();
	const plurals = [];
	const stack = [];
	for (let at = 0; at < text.length; at++) {
		const char = text[at];
		if (char === '}') {
			stack.pop();
		} else if (char === '{') {
			const top = stack[stack.length - 1];
			if (top?.branches) {
				const before = /(=\d{1,9}|[a-z]{1,20})[ \t\r\n]{0,20}$/.exec(text.slice(Math.max(0, at - 48), at));
				if (before) {
					top.branches.add(before[1]);
				}
				stack.push({});
				continue;
			}
			const head = /^[ \t\r\n]{0,20}([\w.]{1,80})[ \t\r\n]{0,20}(?:\}|,[ \t\r\n]{0,20}(\w{1,20}))/.exec(text.slice(at + 1, at + 160));
			if (!head) {
				stack.push({});
				continue;
			}
			names.add(head[1]);
			const kind = head[2];
			if (kind === 'plural' || kind === 'select' || kind === 'selectordinal') {
				const frame = { branches: new Set() };
				if (kind === 'plural') {
					plurals.push(frame.branches);
				}
				stack.push(frame);
				at += head[0].length;
			} else {
				stack.push({});
			}
		}
	}
	return { names, plurals };
}

/** syntax: i18next, icu, ruby or printf. */
function placeholders(text, syntax) {
	const found = new Set();
	if (syntax === 'i18next') {
		interpolations(text).forEach(token => found.add(token));
	} else if (syntax === 'ruby') {
		for (const match of text.matchAll(/%\{([\w.]{1,80})\}/g)) {
			found.add(`%{${match[1]}}`);
		}
	} else if (syntax === 'icu') {
		for (const name of icu(text).names) {
			found.add(`{${name}}`);
		}
	} else {
		printf(text).forEach(token => found.add(token));
		for (const name of icu(text).names) {
			found.add(`{${name}}`);
		}
	}
	return found;
}

const shown = token => token.replace(/^%(\d+):([^:]+)$/, '%$1$$$2').replace(/^%([^:{%]+):([^:]+)$/, '%($1)$2');

const union = (entry, syntax) => {
	const all = new Set();
	for (const text of entry.forms ? Object.values(entry.forms) : [entry.value]) {
		for (const token of placeholders(text, syntax)) {
			all.add(token);
		}
	}
	return all;
};

/** Differences of a translation from its source, as one sentence part, or ''. */
function differences(source, target, syntax) {
	const wanted = union(source, syntax);
	const got = union(target, syntax);
	// A plural form may leave the number out ("one file").
	if (source.forms || target.forms) {
		for (const token of wanted) {
			if (COUNT.test(token)) {
				got.add(token);
			}
		}
	}
	const lost = [...wanted].filter(token => !got.has(token)).map(shown);
	const added = [...got].filter(token => !wanted.has(token)).map(shown);
	return [lost.length ? `missing ${lost.join(', ')}` : '', added.length ? `unexpected ${added.join(', ')}` : ''].filter(Boolean).join('; ');
}

/** Required plural categories the entry lacks in its locale. */
function lacking(entry, locale, syntax) {
	const needed = required(locale);
	if (entry.forms) {
		return needed.filter(category => !entry.forms[category]);
	}
	if (syntax !== 'icu' && syntax !== 'printf') {
		return [];
	}
	const missing = new Set();
	for (const branches of icu(entry.value).plurals) {
		for (const category of needed) {
			if (!branches.has(category) && !(category === 'one' && branches.has('=1')) && !(category === 'zero' && branches.has('=0'))) {
				missing.add(category);
			}
		}
	}
	return CATEGORIES.filter(category => missing.has(category));
}

module.exports = { icu, placeholders, differences, lacking, shown, union };
