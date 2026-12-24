'use strict';
// Keys named by source code. Every pattern is linear; a key that is built at run time is a prefix or unknown.
const CODE = /\.(?:[cm]?[jt]sx?|vue|svelte|astro|rb|erb|haml|slim|php|py|dart|kt|java|swift|m|mm|c|cpp|xml|html)$/;
const PATTERN = '**/*.{js,cjs,mjs,ts,cts,mts,jsx,tsx,vue,svelte,astro,rb,erb,haml,slim,php,py,dart,kt,java,swift,m,mm,c,cpp,xml,html}';

const JS = ['json', 'yaml'];
const call = String.raw`[ \t\r\n]{0,40}(?:(["'\x60])((?:(?!\1)[^\\\r\n]|\\.){0,300})\1|([^\s)"'\x60]))`;
// [kinds, pattern]; groups: quote, literal, else the first character of an expression.
const CALLS = [
	[JS, new RegExp(String.raw`(?<![\w.$])(?:(?:i18n|i18next|I18n)\.|this\.)?(?:\$tc?|t|tc)\(` + call, 'g'), /\.(?:[cm]?[jt]sx?|vue|svelte|astro|rb|erb|haml|slim)$/],
	[JS, new RegExp(String.raw`(?<![\w])(?:formatMessage|defineMessage)\(\s{0,40}\{[^{}]{0,200}?\bid\s{0,8}:` + call, 'g'), /\.(?:[cm]?[jt]sx?)$/],
	[JS, new RegExp(String.raw`<(?:FormattedMessage|Trans)\b[^<>]{0,300}?\b(?:id|i18nKey)=\{?` + call, 'g'), /\.[jt]sx$|\.js$/],
	[JS, new RegExp(String.raw`(?<![\w])(?:v-t=|<i18n-t[^<>]{0,200}?keypath=)"'?` + String.raw`(?:(["'\x60])?((?:[\w.-]){1,200}))`, 'g'), /\.vue$/],
	[['po'], new RegExp(String.raw`(?<![\w.$])(?:_|gettext|ngettext|N_|__)\(` + call, 'g'), /./],
	[['strings', 'xcstrings'], new RegExp(String.raw`(?:NSLocalizedString\(@?|String\(localized:|LocalizedStringKey\(|LocalizedStringResource\()` + call, 'g'), /\.(?:swift|m|mm)$/],
	[['strings', 'xcstrings'], new RegExp(String.raw`(?<![\w.])(?:Text|Button|Label|Toggle|TextField|navigationTitle)\(` + String.raw`[ \t]{0,8}(")((?:[^"\\\r\n]){0,300})"`, 'g'), /\.swift$/, 'optional'],
];
// Keys that are identifiers of generated accessors.
const NAMES = [
	[['android'], /\bR\.(?:string|plurals)\.(\w{1,200})/g, /\.(?:kt|java)$/],
	[['android'], /@(?:string|plurals)\/([\w.]{1,200})/g, /\.xml$/],
	[['arb'], /(?:AppLocalizations\.of\([\w ]{1,40}\)[!?]?|\bS\.of\([\w ]{1,40}\)|\bS\.current|\bl10n|\bcontext\.l10n|\bloc|\bstrings)\.([a-z]\w{0,200})/g, /\.dart$/],
];

const unescape = value => value.replace(/\\(.)/g, '$1');

/** A copy of a slice: the slice itself keeps the whole text it was cut from in memory. */
const own = slice => Buffer.from(slice).toString();

/** `offset => [line, column]` in `text`. */
function positions(text) {
	const starts = [0];
	for (let at = text.indexOf('\n'); at >= 0; at = text.indexOf('\n', at + 1)) {
		starts.push(at + 1);
	}
	return offset => {
		let low = 0;
		let high = starts.length - 1;
		while (low < high) {
			const middle = (low + high + 1) >> 1;
			if (starts[middle] <= offset) {
				low = middle;
			} else {
				high = middle - 1;
			}
		}
		return [low, offset - starts[low]];
	};
}

/** { uses: [{key, kinds, offset, length, optional}], prefixes: [{prefix, kinds}], unknown: Set of kinds, literals, partial } */
function scan(file, text) {
	const uses = [];
	const prefixes = [];
	const unknown = new Set();
	if (!CODE.test(file)) {
		return { uses, prefixes, unknown, literals: [], partial: false };
	}
	for (const [kinds, pattern, files, optional] of CALLS) {
		if (!files.test(file)) {
			continue;
		}
		for (const match of text.matchAll(pattern)) {
			const [whole, quote, literal, expression] = match;
			if (literal === undefined) {
				if (expression && !optional) {
					kinds.forEach(kind => unknown.add(kind));
				}
				continue;
			}
			const offset = match.index + whole.length - literal.length - (quote ? 1 : 0);
			const interpolation = quote === '`' ? literal.indexOf('${') : /\.(?:rb|erb|haml|slim)$/.test(file) && quote === '"' ? literal.indexOf('#{') : /\.swift$/.test(file) ? literal.indexOf('\\(') : -1;
			const joined = /^[ \t]{0,8}(?:\+|<<)/.test(text.slice(match.index + whole.length, match.index + whole.length + 10));
			if (interpolation >= 0 || joined) {
				const prefix = unescape(interpolation >= 0 ? literal.slice(0, interpolation) : literal);
				if (prefix) {
					prefixes.push({ prefix, kinds });
				} else {
					kinds.forEach(kind => unknown.add(kind));
				}
			} else if (literal) {
				uses.push({ key: unescape(literal), kinds, offset, length: literal.length, optional: optional === 'optional' });
			}
		}
	}
	for (const [kinds, pattern, files] of NAMES) {
		if (files.test(file)) {
			for (const match of text.matchAll(pattern)) {
				uses.push({ key: match[1], kinds, offset: match.index + match[0].length - match[1].length, length: match[1].length, optional: kinds[0] === 'arb' });
			}
		}
	}
	// A key held in data (labelKey: 'a.b') counts as used.
	const literals = [];
	for (const match of text.matchAll(/(["'`])([\w:-]{1,60}(?:\.[\w-]{1,60}){1,12})\1/g)) {
		literals.push(match[2]);
	}
	return { uses, prefixes, unknown, literals, partial: /\b(?:keyPrefix|useI18n\(\{[^}]{0,100}useScope)\b/.test(text) || /\bt\(\s{0,8}["']\./.test(text) };
}

/** What stays in memory of a file's scan: the places of its uses instead of its text. */
function summary(file, text) {
	const { uses, prefixes, unknown, literals, partial } = scan(file, text);
	const position = uses.length ? positions(text) : undefined;
	return {
		uses: uses.map(use => {
			const [line, column] = position(use.offset);
			return { ...use, key: own(use.key), line, column };
		}),
		prefixes: prefixes.map(item => ({ ...item, prefix: own(item.prefix) })),
		unknown,
		literals: [...new Set(literals)].map(own),
		partial,
	};
}

module.exports = { scan, CODE, PATTERN, summary };
