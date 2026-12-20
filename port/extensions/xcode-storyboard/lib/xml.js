'use strict';
// A lossless XML layer for Interface Builder documents: a parse that keeps the offset of every token, and edit helpers
// that return text ranges to replace, so a document is never re-serialized (a no-op is byte-identical).
// Element: { t: 'e', name, attrs: [{ n, raw, v, s, e, vs, ve }], kids, parent, s, e, oe, cs, self }
//   s..e the whole element, oe the end of the open tag, cs the start of the close tag (-1 for <a/>).
// Text { t: 't', s, e } (CDATA included), comment { t: 'c', s, e }, instruction { t: 'p', s, e }.
// The scanner is iterative and every step advances: it cannot recurse deeply or loop on hostile input. A DOCTYPE with an
// internal subset is refused and no entity beyond the five predefined and numeric ones is ever expanded.

const MAX_DEPTH = 256;
const MAX_BYTES = 64 * 1024 * 1024;
const MAX_ATTRS = 512;
const NAME = /[A-Za-z_:\u0080-\uffff][A-Za-z0-9_.:\u0080-\uffff-]*/y;

class XmlError extends Error {
	constructor(message, text, offset) {
		let line = 1;
		let last = -1;
		for (let i = text.indexOf('\n'); i !== -1 && i < offset; i = text.indexOf('\n', i + 1)) {
			line++;
			last = i;
		}
		super(`${message} (line ${line}, column ${offset - last})`);
		this.name = 'XmlError';
		this.offset = offset;
		this.line = line;
	}
}

const ENTITY = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
function decode(raw) {
	if (!raw.includes('&')) {
		return raw;
	}
	return raw.replace(/&(?:#x([0-9a-fA-F]{1,6})|#([0-9]{1,7})|(amp|lt|gt|quot|apos));/g, (all, hex, dec, name) => {
		if (name) {
			return ENTITY[name];
		}
		const code = hex ? parseInt(hex, 16) : parseInt(dec, 10);
		return code === 0 || code > 0x10ffff || (code >= 0xd800 && code < 0xe000) ? '\ufffd' : String.fromCodePoint(code);
	});
}

/** Interface Builder's escaping of an attribute value: the markup characters and the whitespace a quote cannot hold. */
function encode(value) {
	return String(value).replace(/[&<>"\n\r\t]/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', '\n': '&#10;', '\r': '&#13;', '\t': '&#9;' })[char]);
}

const isSpace = code => code === 32 || code === 10 || code === 13 || code === 9;

function parse(text) {
	if (typeof text !== 'string') {
		throw new XmlError('Not text', '', 0);
	}
	if (text.length > MAX_BYTES) {
		throw new XmlError('The file is too large', text, 0);
	}
	const n = text.length;
	let i = text.charCodeAt(0) === 0xfeff ? 1 : 0;
	const fail = (message, at = i) => {
		throw new XmlError(message, text, at);
	};
	const skip = () => {
		while (i < n && isSpace(text.charCodeAt(i))) {
			i++;
		}
	};
	const nameAt = () => {
		NAME.lastIndex = i;
		const found = NAME.exec(text);
		if (!found) {
			fail('Expected a name');
		}
		i = NAME.lastIndex;
		return found[0];
	};
	const until = (marker, from, message) => {
		const at = text.indexOf(marker, from);
		if (at === -1) {
			fail(message, from);
		}
		return at + marker.length;
	};

	let root;
	let current;
	let depth = 0;
	const add = node => {
		if (current) {
			node.parent = current;
			current.kids.push(node);
		} else if (node.t === 'e') {
			if (root) {
				fail('More than one root element', node.s);
			}
			root = node;
		}
	};

	while (i < n) {
		if (text.charCodeAt(i) !== 60) {
			const s = i;
			const next = text.indexOf('<', i);
			i = next === -1 ? n : next;
			if (current) {
				add({ t: 't', s, e: i });
			} else if (text.slice(s, i).trim() !== '') {
				fail('Text outside the root element', s);
			}
			continue;
		}
		const s = i;
		if (text.startsWith('<!--', i)) {
			i = until('-->', i + 4, 'Unterminated comment');
			add({ t: 'c', s, e: i });
		} else if (text.startsWith('<![CDATA[', i)) {
			if (!current) {
				fail('CDATA outside the root element');
			}
			i = until(']]>', i + 9, 'Unterminated CDATA');
			add({ t: 't', s, e: i });
		} else if (text.startsWith('<?', i)) {
			i = until('?>', i + 2, 'Unterminated processing instruction');
			add({ t: 'p', s, e: i });
		} else if (text.startsWith('<!', i)) {
			if (current || root || !/^<!DOCTYPE\s/i.test(text.slice(i, i + 10))) {
				fail('Unsupported declaration');
			}
			const close = text.indexOf('>', i);
			if (close === -1 || text.slice(i, close).includes('[')) {
				fail('A DOCTYPE with an internal subset is not supported');
			}
			i = close + 1;
		} else if (text.startsWith('</', i)) {
			i += 2;
			const name = nameAt();
			skip();
			if (text[i] !== '>') {
				fail('Expected ">"');
			}
			if (!current || current.name !== name) {
				fail(`Unexpected </${name}>`, s);
			}
			current.cs = s;
			current.e = ++i;
			current = current.parent;
			depth--;
		} else {
			i++;
			const element = { t: 'e', name: nameAt(), attrs: [], kids: [], parent: undefined, s, e: 0, oe: 0, cs: -1, self: false };
			for (;;) {
				const before = i;
				skip();
				const c = text[i];
				if (c === '>') {
					element.oe = ++i;
					break;
				}
				if (c === '/') {
					if (text[i + 1] !== '>') {
						fail('Expected "/>"');
					}
					i += 2;
					element.oe = element.e = i;
					element.self = true;
					break;
				}
				if (i === before && element.attrs.length > 0) {
					fail('Expected whitespace between attributes');
				}
				if (element.attrs.length >= MAX_ATTRS) {
					fail('Too many attributes');
				}
				const as = i;
				const attr = nameAt();
				skip();
				if (text[i] !== '=') {
					fail('Expected "="');
				}
				i++;
				skip();
				const quote = text[i];
				if (quote !== '"' && quote !== "'") {
					fail('Expected a quoted value');
				}
				const vs = ++i;
				const ve = text.indexOf(quote, vs);
				if (ve === -1) {
					fail('Unterminated attribute value', vs);
				}
				const raw = text.slice(vs, ve);
				if (raw.includes('<')) {
					fail('"<" in an attribute value', vs);
				}
				if (element.attrs.some(other => other.n === attr)) {
					fail(`Duplicate attribute "${attr}"`, as);
				}
				element.attrs.push({ n: attr, raw, v: decode(raw), s: as, e: ve + 1, vs, ve });
				i = ve + 1;
			}
			add(element);
			if (!element.self) {
				if (++depth > MAX_DEPTH) {
					fail('Nesting too deep', s);
				}
				current = element;
			}
		}
	}
	if (current) {
		fail(`Unclosed <${current.name}>`, current.s);
	}
	if (!root) {
		fail('No root element', 0);
	}
	return { text, root };
}

// Reading

const attr = (el, name) => el.attrs.find(a => a.n === name)?.v;
const elements = el => el.kids.filter(kid => kid.t === 'e');
const child = (el, name) => el.kids.find(kid => kid.t === 'e' && kid.name === name);
const childrenNamed = (el, name) => el.kids.filter(kid => kid.t === 'e' && kid.name === name);
const textOf = (doc, el) => decode(doc.text.slice(el.oe, el.cs === -1 ? el.oe : el.cs));

/** The whitespace that starts the line `el` begins on, when only whitespace precedes it there. */
function indentOf(text, el) {
	let at = el.s;
	while (at > 0 && (text[at - 1] === ' ' || text[at - 1] === '\t')) {
		at--;
	}
	return at === 0 || text[at - 1] === '\n' ? text.slice(at, el.s) : undefined;
}

const eolOf = text => (text.includes('\r\n') ? '\r\n' : '\n');

// Editing: every function returns edits `{ start, end, text }` in the offsets of the parsed text.

function setAttr(doc, el, name, value, order) {
	const found = el.attrs.find(a => a.n === name);
	if (found) {
		if (found.v === value) return [];
		const text = doc.text[found.vs - 1] === "'" ? encode(value).replaceAll("'", '&apos;') : encode(value);
		return [{ start: found.vs, end: found.ve, text }];
	}
	return [{ start: insertionPoint(el, name, order), end: insertionPoint(el, name, order), text: ` ${name}="${encode(value)}"` }];
}

/** Where a new attribute goes: before `id` when it is last (views, constraints), before a trailing `sceneMemberID` (controllers), else last. */
function insertionPoint(el, name, order) {
	const index = order ? order.indexOf(name) : -1;
	if (index !== -1) {
		const later = el.attrs.find(a => order.indexOf(a.n) > index);
		if (later) {
			return later.s - 1;
		}
	}
	const last = el.attrs.at(-1);
	if (!last) {
		return el.s + 1 + el.name.length;
	}
	return last.n === 'id' || last.n === 'sceneMemberID' ? last.s - 1 : last.e;
}

function removeAttr(doc, el, name) {
	const found = el.attrs.find(a => a.n === name);
	if (!found) {
		return [];
	}
	let start = found.s;
	while (start > 0 && (doc.text[start - 1] === ' ' || doc.text[start - 1] === '\t')) {
		start--;
	}
	return [{ start, end: found.e, text: '' }];
}

/** Renders a new element the way Interface Builder writes it: four-space indent, attributes in the order given. */
function render(spec, indent, eol = '\n') {
	const attrs = (spec.attrs ?? []).filter(([, value]) => value !== undefined).map(([name, value]) => ` ${name}="${encode(value)}"`).join('');
	const kids = spec.kids ?? [];
	if (spec.text !== undefined) {
		return `${indent}<${spec.name}${attrs}>${encodeText(spec.text)}</${spec.name}>`;
	}
	if (kids.length === 0) {
		return `${indent}<${spec.name}${attrs}/>`;
	}
	return [`${indent}<${spec.name}${attrs}>`, ...kids.map(kid => (typeof kid === 'string' ? kid.split('\n').map(line => indent + '    ' + line).join(eol) : render(kid, indent + '    ', eol))), `${indent}</${spec.name}>`].join(eol);
}
const encodeText = value => String(value).replace(/[&<>]/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[char]);

/**
 * Appends or inserts a rendered element as the child of `parent`. `at` is an index among the element children (default:
 * last). A parent written `<a/>` becomes `<a>...</a>`.
 */
function insertChild(doc, parent, spec, at) {
	const { text } = doc;
	const eol = eolOf(text);
	const base = indentOf(text, parent) ?? '';
	const inner = base + '    ';
	const rendered = typeof spec === 'string' ? spec : render(spec, inner, eol);
	if (parent.self) {
		const slash = text.lastIndexOf('/>', parent.e);
		return [{ start: slash, end: parent.e, text: `>${eol}${rendered}${eol}${base}</${parent.name}>` }];
	}
	const kids = elements(parent);
	const index = at === undefined || at > kids.length ? kids.length : at;
	if (index < kids.length) {
		const next = kids[index];
		if (indentOf(text, next) === undefined) {
			return [{ start: next.s, end: next.s, text: rendered.trimStart() }];
		}
		const lineStart = lineStartOf(text, next.s);
		return [{ start: lineStart, end: lineStart, text: rendered + eol }];
	}
	const after = kids.length > 0 ? kids.at(-1).e : parent.oe;
	if (kids.length === 0) {
		// An empty element: `<a></a>` or `<a>\n</a>`.
		const blank = text.slice(parent.oe, parent.cs).trim() === '';
		if (blank && text.slice(parent.oe, parent.cs).includes('\n')) {
			return [{ start: lineStartOf(text, parent.cs), end: lineStartOf(text, parent.cs), text: rendered + eol }];
		}
		return [{ start: parent.oe, end: parent.cs, text: `${eol}${rendered}${eol}${base}` }];
	}
	return [{ start: after, end: after, text: `${eol}${rendered}` }];
}

function lineStartOf(text, offset) {
	const at = text.lastIndexOf('\n', offset - 1);
	return at === -1 ? 0 : at + 1;
}

/** Removes an element with its line, and the comment line right before it that Interface Builder writes for a scene. */
function removeElement(doc, el, { withComment = false } = {}) {
	const { text } = doc;
	let start = el.s;
	if (withComment) {
		const siblings = el.parent.kids;
		const index = siblings.indexOf(el);
		for (let k = index - 1; k >= 0; k--) {
			const sibling = siblings[k];
			if (sibling.t === 't' && text.slice(sibling.s, sibling.e).trim() === '') {
				continue;
			}
			if (sibling.t === 'c') {
				start = sibling.s;
			}
			break;
		}
	}
	const own = indentOf(text, { s: start });
	if (own !== undefined) {
		const lineStart = start - own.length;
		let end = el.e;
		while (end < text.length && (text[end] === ' ' || text[end] === '\t')) {
			end++;
		}
		if (text[end] === '\r') {
			end++;
		}
		if (text[end] === '\n') {
			return [{ start: lineStart, end: end + 1, text: '' }];
		}
	}
	return [{ start, end: el.e, text: '' }];
}

/** Applies non-overlapping edits to the text (a test and a headless helper; the editor sends them as a WorkspaceEdit). */
function applyEdits(text, edits) {
	const sorted = [...edits].sort((a, b) => a.start - b.start || a.end - b.end);
	let out = '';
	let at = 0;
	for (const edit of sorted) {
		if (edit.start < at || edit.end < edit.start || edit.end > text.length) {
			throw new Error('Edits overlap or lie outside the text');
		}
		out += text.slice(at, edit.start) + edit.text;
		at = edit.end;
	}
	return out + text.slice(at);
}

module.exports = { parse, XmlError, decode, encode, attr, elements, child, childrenNamed, textOf, indentOf, eolOf, setAttr, removeAttr, insertChild, removeElement, render, applyEdits, lineStartOf };
