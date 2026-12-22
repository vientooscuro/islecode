'use strict';
// Placeholders and ICU plurals of a message.
const { CATEGORIES, required } = require('./plural');

// Position, name, width, precision, conversion; `*` and `*2$` take an argument of their own.
const PRINTF = /%(?:(\d{1,3})\$)?(?:\(([\w.]{1,80})\))?[-+ #0']{0,5}(\*(?:\d{1,3}\$)?|\d{1,4})?(?:\.(\*(?:\d{1,3}\$)?|\d{0,4}))?(?:hh|ll|[hlLzjtq])?([@dDiuoxXfFeEgGcCsSpaAn%])/g;
// Without the space flag, so that "50% more" stays text.
const ANY_CONVERSION = /%(?:\d{1,3}\$)?(?:\([\w.]{1,80}\))?[-+#0']{0,5}(?:\*(?:\d{1,3}\$)?|\d{1,4})?(?:\.(?:\*(?:\d{1,3}\$)?|\d{0,4}))?(?:hh|ll|[hlLzjtq])?([A-Za-z%])/g;
const KNOWN = /[@dDiuoxXfFeEgGcCsSpaAn%]/;
const COUNT = /^(?:\{\{-? ?count[,}]|%\{count\}|\{count\}|%1:d$)/;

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
		// The unescape mark and the format are part of the placeholder: losing either changes what is shown.
		for (const match of text.matchAll(/\{\{(-?)[ \t]{0,8}([\w.]{1,80})([^{}]{0,80})\}\}/g)) {
			found.add(`{{${match[1] && '- '}${match[2]}${match[3].replace(/\s+/g, '')}}}`);
		}
	} else if (syntax === 'ruby') {
		for (const match of text.matchAll(/%\{([\w.]{1,80})\}/g)) {
			found.add(`%{${match[1]}}`);
		}
	} else if (syntax === 'icu') {
		for (const name of icu(text).names) {
			found.add(`{${name}}`);
		}
	} else {
		let next = 1;
		for (const [, position, name, width, precision, type] of text.matchAll(PRINTF)) {
			if (type !== '%') {
				for (const star of [width, precision]) {
					if (star?.startsWith('*')) {
						found.add(`%${star.slice(1, -1) || next++}:*`);
					}
				}
				const at = name ?? position ?? String(next++);
				found.add(`%${at}:${type === 'i' || type === 'D' ? 'd' : type}`);
			}
		}
		for (const [, letter] of text.matchAll(ANY_CONVERSION)) {
			if (!KNOWN.test(letter)) {
				found.add(`%${letter}`);
			}
		}
		for (const name of icu(text).names) {
			found.add(`{${name}}`);
		}
	}
	return found;
}

const shown = token => token.replace(/^%(\d+):(.)$/, '%$1$$$2').replace(/^%([^:{]+):(.)$/, '%($1)$2');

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
