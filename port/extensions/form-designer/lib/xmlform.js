'use strict';
// The forms kept as XML: Qt's .ui, JavaFX's .fxml and IntelliJ's .form. The storyboard editor's lossless XML layer reads
// them; new elements take the file's own indent.
const xml = require('../../xcode-storyboard/lib/xml');
const { Form } = require('./form');
const { FormError, lineStart, lineEnd, eolOf } = require('./util');

const { attr, elements, child, indentOf } = xml;

class XmlForm extends Form {
	constructor(text, toolkit, catalog) {
		super(text, toolkit, catalog);
		this.xml = xml.parse(text);
		const first = elements(this.xml.root).find(el => indentOf(text, el));
		this.unit = first ? indentOf(text, first).slice((indentOf(text, this.xml.root) ?? '').length) || '  ' : '  ';
	}

	indentOf(el) { return indentOf(this.text, el) ?? ''; }
	/** `{ name, attrs: [[n, v]], kids, text }` as lines at an indent. */
	render(spec, indent) {
		const eol = eolOf(this.text);
		const attrs = (spec.attrs ?? []).filter(([, value]) => value !== undefined).map(([name, value]) => ` ${name}="${xml.encode(value)}"`).join('');
		if (spec.text !== undefined) return `${indent}<${spec.name}${attrs}>${escapeText(spec.text)}</${spec.name}>`;
		if (!spec.kids?.length) return `${indent}<${spec.name}${attrs}/>`;
		return [`${indent}<${spec.name}${attrs}>`, ...spec.kids.map(kid => typeof kid === 'string' ? kid : this.render(kid, indent + this.unit)), `${indent}</${spec.name}>`].join(eol);
	}
	/** Inserts a rendered element (or lines that already have the indent) into `parent`, before one of its elements. */
	insert(parent, spec, before) {
		const { text } = this, eol = eolOf(text), base = this.indentOf(parent), inner = base + this.unit;
		const body = typeof spec === 'string' ? spec : this.render(spec, inner);
		if (parent.self) return [{ start: selfEnd(text, parent), end: parent.e, text: `>${eol}${body}${eol}${base}</${parent.name}>` }];
		if (before) {
			if (indentOf(text, before) === undefined) return [{ start: before.s, end: before.s, text: body.trimStart() }];
			const start = lineStart(text, before.s);
			return [{ start, end: start, text: body + eol }];
		}
		const last = elements(parent).at(-1);
		if (last) {
			// On the line after, so that a move can take the last element away in the same step.
			const at = lineEnd(text, last.e);
			if (at > last.e && text[at - 1] === '\n' && !text.slice(last.e, at).trim()) return [{ start: at, end: at, text: body + eol }];
			return [{ start: last.e, end: last.e, text: eol + body }];
		}
		const contentEnd = text.slice(parent.oe, parent.cs).trimEnd().length + parent.oe;
		return [{ start: contentEnd, end: parent.cs, text: `${eol}${body}${eol}${base}` }];
	}
	drop(el) { return xml.removeElement(this.xml, el); }
	setAttr(el, name, value) { return value === undefined ? xml.removeAttr(this.xml, el, name) : xml.setAttr(this.xml, el, name, value); }
	textOf(el) { return xml.textOf(this.xml, el); }
	setText(el, value) {
		if (el.self) return [{ start: selfEnd(this.text, el), end: el.e, text: `>${escapeText(value)}</${el.name}>` }];
		return this.textOf(el) === value ? [] : [{ start: el.oe, end: el.cs, text: escapeText(value) }];
	}
	/** The element's own lines with another indent, for a move. */
	reindent(el, to) {
		const from = this.indentOf(el);
		return this.text.slice(el.s, el.e).split('\n').map((line, index) => index === 0 ? to + line : line.startsWith(from) ? to + line.slice(from.length) : line).join('\n');
	}
	lineOf(el) { return { start: lineStart(this.text, el.s), end: lineEnd(this.text, el.e) }; }
}

/** Where ` />` of an empty element starts. */
const selfEnd = (text, el) => { let at = el.e - 2; while (/\s/.test(text[at - 1])) at--; return at; };
const escapeText = value => String(value).replace(/[&<>]/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[char]);

module.exports = { XmlForm, FormError, xml, attr, elements, child, escapeText };
