'use strict';
// The string at the cursor, the key to suggest for it, and the call that replaces it.
const NOT_TEXT = new Set(['classname', 'class', 'id', 'key', 'href', 'src', 'type', 'name', 'style', 'rel', 'target', 'role', 'for', 'htmlfor', 'to', 'path', 'd', 'viewbox']);
const kindsOf = file => /\.(?:[cm]?[jt]sx?|vue|svelte|astro)$/.test(file) ? ['json', 'yaml']
	: /\.(?:rb|erb|haml|slim)$/.test(file) ? ['yaml']
		: /\.dart$/.test(file) ? ['arb']
			: /\.(?:kt|java)$|\/res\/.*\.xml$/.test(file) ? ['android']
				: /\.swift$/.test(file) ? ['xcstrings', 'strings'] : [];
const worded = text => /\p{L}{2}/u.test(text) && text.length <= 500;

/** { start, end, text, context } in this line: a quoted literal or the text of a JSX or template element. */
function stringAt(file, line, column) {
	if (/^\s{0,40}(?:import\b|export\b[^=]{0,200}\bfrom\b|\/\/)/.test(line) || line.length > 2000) {
		return undefined;
	}
	for (let at = 0; at < line.length; at++) {
		const quote = line[at];
		if (quote !== '"' && quote !== '\'' && quote !== '`') {
			continue;
		}
		let end = at + 1;
		while (end < line.length && line[end] !== quote) {
			end += line[end] === '\\' ? 2 : 1;
		}
		if (end >= line.length) {
			continue;
		}
		if (column >= at && column <= end + 1) {
			const text = line.slice(at + 1, end).replace(/\\(.)/g, (_, char) => char === 'n' ? '\n' : char);
			const before = line.slice(0, at).trimEnd();
			const attribute = /(?:^|\s)([\w-]{1,60})=$/.exec(before)?.[1];
			if (!worded(text) || (quote === '`' && text.includes('${')) || /(?:\$tc?|\bt|require|import|NSLocalizedString)\($|localized:$/.test(before) || (attribute && (NOT_TEXT.has(attribute.toLowerCase()) || attribute.startsWith('data-')))) {
				return undefined;
			}
			const markup = attribute && /\.(?:[jt]sx|vue|js|xml)$/.test(file) && /^\s{0,200}(?:<|[\w-]{1,60}[=\s]|$)|>/.test(before);
			return { start: at, end: end + 1, text, context: markup ? 'attribute' : 'code', attribute, before };
		}
		at = end;
	}
	if (!/\.(?:[jt]sx|js|vue|svelte)$/.test(file)) {
		return undefined;
	}
	const open = line.lastIndexOf('>', column - 1);
	const close = line.indexOf('<', column);
	const from = open >= 0 ? open + 1 : line.length - line.trimStart().length;
	const to = close >= 0 ? close : line.trimEnd().length;
	const raw = line.slice(from, to);
	const text = raw.trim();
	// Without a tag on the line, only words and punctuation count as element text.
	if (!worded(text) || /[{}<>=;()]/.test(text) || (open < 0 && close < 0 && !/^\p{Lu}[^"'`]*\s[^"'`]*$/u.test(text))) {
		return undefined;
	}
	const start = from + raw.indexOf(text);
	return { start, end: start + text.length, text, context: 'text' };
}

function suggest(file, text, catalog) {
	const words = value => value.replace(/([a-z\d])([A-Z])/g, '$1 $2').normalize('NFKD').toLowerCase().match(/[a-z0-9]+/g) ?? [];
	const keys = [...catalog.keys.keys()].slice(0, 200);
	const snake = catalog.kind === 'android' || keys.filter(key => key.includes('_')).length > keys.length / 3;
	const join = list => snake ? list.join('_') : list.map((word, index) => index ? word[0].toUpperCase() + word.slice(1) : word).join('');
	const stem = file.split('/').at(-1).replace(/\..*$/, '');
	const scope = join(words(stem === 'index' || stem === 'page' ? file.split('/').at(-2) ?? '' : stem)) || 'app';
	const name = join(words(text).slice(0, 4)) || 'text';
	const flat = catalog.kind === 'android' || catalog.kind === 'arb';
	const key = catalog.kind === 'arb' ? join([...words(stem), ...words(text).slice(0, 4)]) || 'text' : `${scope}${flat ? '_' : '.'}${name}`;
	let free = key;
	for (let n = 2; catalog.keys.has(free) && catalog.keys.get(free).get(catalog.source)?.value !== text; n++) {
		free = `${key}${n}`;
	}
	return free;
}

const validKey = (kind, key) => (kind === 'android' ? /^[a-z]\w{0,100}$/i : kind === 'arb' ? /^[a-z][a-zA-Z0-9_]{0,100}$/ : /^[\w-]{1,100}(?:\.[\w-]{1,100}){0,10}$/).test(key);

const literal = key => `'${JSON.stringify(key).slice(1, -1).replace(/'/g, '\\\'')}'`;

function replacement(file, found, key, catalog) {
	const call = name => `${name}(${literal(key)})`;
	const { context } = found;
	if (catalog.kind === 'android') {
		return file.endsWith('.xml') ? (context === 'attribute' ? `"@string/${key}"` : `@string/${key}`) : `getString(R.string.${key})`;
	}
	if (catalog.kind === 'arb') {
		return `AppLocalizations.of(context)!.${key}`;
	}
	if (catalog.kind === 'strings' || catalog.kind === 'xcstrings') {
		return /\b(?:Text|Button|Label|Toggle|TextField|navigationTitle)\($/.test(found.before ?? '') ? JSON.stringify(key) : `String(localized: ${JSON.stringify(key)})`;
	}
	if (/\.(?:erb|haml|slim)$/.test(file)) {
		return context === 'text' ? `<%= ${call('t')} %>` : call('t');
	}
	if (/\.vue$/.test(file)) {
		return context === 'text' ? `{{ ${call('$t')} }}` : context === 'attribute' ? `:${found.attribute}="${call('$t')}"` : call('t');
	}
	const value = catalog.flavor === 'react-intl' ? `intl.formatMessage({ id: ${literal(key)} })` : call('t');
	if (context === 'text') {
		return catalog.flavor === 'react-intl' ? `<FormattedMessage id={${literal(key)}} />` : `{${value}}`;
	}
	return context === 'attribute' ? `{${value}}` : value;
}

/** Whether a key can be written where it completes: `quote` is what opened the string, if any. */
function completable(key, kind, quote) {
	if (kind === 'android' || kind === 'arb') {
		return /^[A-Za-z_]\w*$/.test(key);
	}
	return !/["'`\\\r\n\u0004]/.test(key) && !(quote === '`' && key.includes('${'));
}

module.exports = { completable, stringAt, suggest, replacement, validKey, kindsOf };
