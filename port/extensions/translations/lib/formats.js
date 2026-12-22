'use strict';
// Each format: read the entries with their places, and add translations without touching other bytes.
const json = require('./json');
const { CATEGORIES, required, forms, isLocaleName } = require('./plural');

function lines(text) {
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
		return low;
	};
}

const PLURAL_SUFFIX = new RegExp(`^(.+)_(${CATEGORIES.join('|')})$`);
const splice = (text, from, to, added) => text.slice(0, from) + added + text.slice(to);
const eolOf = text => text.includes('\r\n') ? '\r\n' : '\n';
const lineStart = (text, offset) => text.lastIndexOf('\n', offset - 1) + 1;
const lineEnd = (text, offset) => {
	const at = text.indexOf('\n', offset);
	return at < 0 ? text.length : at + 1;
};

/** Folds `key_one`/`key_other` (and Rails `key.one`) siblings into one plural entry. */
function foldPlurals(entries, pattern) {
	const bases = new Set();
	for (const entry of entries) {
		const match = pattern.exec(entry.key);
		if (match && match[2] === 'other') {
			bases.add(match[1]);
		}
	}
	const out = [];
	const folded = new Map();
	for (const entry of entries) {
		const match = pattern.exec(entry.key);
		if (!match || !bases.has(match[1])) {
			out.push(entry);
			continue;
		}
		let plural = folded.get(match[1]);
		if (!plural) {
			folded.set(match[1], plural = { ...entry, key: match[1], value: '', forms: forms([]) });
			out.push(plural);
		}
		plural.forms[match[2]] = entry.value;
		if (match[2] === 'other') {
			plural.value = entry.value;
		}
	}
	return out;
}

// --- JSON and ARB

function readJson(text, options) {
	const root = json.parse(text);
	const line = lines(text);
	const entries = [];
	const duplicates = [];
	const arb = options.kind === 'arb';
	const walk = (node, prefix) => {
		const seen = new Set();
		for (const item of node.members) {
			const key = node.type === 'array' ? `${prefix}${seen.size}` : prefix + item.key;
			if (seen.has(item.key ?? key)) {
				duplicates.push({ key, line: line(item.start) });
			}
			seen.add(item.key ?? key);
			if (arb && !prefix && item.key.startsWith('@')) {
				continue;
			}
			// react-intl extraction: { id: { defaultMessage, description } }
			const message = options.flavor === 'react-intl' && json.member(item.value, 'defaultMessage');
			if (message) {
				entries.push({ key, value: String(message.value.value), line: line(item.start), description: json.member(item.value, 'description')?.value.value });
			} else if (item.value.type === 'string') {
				const entry = { key, value: item.value.value, line: line(item.start) };
				if (arb) {
					const meta = json.member(root, `@${item.key}`)?.value;
					entry.description = json.member(meta, 'description')?.value.value;
					entry.maxLength = json.member(meta, 'maxLength')?.value.value;
				}
				entries.push(entry);
			} else if (item.value.members && entries.length < 100_000) {
				walk(item.value, `${key}.`);
			}
		}
	};
	if (root.type !== 'object') {
		return { entries, duplicates };
	}
	walk(root, '');
	return { entries: options.flavor === 'i18next' ? foldPlurals(entries, PLURAL_SUFFIX) : entries, duplicates };
}

/** The dotted key as a path into the tree, following the objects that are there. */
function locate(root, key, nested) {
	let node = root;
	let rest = key;
	for (;;) {
		const found = node.members.find(item => item.value.type === 'object' && rest.startsWith(`${item.key}.`));
		if (!found) {
			break;
		}
		node = found.value;
		rest = rest.slice(found.key.length + 1);
	}
	return { node, path: nested ? rest.split('.') : [rest], prefix: key.slice(0, key.length - rest.length) };
}

const isNested = root => root.members.some(item => item.value.type === 'object' && !item.key.startsWith('@'));

function writeJson(text, change, options) {
	const root = json.parse(text || '{}');
	text ||= '{}';
	const names = change.forms && options.flavor === 'i18next'
		? CATEGORIES.filter(category => change.forms[category]).map(category => [`${change.key}_${category}`, change.forms[category]])
		: [[change.key, change.value ?? change.forms.other]];
	// A file with no nesting of its own follows the source file, unless it spells paths as flat keys.
	const nested = isNested(root) || (change.nested === true && !root.members.some(item => item.key.includes('.')));
	let out = text;
	const added = [];
	for (const [key, value] of names) {
		const tree = added.length ? json.parse(out) : root;
		const { node, path, prefix } = locate(tree, key, nested);
		const existing = json.member(node, path.join('.'));
		if (existing) {
			const target = json.member(existing.value, 'defaultMessage')?.value ?? existing.value;
			out = splice(out, target.start, target.end, JSON.stringify(value));
			continue;
		}
		const sibling = names => names.filter(name => name.startsWith(prefix)).map(name => name.slice(prefix.length).split('.')[0]);
		let made = value;
		for (let index = path.length - 1; index > 0; index--) {
			made = { [path[index]]: made };
		}
		// A plural neighbour is in the file as its suffixed keys.
		const spelled = (names, categories) => options.flavor === 'i18next' ? names.flatMap(name => [name, ...categories.map(category => `${name}_${category}`)]) : names;
		out = json.insert(out, node, path[0], made, [...added.map(name => name.slice(prefix.length)).reverse(), ...spelled(sibling(change.after ?? []), [...CATEGORIES].reverse())], spelled(sibling(change.before ?? []), CATEGORIES));
		added.push(key);
	}
	return out;
}

// --- Xcode string catalogs

function readXcstrings(text) {
	const root = json.parse(text);
	const line = lines(text);
	const declared = json.member(root, 'sourceLanguage')?.value.value;
	const source = isLocaleName(declared) ? declared : 'en';
	const strings = json.member(root, 'strings')?.value;
	const entries = [];
	const duplicates = [];
	const locales = new Set([source]);
	const seen = new Set();
	for (const item of strings?.members ?? []) {
		if (seen.has(item.key)) {
			duplicates.push({ key: item.key, line: line(item.start) });
		}
		seen.add(item.key);
		if (json.member(item.value, 'shouldTranslate')?.value.value === false || json.member(item.value, 'extractionState')?.value.value === 'stale') {
			continue;
		}
		const description = json.member(item.value, 'comment')?.value.value;
		let hasSource = false;
		for (const localization of json.member(item.value, 'localizations')?.value.members ?? []) {
			const locale = localization.key;
			if (!isLocaleName(locale)) {
				continue;
			}
			locales.add(locale);
			const entry = { key: item.key, locale, line: line(localization.start), description };
			const unit = json.member(localization.value, 'stringUnit')?.value;
			const plural = json.member(json.member(localization.value, 'variations')?.value, 'plural')?.value;
			if (unit) {
				entry.value = String(json.member(unit, 'value')?.value.value ?? '');
			} else if (plural) {
				entry.forms = forms(plural.members.map(form => [form.key, String(json.member(json.member(form.value, 'stringUnit')?.value, 'value')?.value.value ?? '')]));
				entry.value = entry.forms.other ?? '';
			} else {
				continue;
			}
			hasSource ||= locale === source;
			entries.push(entry);
		}
		if (!hasSource) {
			entries.push({ key: item.key, locale: source, line: line(item.start), value: item.key, description });
		}
	}
	return { entries, duplicates, locales: [...locales], source };
}

function writeXcstrings(text, change) {
	const unit = value => ({ stringUnit: { state: 'translated', value } });
	const made = change.forms
		? { variations: { plural: Object.fromEntries(CATEGORIES.filter(category => change.forms[category]).map(category => [category, unit(change.forms[category])])) } }
		: unit(change.value);
	let strings = json.member(json.parse(text), 'strings').value;
	let item = json.member(strings, change.key);
	if (!item) {
		const keys = strings.members.map(member => member.key);
		return json.insert(text, strings, change.key, { localizations: { [change.locale]: made } },
			keys.filter(key => key < change.key).reverse(), keys.filter(key => key > change.key));
	}
	const localizations = json.member(item.value, 'localizations');
	if (!localizations) {
		return json.insert(text, item.value, 'localizations', { [change.locale]: made });
	}
	const present = json.member(localizations.value, change.locale);
	if (present) {
		const format = json.style(text);
		const indent = /^[ \t]*/.exec(text.slice(lineStart(text, present.start)))[0];
		return splice(text, present.value.start, present.value.end, json.serialize(made, format, indent));
	}
	const names = localizations.value.members.map(member => member.key);
	return json.insert(text, localizations.value, change.locale, made,
		names.filter(name => name < change.locale).sort().reverse(), names.filter(name => name > change.locale).sort());
}

// --- Android

const unxml = value => value.replace(/&(lt|gt|amp|quot|apos|#\d{1,7});/g, (_, name) => ({ lt: '<', gt: '>', amp: '&', quot: '"', apos: '\'' })[name] ?? String.fromCodePoint(Math.min(Number(name.slice(1)), 0x10ffff)));
const unandroid = value => unxml(value.startsWith('<![CDATA[') ? value.slice(9, -3) : value).replace(/^"([\s\S]*)"$/, '$1').replace(/\\(['"\\n@?])/g, (_, char) => char === 'n' ? '\n' : char);
const toAndroid = value => value.replace(/\\/g, '\\\\').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/['"]/g, '\\$&').replace(/\n/g, '\\n').replace(/^[@?]/, '\\$&');

/** Every <string> and <plurals> outside comments, by indexOf so that no input backtracks. */
function androidElements(text) {
	const out = [];
	const open = /<!--|<(string|plurals)[ \t\r\n]/g;
	for (let match; (match = open.exec(text));) {
		if (match[0] === '<!--') {
			const end = text.indexOf('-->', match.index);
			open.lastIndex = end < 0 ? text.length : end + 3;
			continue;
		}
		const tagEnd = text.indexOf('>', match.index);
		if (tagEnd < 0) {
			break;
		}
		const tag = text.slice(match.index, tagEnd + 1);
		const empty = tag.endsWith('/>');
		const close = empty ? tagEnd + 1 : text.indexOf(`</${match[1]}>`, tagEnd);
		if (close < 0) {
			break;
		}
		const end = empty ? tagEnd + 1 : close + match[1].length + 3;
		const name = /[ \t\r\n]name="([^"]{0,200})"/.exec(tag)?.[1];
		if (name) {
			out.push({ type: match[1], key: name, start: match.index, end, bodyStart: tagEnd + 1, bodyEnd: empty ? tagEnd + 1 : close, empty, translatable: !tag.includes('translatable="false"') });
		}
		open.lastIndex = end;
	}
	return out;
}

function readAndroid(text) {
	const line = lines(text);
	const entries = [];
	const duplicates = [];
	const seen = new Set();
	for (const element of androidElements(text)) {
		if (seen.has(element.key)) {
			duplicates.push({ key: element.key, line: line(element.start) });
		}
		seen.add(element.key);
		if (!element.translatable) {
			continue;
		}
		const body = text.slice(element.bodyStart, element.bodyEnd);
		const entry = { key: element.key, line: line(element.start), value: '' };
		if (element.type === 'plurals') {
			entry.forms = forms([]);
			for (const item of body.split('</item>')) {
				const at = item.indexOf('<item ');
				const tagEnd = at < 0 ? -1 : item.indexOf('>', at);
				const quantity = tagEnd < 0 ? undefined : /quantity="(\w{1,8})"/.exec(item.slice(at, tagEnd))?.[1];
				if (CATEGORIES.includes(quantity)) {
					entry.forms[quantity] = unandroid(item.slice(tagEnd + 1));
				}
			}
			entry.value = entry.forms.other ?? '';
		} else {
			entry.value = unandroid(body);
		}
		entries.push(entry);
	}
	return { entries, duplicates };
}

function writeAndroid(text, change) {
	const eol = eolOf(text);
	text ||= `<?xml version="1.0" encoding="utf-8"?>${eol}<resources>${eol}</resources>${eol}`;
	const elements = androidElements(text);
	const indent = elements.length ? /^[ \t]*/.exec(text.slice(lineStart(text, elements[0].start), elements[0].start))[0] : '    ';
	const make = indent => change.forms
		? `<plurals name="${change.key}">${eol}${CATEGORIES.filter(category => change.forms[category]).map(category => `${indent}${indent}<item quantity="${category}">${toAndroid(change.forms[category])}</item>${eol}`).join('')}${indent}</plurals>`
		: `<string name="${change.key}">${toAndroid(change.value)}</string>`;
	const present = elements.find(element => element.key === change.key);
	if (present) {
		return change.forms || present.empty
			? splice(text, present.start, present.end, make(indent))
			: splice(text, present.bodyStart, present.bodyEnd, toAndroid(change.value));
	}
	const find = names => (names ?? []).map(name => elements.find(element => element.key === name)).find(Boolean);
	const previous = find(change.after);
	if (previous) {
		return splice(text, previous.end, previous.end, `${eol}${indent}${make(indent)}`);
	}
	const next = find(change.before);
	const at = next ? lineStart(text, next.start) : text.lastIndexOf('</resources>');
	if (at < 0) {
		throw new SyntaxError('No </resources> in the file');
	}
	return splice(text, at, at, `${indent}${make(indent)}${eol}`);
}

// --- Apple .strings

const unquote = value => value.replace(/\\(U[0-9a-fA-F]{4}|[\s\S])/g, (_, char) => char.length > 1 ? String.fromCharCode(parseInt(char.slice(1), 16)) : ({ n: '\n', t: '\t', r: '\r' })[char] ?? char);
const quote = value => `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n')}"`;

function stringsPairs(text) {
	const out = [];
	let at = 0;
	let comment;
	const skip = () => {
		for (;;) {
			while (/\s/.test(text[at] ?? '')) {
				at++;
			}
			if (text.startsWith('/*', at)) {
				const end = text.indexOf('*/', at + 2);
				comment = text.slice(at + 2, end < 0 ? text.length : end).trim();
				at = end < 0 ? text.length : end + 2;
			} else if (text.startsWith('//', at)) {
				at = lineEnd(text, at);
			} else {
				return;
			}
		}
	};
	const string = () => {
		if (text[at] !== '"') {
			const match = /[\w.$-]{1,500}/y;
			match.lastIndex = at;
			const found = match.exec(text);
			at += found ? found[0].length : 0;
			return found?.[0];
		}
		const start = ++at;
		while (at < text.length && text[at] !== '"') {
			at += text[at] === '\\' ? 2 : 1;
		}
		return unquote(text.slice(start, at++));
	};
	for (;;) {
		comment = undefined;
		skip();
		if (at >= text.length) {
			return out;
		}
		const start = at;
		const note = comment;
		const key = string();
		skip();
		if (key === undefined || text[at] !== '=') {
			at = lineEnd(text, start);
			continue;
		}
		at++;
		skip();
		const valueStart = at;
		const value = string();
		const valueEnd = at;
		skip();
		if (text[at] === ';') {
			at++;
		}
		out.push({ key, value: value ?? '', start, valueStart, valueEnd, end: at, description: note });
	}
}

function readStrings(text) {
	const line = lines(text);
	const duplicates = [];
	const seen = new Set();
	const entries = stringsPairs(text).map(pair => {
		if (seen.has(pair.key)) {
			duplicates.push({ key: pair.key, line: line(pair.start) });
		}
		seen.add(pair.key);
		return { key: pair.key, value: pair.value, line: line(pair.start), description: pair.description };
	});
	return { entries, duplicates };
}

function writeStrings(text, change) {
	const pairs = stringsPairs(text);
	const present = pairs.findLast(pair => pair.key === change.key);
	const value = change.value ?? change.forms.other;
	if (present) {
		return splice(text, present.valueStart, present.valueEnd, quote(value));
	}
	const eol = eolOf(text);
	const made = `${quote(change.key)} = ${quote(value)};`;
	const find = names => (names ?? []).map(name => pairs.find(pair => pair.key === name)).find(Boolean);
	const previous = find(change.after);
	if (previous) {
		return splice(text, previous.end, previous.end, `${eol}${made}`);
	}
	return `${text}${text && !text.endsWith('\n') ? eol : ''}${made}${eol}`;
}

// --- gettext

const CONTEXT = '\u0004';

function poBlocks(text) {
	const blocks = [];
	let block;
	let field;
	for (let at = 0; at < text.length;) {
		const end = lineEnd(text, at);
		const raw = text.slice(at, end).trim();
		const match = /^(msgctxt|msgid_plural|msgid|msgstr(?:\[\d{1,2}\])?)[ \t]{1,8}(".*")$/.exec(raw);
		if (!raw) {
			block = undefined;
		} else if (!raw.startsWith('#~')) {
			if (!block || (match && /^msg(id|ctxt)$/.test(match[1]) && Object.keys(block.fields).some(name => name.startsWith('msgstr')))) {
				blocks.push(block = { start: at, fields: {}, places: {}, comments: [], fuzzy: false });
			}
			if (match) {
				field = match[1];
				block.fields[field] = unquote(match[2].slice(1, -1));
				block.places[field] = { start: at, end };
				block.keyStart ??= at;
			} else if (raw.startsWith('"') && field) {
				block.fields[field] += unquote(raw.slice(1, -1));
				block.places[field].end = end;
			} else if (raw.startsWith('#,') && raw.includes('fuzzy')) {
				block.fuzzy = true;
			} else if (raw.startsWith('#.')) {
				block.comments.push(raw.slice(2).trim());
			}
			block.end = end;
		}
		at = end;
	}
	return blocks.filter(item => item.fields.msgid !== undefined);
}

const poKey = fields => fields.msgctxt === undefined ? fields.msgid : `${fields.msgctxt}${CONTEXT}${fields.msgid}`;

function poPlurals(blocks) {
	return Number(/nplurals=(\d{1,2})/.exec(blocks.find(block => block.fields.msgid === '')?.fields.msgstr ?? '')?.[1]) || undefined;
}

/** `msgstr[n]` follows the order of the categories, which holds for the languages of the table. */
function poCategories(locale, count) {
	const all = required(locale);
	if (!count || all.length === count) {
		return all;
	}
	const integers = all.filter(category => category !== 'other');
	return integers.length === count ? integers : count === 1 ? ['other'] : [...CATEGORIES.slice(1, count), 'other'];
}

function readPo(text, options) {
	const blocks = poBlocks(text);
	const line = lines(text);
	const count = poPlurals(blocks);
	const entries = [];
	const sources = [];
	const duplicates = [];
	const seen = new Set();
	for (const block of blocks) {
		const { fields } = block;
		if (fields.msgid === '' && fields.msgctxt === undefined) {
			continue;
		}
		const key = poKey(fields);
		if (seen.has(key)) {
			duplicates.push({ key: fields.msgid, line: line(block.keyStart) });
		}
		seen.add(key);
		const description = block.comments.join(' ') || undefined;
		const entry = { key, line: line(block.keyStart), description, value: '' };
		const source = { key, line: entry.line, description, value: fields.msgid };
		if (fields.msgid_plural !== undefined) {
			source.forms = forms([['one', fields.msgid], ['other', fields.msgid_plural]]);
			source.value = fields.msgid_plural;
			entry.forms = forms([]);
			const categories = poCategories(options.locale, count);
			categories.forEach((category, index) => {
				const value = fields[`msgstr[${index}]`];
				if (value) {
					entry.forms[category] = value;
				}
			});
			// gettext has no form for decimals in Slavic languages: the last one stands for it.
			if (!categories.includes('other') && categories.every(category => entry.forms[category])) {
				entry.forms.other = entry.forms[categories.at(-1)];
			}
			entry.value = entry.forms.other ?? Object.values(entry.forms).at(-1) ?? '';
			if (!Object.keys(entry.forms).length) {
				delete entry.forms;
			}
		} else {
			entry.value = fields.msgstr ?? '';
		}
		sources.push(source);
		// A fuzzy translation is not used at run time.
		entries.push(block.fuzzy ? { ...entry, value: '', forms: undefined } : entry);
	}
	return { entries, sources, duplicates };
}

function writePo(text, change) {
	const blocks = poBlocks(text);
	const eol = eolOf(text);
	const block = blocks.find(item => poKey(item.fields) === change.key);
	const wrap = value => JSON.stringify(value);
	const categories = poCategories(change.locale, poPlurals(blocks));
	const strings = change.forms
		? categories.map((category, index) => `msgstr[${index}] ${wrap(change.forms[category] ?? change.forms.other)}${eol}`).join('')
		: `msgstr ${wrap(change.value)}${eol}`;
	if (!block) {
		const [first, second] = change.key.split(CONTEXT);
		const head = `${second === undefined ? '' : `msgctxt ${wrap(first)}${eol}`}msgid ${wrap(second ?? first)}${eol}${change.forms ? `msgid_plural ${wrap(change.sourceForms?.other ?? second ?? first)}${eol}` : ''}`;
		return `${text}${text && !text.endsWith(eol + eol) ? eol : ''}${head}${strings}`;
	}
	const places = Object.entries(block.places).filter(([name]) => name.startsWith('msgstr')).map(([, place]) => place);
	const from = places.length ? places[0].start : block.end;
	const to = places.length ? places.at(-1).end : block.end;
	let out = splice(text, from, to, to === text.length && !text.endsWith('\n') ? strings.slice(0, -eol.length) : strings);
	if (block.fuzzy) {
		const head = out.slice(block.start, from).replace(/^#,[^\n]*\n/m, flags => {
			const rest = flags.trim().slice(2).split(',').map(flag => flag.trim()).filter(flag => flag !== 'fuzzy');
			return rest.length ? `#, ${rest.join(', ')}${eol}` : '';
		});
		out = splice(out, block.start, from, head);
	}
	return out;
}

// --- Rails and other YAML: block mappings of scalars only.

function yamlScalar(raw) {
	if (raw.startsWith('"')) {
		const end = /^"(?:[^"\\]|\\.)*"/.exec(raw)?.[0];
		return end ? unquote(end.slice(1, -1)) : raw;
	}
	if (raw.startsWith('\'')) {
		return raw.slice(1, raw.lastIndexOf('\'')).replace(/''/g, '\'');
	}
	const comment = raw.indexOf(' #');
	return (comment < 0 ? raw : raw.slice(0, comment)).trim();
}

function yamlNodes(text) {
	const nodes = [];
	const stack = [];
	let block;
	for (let at = 0; at < text.length;) {
		const end = lineEnd(text, at);
		const line = text.slice(at, end).replace(/\r?\n$/, '');
		const indent = line.length - line.trimStart().length;
		if (block && (!line.trim() || indent > block.indent)) {
			block.value += `${block.value ? '\n' : ''}${line.trim()}`;
			if (line.trim()) {
				block.end = end;
			}
			at = end;
			continue;
		}
		block = undefined;
		const match = /^(?:"((?:[^"\\]|\\.)*)"|'([^']*)'|([^\s:#'"-][^:]*)):(?:[ \t]+(.*))?$/.exec(line.trim());
		if (match) {
			while (stack.length && stack.at(-1).indent >= indent) {
				stack.pop();
			}
			const name = match[1] ?? match[2] ?? match[3];
			const raw = (match[4] ?? '').trim();
			const node = { name, path: [...stack.map(item => item.name), name], indent, start: at, end, raw, rawStart: at + line.length - raw.length };
			nodes.push(node);
			stack.push(node);
			for (const parent of stack) {
				parent.end = end;
			}
			if (/^[|>][-+]?\d?$/.test(raw)) {
				block = node;
				node.value = '';
			} else if (raw && !raw.startsWith('#') && !raw.startsWith('&') && !raw.startsWith('*')) {
				node.value = yamlScalar(raw);
			}
		}
		at = end;
	}
	return nodes;
}

function readYaml(text, options) {
	const line = lines(text);
	const entries = [];
	const duplicates = [];
	const seen = new Set();
	for (const node of yamlNodes(text)) {
		// Rails files have the locale as their root key.
		const path = node.path[0].replace('_', '-') === options.locale ? node.path.slice(1) : node.path;
		if (!path.length) {
			continue;
		}
		const key = path.join('.');
		if (seen.has(key)) {
			duplicates.push({ key, line: line(node.start) });
		}
		seen.add(key);
		if (node.value !== undefined) {
			entries.push({ key, value: node.value, line: line(node.start) });
		}
	}
	return { entries: foldPlurals(entries, new RegExp(`^(.+)\\.(${CATEGORIES.join('|')})$`)), duplicates };
}

function writeYaml(text, change) {
	const eol = eolOf(text);
	const names = change.forms
		? CATEGORIES.filter(category => change.forms[category]).map(category => [`${change.key}.${category}`, change.forms[category]])
		: [[change.key, change.value]];
	let out = text;
	for (const [key, value] of names) {
		const nodes = yamlNodes(out);
		const rooted = !out.trim() || nodes.some(node => !node.indent && node.name.replace('_', '-') === change.locale);
		const path = [...(rooted ? [nodes.find(node => !node.indent)?.name ?? change.locale] : []), ...key.split('.')];
		const same = (node, length) => node.path.length === length && node.path.every((name, index) => name === path[index]);
		const present = nodes.find(node => same(node, path.length));
		const quoted = JSON.stringify(value);
		if (present) {
			out = splice(out, present.rawStart, lineStart(out, present.end - 1) + out.slice(lineStart(out, present.end - 1), present.end).replace(/\r?\n$/, '').length, present.raw ? quoted : ` ${quoted}`);
			continue;
		}
		let depth = path.length - 1;
		let parent;
		while (depth > 0 && !(parent = nodes.find(node => same(node, depth)))) {
			depth--;
		}
		const unit = nodes.find(node => node.indent)?.indent ?? 2;
		const indent = parent ? parent.indent + unit : 0;
		const made = path.slice(depth).map((name, index) => `${' '.repeat(indent + index * unit)}${/^[\w.-]+$/.test(name) ? name : JSON.stringify(name)}:${index === path.length - depth - 1 ? ` ${quoted}` : ''}${eol}`).join('');
		const sibling = names => (names ?? []).map(name => nodes.find(node => node.path.join('.') === [...(rooted ? [path[0]] : []), name].join('.') && node.path.length === depth + 1)).find(Boolean);
		const previous = sibling(change.after);
		const at = previous?.end ?? parent?.end ?? out.length;
		out = splice(out, at, at, `${at && out[at - 1] !== '\n' ? eol : ''}${made}`);
	}
	return out;
}

const FORMATS = {
	json: [readJson, writeJson],
	arb: [readJson, writeJson],
	xcstrings: [readXcstrings, writeXcstrings],
	android: [readAndroid, writeAndroid],
	strings: [readStrings, writeStrings],
	po: [readPo, writePo],
	yaml: [readYaml, writeYaml],
};

const read = (text, options) => FORMATS[options.kind][0](text, options);

/** `changes`: [{ key, locale, value | forms, after, before }], applied in order. */
const write = (text, changes, options) => changes.reduce((out, change) => FORMATS[options.kind][1](out, change, options), text);

module.exports = { read, write, CONTEXT };
