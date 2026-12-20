'use strict';
// A small XML layer with offsets, for files that are written by a tool and edited by us: it reads the text into a tree
// that knows where every tag, attribute and child starts and ends, and it changes the text only by range edits, so what
// is not touched stays byte for byte. It reads one document, never expands entities of its own (no DTD subset), and every
// loop advances or throws, so a truncated or hostile file ends in an Error, never in a hang.

const MALFORMED = 'The XML is malformed';
const MAX_DEPTH = 64;
const MAX_NODES = 2_000_000;
const MAX_BYTES = 64 * 1024 * 1024;

const NAME_START = /[A-Za-z_:]/;
const NAME_CHAR = /[-A-Za-z0-9_:.]/;
const SPACE = /[ \t\r\n]/;
const PREDEFINED = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

class XmlError extends Error {
	constructor(message, at) {
		super(at === undefined ? message : `${message} at offset ${at}`);
		this.at = at;
	}
}

function unescapeXml(raw, at = 0) {
	if (!raw.includes('&')) {
		return raw;
	}
	return raw.replace(/&(#x[0-9A-Fa-f]{1,6}|#[0-9]{1,7}|[A-Za-z]+);/g, (whole, body) => {
		if (body[0] === '#') {
			const code = body[1] === 'x' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
			if (!(code === 9 || code === 10 || code === 13 || (code >= 32 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff)))) {
				throw new XmlError(MALFORMED, at);
			}
			return String.fromCodePoint(code);
		}
		if (!Object.hasOwn(PREDEFINED, body)) {
			throw new XmlError(`${MALFORMED}: unknown entity &${body};`, at);
		}
		return PREDEFINED[body];
	});
}

/** An attribute value as the Xcode writer (libxml2) spells it: markup characters and line breaks as references. */
const escapeAttr = value => String(value).replace(/[&<>"\n\r\t]/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', '\n': '&#10;', '\r': '&#13;', '\t': '&#9;' })[char]);

/**
 * Reads `text`. A node is { name, attrs: [{ name, value, start, end }], attrMap, start, openEnd, closeStart, end,
 * selfClosing, children, parent, depth, mixed } with offsets into `text`: [start, openEnd) is the start tag, [closeStart, end)
 * the end tag (closeStart is -1 for `<a/>`). `mixed` is set when an element holds text next to its child elements.
 */
function parse(text) {
	if (typeof text !== 'string') {
		throw new XmlError(MALFORMED);
	}
	if (text.length > MAX_BYTES) {
		throw new XmlError('The XML file is too large');
	}
	let at = text.charCodeAt(0) === 0xfeff ? 1 : 0;
	let count = 0;
	const fail = () => {
		throw new XmlError(MALFORMED, at);
	};
	const skipSpace = () => {
		while (at < text.length && SPACE.test(text[at])) {
			at++;
		}
	};
	const skipMisc = () => {
		for (;;) {
			skipSpace();
			if (text.startsWith('<?', at)) {
				const end = text.indexOf('?>', at + 2);
				if (end === -1) {
					fail();
				}
				at = end + 2;
			} else if (text.startsWith('<!--', at)) {
				const end = text.indexOf('-->', at + 4);
				if (end === -1) {
					fail();
				}
				at = end + 3;
			} else if (text.startsWith('<!DOCTYPE', at)) {
				// An internal subset could declare entities; none is read.
				const end = text.indexOf('>', at);
				if (end === -1 || text.slice(at, end).includes('[')) {
					fail();
				}
				at = end + 1;
			} else {
				return;
			}
		}
	};
	const readName = () => {
		const begin = at;
		if (at >= text.length || !NAME_START.test(text[at])) {
			fail();
		}
		at++;
		while (at < text.length && NAME_CHAR.test(text[at])) {
			at++;
		}
		return text.slice(begin, at);
	};
	function readElement(parent, depth) {
		if (depth > MAX_DEPTH || ++count > MAX_NODES) {
			throw new XmlError('The XML is nested or large beyond the limit', at);
		}
		const start = at;
		at++; // <
		const name = readName();
		const attrs = [];
		const attrMap = new Map();
		for (;;) {
			const before = at;
			skipSpace();
			if (at >= text.length) {
				fail();
			}
			if (text[at] === '>' || text.startsWith('/>', at)) {
				break;
			}
			if (at === before) {
				fail();
			}
			const attrStart = at;
			const attrName = readName();
			skipSpace();
			if (text[at] !== '=') {
				fail();
			}
			at++;
			skipSpace();
			const quote = text[at];
			if (quote !== '"' && quote !== "'") {
				fail();
			}
			const close = text.indexOf(quote, at + 1);
			if (close === -1) {
				fail();
			}
			const raw = text.slice(at + 1, close);
			if (raw.includes('<')) {
				fail();
			}
			if (attrMap.has(attrName)) {
				throw new XmlError(`${MALFORMED}: duplicate attribute "${attrName}"`, attrStart);
			}
			const attr = { name: attrName, raw, value: unescapeXml(raw, attrStart), start: attrStart, end: close + 1 };
			attrs.push(attr);
			attrMap.set(attrName, attr);
			at = close + 1;
		}
		const node = { name, attrs, attrMap, start, openEnd: 0, closeStart: -1, end: 0, selfClosing: false, children: [], parent, depth, mixed: false };
		if (text[at] === '/') {
			node.selfClosing = true;
			at += 2;
			node.openEnd = node.end = at;
			return node;
		}
		at++;
		node.openEnd = at;
		for (;;) {
			const before = at;
			const lt = text.indexOf('<', at);
			if (lt === -1) {
				fail();
			}
			if (lt > at && /[^ \t\r\n]/.test(text.slice(at, lt))) {
				node.mixed = true;
			}
			at = lt;
			if (text.startsWith('</', at)) {
				node.closeStart = at;
				at += 2;
				if (readName() !== name) {
					fail();
				}
				skipSpace();
				if (text[at] !== '>') {
					fail();
				}
				at++;
				node.end = at;
				return node;
			}
			if (text.startsWith('<!--', at)) {
				const end = text.indexOf('-->', at + 4);
				if (end === -1) {
					fail();
				}
				at = end + 3;
			} else if (text.startsWith('<![CDATA[', at)) {
				const end = text.indexOf(']]>', at + 9);
				if (end === -1) {
					fail();
				}
				at = end + 3;
				node.mixed = true;
			} else if (text.startsWith('<?', at)) {
				const end = text.indexOf('?>', at + 2);
				if (end === -1) {
					fail();
				}
				at = end + 2;
			} else {
				node.children.push(readElement(node, depth + 1));
			}
			if (at <= before) {
				fail();
			}
		}
	}
	skipMisc();
	if (text[at] !== '<') {
		fail();
	}
	const root = readElement(undefined, 0);
	skipMisc();
	if (at !== text.length) {
		fail();
	}
	const eol = text.includes('\r\n') ? '\r\n' : '\n';
	return { text, root, eol };
}

const attrOf = (node, name) => node.attrMap.get(name)?.value;

/** The whitespace that starts the line of `node`, or undefined when something else is before it on that line. */
function lineIndent(text, node) {
	let begin = node.start;
	while (begin > 0 && (text[begin - 1] === ' ' || text[begin - 1] === '\t')) {
		begin--;
	}
	return begin === 0 || text[begin - 1] === '\n' ? text.slice(begin, node.start) : undefined;
}

/**
 * A set of changes against one text, built up by calls and turned into non-overlapping range edits at the end.
 * `rank(parentName, childName)` orders new children among the old ones; `order(elementName)` lists the attribute names
 * in the writer's order, so a new attribute lands where the tool puts it.
 */
class Changes {
	constructor(doc, { rank = () => 0, order = () => [], indent = '    ' } = {}) {
		this.doc = doc;
		this.rank = rank;
		this.order = order;
		this.unit = indent;
		this.edits = [];
		this.inserts = new Map();
		this.removed = new Set();
	}

	replace(start, end, text) {
		this.edits.push({ start, end, text });
	}

	setAttr(node, name, value) {
		const found = node.attrMap.get(name);
		if (value === undefined) {
			if (found) {
				this.edits.push({ start: found.start - this.gapBefore(found.start), end: found.end, text: '' });
			}
			return;
		}
		if (found) {
			if (found.value !== value) {
				this.edits.push({ start: found.start, end: found.end, text: `${name}="${escapeAttr(value)}"` });
			}
			return;
		}
		const order = this.order(node.name);
		const rank = order.indexOf(name);
		let after;
		for (const attr of node.attrs) {
			const attrRank = order.indexOf(attr.name);
			if (rank !== -1 && attrRank !== -1 && attrRank < rank) {
				after = attr;
			} else if (rank === -1 || attrRank === -1) {
				after = attr; // an attribute of a kind we do not know stays before ours
			}
		}
		// A new attribute goes after the last attribute that precedes it in the writer's order.
		const nameEnd = node.start + 1 + node.name.length;
		const at = after ? after.end : nameEnd;
		this.edits.push({ start: at, end: at, text: ` ${name}="${escapeAttr(value)}"` });
	}

	gapBefore(position) {
		let gap = 0;
		while (gap < position && SPACE.test(this.doc.text[position - gap - 1])) {
			gap++;
		}
		return gap;
	}

	/** Remove an element with its line when it is alone on it. */
	remove(node) {
		const { text } = this.doc;
		const indent = lineIndent(text, node);
		let start = node.start;
		let end = node.end;
		if (indent !== undefined) {
			const rest = /^[ \t]*(\r?\n)?/.exec(text.slice(end));
			start = node.start - indent.length;
			end += rest[0].length;
			if (!rest[1] && end >= text.length) {
				// the last line of the file: take the break before it
				while (start > 0 && (text[start - 1] === '\n' || text[start - 1] === '\r')) {
					start--;
				}
			}
		}
		this.removed.add(node);
		this.edits.push({ start, end, text: '', removes: node });
	}

	/** Queue `xml` (one element, no indent) as a child of `parent`, among the others by `rank`. */
	insert(parent, childName, xml) {
		let list = this.inserts.get(parent);
		if (!list) {
			list = [];
			this.inserts.set(parent, list);
		}
		list.push({ name: childName, xml, seq: list.length });
	}

	childIndent(parent) {
		const first = parent.children.find(child => lineIndent(this.doc.text, child) !== undefined);
		return first ? lineIndent(this.doc.text, first) : `${lineIndent(this.doc.text, parent) ?? ''}${this.unit}`;
	}

	toEdits() {
		const { text, eol } = this.doc;
		const edits = [...this.edits];
		for (const [parent, list] of this.inserts) {
			const indent = this.childIndent(parent);
			const own = lineIndent(text, parent) ?? '';
			const block = item => `${indent}${item.xml.split('\n').join(`${eol}${indent}`)}`;
			if (parent.selfClosing) {
				const slash = parent.end - 2;
				const sorted = [...list].sort((a, b) => this.rank(parent.name, a.name) - this.rank(parent.name, b.name) || a.seq - b.seq);
				edits.push({ start: slash - this.gapBefore(slash), end: parent.end, text: `>${eol}${sorted.map(block).join(eol)}${eol}${own}</${parent.name}>` });
				continue;
			}
			const survivors = parent.children.filter(child => !this.removed.has(child));
			const groups = new Map();
			for (const item of [...list].sort((a, b) => this.rank(parent.name, a.name) - this.rank(parent.name, b.name) || a.seq - b.seq)) {
				const rank = this.rank(parent.name, item.name);
				const next = survivors.find(child => this.rank(parent.name, child.name) > rank);
				const key = next ?? null;
				if (!groups.has(key)) {
					groups.set(key, []);
				}
				groups.get(key).push(item);
			}
			for (const [next, items] of groups) {
				if (next) {
					const at = next.start - (lineIndent(text, next)?.length ?? 0);
					edits.push({ start: at, end: at, text: items.map(item => `${block(item)}${eol}`).join('') });
				} else if (survivors.length > 0) {
					const last = survivors.at(-1);
					edits.push({ start: last.end, end: last.end, text: items.map(item => `${eol}${block(item)}`).join('') });
				} else {
					// every child is going away: the new ones take the place of the old
					const first = parent.children[0];
					if (first && lineIndent(text, first) !== undefined) {
						const at = first.start - lineIndent(text, first).length;
						edits.push({ start: at, end: at, text: items.map(item => `${block(item)}${eol}`).join('') });
					} else {
						const gap = text.slice(parent.openEnd, parent.closeStart);
						const newline = gap.indexOf('\n');
						if (newline === -1) {
							edits.push({ start: parent.openEnd, end: parent.openEnd, text: `${eol}${items.map(block).join(eol)}${eol}${own}` });
						} else {
							const at = parent.openEnd + newline + 1;
							edits.push({ start: at, end: at, text: items.map(item => `${block(item)}${eol}`).join('') });
						}
					}
				}
			}
		}
		// A parent that loses its last child is written as `<name/>`, as the writer does.
		const emptied = new Set();
		for (const node of this.removed) {
			const parent = node.parent;
			if (parent && !parent.selfClosing && !parent.mixed && !this.inserts.has(parent) && !this.removed.has(parent) && parent.children.every(child => this.removed.has(child))) {
				emptied.add(parent);
			}
		}
		const result = emptied.size === 0 ? edits : edits.filter(edit => !(edit.removes && emptied.has(edit.removes.parent)));
		for (const parent of emptied) {
			result.push({ start: parent.openEnd - 1, end: parent.end, text: '/>' });
		}
		return normalize(result, text);
	}
}

function normalize(edits, text) {
	const removes = edits.filter(edit => edit.removes);
	// An edit inside a removed element is moot, and so is a removal inside another removal.
	const within = (a, b) => a.start >= b.start && a.end <= b.end;
	const kept = edits.filter(edit => {
		if (edit.removes) {
			return !removes.some(other => other !== edit && within(edit, other) && (!within(other, edit) || removes.indexOf(other) < removes.indexOf(edit)));
		}
		return !removes.some(other => within(edit, other) && !(edit.start === edit.end && (edit.start === other.start || edit.start === other.end)));
	});
	kept.sort((a, b) => a.start - b.start || a.end - b.end);
	for (let i = 1; i < kept.length; i++) {
		if (kept[i].start < kept[i - 1].end) {
			throw new XmlError('Two edits overlap');
		}
	}
	return kept.map(({ start, end, text: replacement }) => ({ start, end, text: replacement }));
}

function applyEdits(text, edits) {
	let out = '';
	let from = 0;
	for (const edit of [...edits].sort((a, b) => a.start - b.start)) {
		if (edit.start < from) {
			throw new XmlError('Two edits overlap');
		}
		out += text.slice(from, edit.start) + edit.text;
		from = edit.end;
	}
	return out + text.slice(from);
}

/** `<name a="1" b="2"/>` or with children, one element per line, indented by `unit` per level: the writer's layout. */
function render(spec, unit = '    ', depth = 0) {
	const attrs = spec.attrs.filter(([, value]) => value !== undefined).map(([name, value]) => ` ${name}="${escapeAttr(value)}"`).join('');
	const kids = spec.children ?? [];
	if (kids.length === 0) {
		return `<${spec.name}${attrs}/>`;
	}
	const pad = unit.repeat(depth + 1);
	return `<${spec.name}${attrs}>\n${kids.map(kid => `${pad}${render(kid, unit, depth + 1)}`).join('\n')}\n${unit.repeat(depth)}</${spec.name}>`;
}

module.exports = { parse, applyEdits, escapeAttr, unescapeXml, attrOf, lineIndent, render, Changes, XmlError };
