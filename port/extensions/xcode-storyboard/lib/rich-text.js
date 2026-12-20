'use strict';
// An attributed string is a list of styled runs. Editing content must not regenerate the attributes
// dictionary, which may contain font descriptors, attachments or keys from a newer Interface Builder.
const xml = require('./xml');
const { attr, elements, child, childrenNamed } = xml;
const MAX_RUNS = 256;
const TEXT_KEYS = { text: 'attributedText', title: 'attributedTitle', subtitle: 'attributedSubtitle', placeholder: 'attributedPlaceholder' };
const SUPPORTED = { label: ['text'], textField: ['text'], textView: ['text'], state: ['title'], buttonConfiguration: ['title', 'subtitle'], refreshControl: ['title'] };
const RUN_PROPERTIES = {
	NSKern: ['Kern', 'number', 0], NSBaselineOffset: ['Baseline Offset', 'number', 0],
	NSUnderline: ['Underline', 'bool', false], NSStrikethrough: ['Strikethrough', 'bool', false],
	NSLigature: ['Ligatures', 'bool', true], NSExpansion: ['Expansion', 'number', 0],
	NSObliqueness: ['Obliqueness', 'number', 0], NSStrokeWidth: ['Stroke Width', 'number', 0],
};
const RUN_COLORS = {
	NSColor: ['Color', 'Color'], NSBackgroundColor: ['Background', 'Background'],
	NSStrokeColor: ['StrokeColor', 'Stroke Color'], NSUnderlineColor: ['UnderlineColor', 'Underline Color'],
	NSStrikethroughColor: ['StrikethroughColor', 'Strikethrough Color'],
};
const lowerFirst = name => name[0].toLowerCase() + name.slice(1);
const PARAGRAPH = {
	alignment: ['natural', 'left', 'center', 'right', 'justified'],
	lineBreakMode: ['wordWrapping', 'charWrapping', 'clipping', 'truncatingHead', 'truncatingTail', 'truncatingMiddle'],
	baseWritingDirection: ['natural', 'leftToRight', 'rightToLeft'],
	lineSpacing: null, paragraphSpacing: null, paragraphSpacingBefore: null, firstLineHeadIndent: null, headIndent: null,
	tailIndent: null, minimumLineHeight: null, maximumLineHeight: null, lineHeightMultiple: null,
};
const systemFont = '.AppleSystemUIFont';
const fontName = node => attr(node, 'metaFont') === 'system' ? systemFont : attr(node, 'name');
// IB omits size specifically for its 13 pt system meta font. Named fonts retain a size.
const fontSize = node => attr(node, 'size') ?? (attr(node, 'metaFont') === 'system' ? '13' : undefined);
const keyed = (el, key) => el?.kids.find(kid => kid.t === 'e' && attr(kid, 'key') === key);
const hasReference = el => el.attrs.some(a => ['id', 'ref', 'reference', 'target', 'destination', 'source'].includes(a.n));
const leaves = el => childrenNamed(el, 'fragment');
const flag = (holder, key) => key === 'text' && ['label', 'textField', 'textView'].includes(holder?.name);

function stringValue(el, source, key) {
	const value = attr(el, key);
	if (value !== undefined) return value;
	const node = keyed(el, key);
	if (node?.name !== 'string') return;
	if (node.self) return '';
	if (typeof source !== 'string') return;
	return node.kids.map(kid => {
		if (kid.t !== 't') return '';
		const text = source.slice(kid.s, kid.e);
		return text.startsWith('<![CDATA[') ? text.slice(9, -3) : xml.decode(text);
	}).join('');
}

function richNode(el, key) {
	if (!Object.hasOwn(TEXT_KEYS, key)) return;
	const node = keyed(el, TEXT_KEYS[key]);
	return node?.name === 'attributedString' ? node : undefined;
}

function textValue(el, source, key = 'text') {
	if (!el || !Object.hasOwn(TEXT_KEYS, key)) return;
	const node = richNode(el, key);
	return node ? leaves(node).map(run => stringValue(run, source, 'content') ?? '').join('') : stringValue(el, source, key);
}

function textRuns(el, source, key = 'text', readColor) {
	const node = richNode(el, key);
	if (!node) return;
	return leaves(node).map(run => {
		const result = { text: stringValue(run, source, 'content') ?? '' };
		const attrs = child(run, 'attributes');
		const font = keyed(attrs, 'NSFont');
		if (font?.name === 'font' && !hasReference(font)) {
			const name = fontName(font);
			const size = Number(fontSize(font));
			if (name && size > 0 && size <= 1000) {
				result.font = name === systemFont ? { kind: 'system', size } : { kind: 'custom', name, size };
			}
		}
		for (const [key, [name]] of Object.entries(RUN_COLORS)) {
			const color = keyed(attrs, key);
			if (color?.name === 'color' && !hasReference(color)) result[lowerFirst(name)] = readColor(color);
		}
		for (const [name, [, type]] of Object.entries(RUN_PROPERTIES)) {
			const prop = keyed(attrs, name);
			if (!prop || hasReference(prop)) continue;
			const v = Number(attr(prop, 'value'));
			if (!Number.isFinite(v)) continue;
			result[lowerFirst(name.slice(2))] = type === 'bool' ? v !== 0 : v;
		}
		return result;
	});
}

function safeText(holder, key) {
	const nodes = elements(holder).filter(kid => attr(kid, 'key') === key);
	return !nodes.length || (nodes.length === 1 && attr(holder, key) === undefined && nodes[0].name === 'string' &&
		!hasReference(nodes[0]) && nodes[0].kids.every(kid => kid.t === 't'));
}

const valid = (holder, key, node) => !hasReference(node) && attr(holder, key) === undefined && !keyed(holder, key) &&
	elements(holder).filter(kid => attr(kid, 'key') === TEXT_KEYS[key]).length === 1 &&
	elements(node).every(run => run.name === 'fragment' && !hasReference(run) && safeText(run, 'content') && childrenNamed(run, 'attributes').length <= 1);

function runSections(run, index, field, section) {
	const id = field.id + 'Run' + index;
	const attrs = child(run, 'attributes');
	const add = (name, label, type, extra) => ({ id: id + name, label, type, run, source: run, ...extra });
	const fields = [add('Text', 'Text', 'text', { attr: 'content' })];
	const paragraph = [];
	if (!attrs || !hasReference(attrs)) {
		fields.push(
			add('FontName', 'Font Name', 'string', { key: 'NSFont', attr: 'name' }),
			add('FontSize', 'Font Size', 'number', { key: 'NSFont', attr: 'size', min: 0.1, max: 1000 }),
		);
		for (const [key, [name, label]] of Object.entries(RUN_COLORS)) fields.push(add(name, label, 'color', { key }));
		for (const [key, [label, type, def]] of Object.entries(RUN_PROPERTIES)) {
			fields.push(add(key.slice(2), label, type, { key, attr: 'value', tag: type === 'number' ? 'real' : 'integer', def }));
		}
		for (const [attr, values] of Object.entries(PARAGRAPH)) {
			const name = attr[0].toUpperCase() + attr.slice(1);
			const label = name.replace(/([a-z])([A-Z])/g, '$1 $2');
			const extra = values ? { values, def: values[0] } : { min: attr === 'tailIndent' ? undefined : 0, def: 0 };
			paragraph.push(add(name, label, values ? 'enum' : 'number', { attr, key: 'NSParagraphStyle', tag: 'paragraphStyle', ...extra }));
		}
	}
	fields.push(add('Split', 'Split After Character', 'int', { split: true, min: 1 }));
	const name = section + ' · ' + field.label + ' ' + (index + 1);
	const groups = [{ section: name, fields }];
	if (paragraph.length) groups.push({ section: name + ' · Paragraph', fields: paragraph });
	return groups;
}

function textSections(el, section, holderOf) {
	const fields = [];
	const runs = [];
	const formatted = new Set();
	const runFonts = new Set();
	for (const field of section.fields) {
		const key = field.attr ?? field.childText;
		if (!Object.hasOwn(TEXT_KEYS, key) || !['text', 'string'].includes(field.type)) {
			fields.push(field);
			continue;
		}
		const holder = holderOf(el, field);
		const tag = holder?.name ?? (field.state ? 'state' : field.under === 'configuration' ? 'buttonConfiguration' : undefined);
		const node = richNode(holder, key);
		if (!Object.hasOwn(SUPPORTED, tag) || !SUPPORTED[tag].includes(key)) {
			fields.push(field);
			continue;
		}
		const only = tag === 'refreshControl';
		const base = { ...field, textKey: key, rich: node };
		fields.push(node || only ? { ...base, type: 'text' } : field);
		if (!only) fields.push({ ...base, id: field.id + 'Format', label: field.label + ' Format', type: 'enum', values: ['plain', 'attributed'], format: true });
		if (node && valid(holder, key, node)) {
			if (key === 'text') formatted.add(holder);
			if (tag === 'buttonConfiguration') runFonts.add(key + 'FontDescription');
			for (const [index, run] of leaves(node).slice(0, MAX_RUNS).entries()) runs.push(...runSections(run, index, field, section.section));
		}
	}
	if (fields.length === section.fields.length && fields.every((f, i) => f === section.fields[i])) return [section];
	// IB drops the plain font, color and alignment when writing a label or text input in attributed mode.
	const visible = formatted.size || runFonts.size ? fields.filter(field => {
		if (runFonts.has(field.fontWeight ? attr(field.source, 'key') : field.key)) return false;
		if (field.fontWeight) return !formatted.has(field.source.parent);
		if (field.attr === 'textAlignment') return !formatted.has(holderOf(el, field));
		return !['fontDescription', 'textColor'].includes(field.key) || !formatted.has(holderOf(el, field));
	}) : fields;
	return [{ ...section, fields: visible }, ...runs];
}

function readTextField(doc, holder, field, readColor) {
	if (field.format) return field.rich ? 'attributed' : 'plain';
	if (field.textKey) return textValue(holder, doc.text, field.textKey);
	if (field.split) return;
	if (field.attr === 'content') return stringValue(field.run, doc.text, 'content') ?? '';
	const property = keyed(child(field.run, 'attributes'), field.key);
	if (field.type === 'color') return readColor(property);
	if (field.key === 'NSFont' && field.attr === 'name') return property && fontName(property);
	const raw = property && (field.key === 'NSFont' && field.attr === 'size' ? fontSize(property) : attr(property, field.attr));
	if (raw === undefined) return field.def;
	if (field.type === 'number') return Number.isFinite(Number(raw)) ? Number(raw) : undefined;
	if (field.type === 'bool') return Number(raw) !== 0;
	return raw;
}

function contentEdit(doc, run, value, editString) {
	const text = keyed(run, 'content');
	return text ? editString(doc, text, value) : xml.setAttr(doc.xml, run, 'content', value);
}

// Keep complete prefix/suffix runs anchored. Within a replacement crossing several styles, distribute
// the replacement by the original lengths. Array.from never slices between UTF-16 surrogate halves.
function editRuns(doc, node, value, editString) {
	const runs = leaves(node);
	const parts = runs.map(run => stringValue(run, doc.text, 'content') ?? '');
	if (runs.length > MAX_RUNS || parts.reduce((n, s) => n + s.length, 0) > 100000) throw new Error('This attributed string is too large for a whole-text edit.');
	const old = Array.from(parts.join(''));
	const next = Array.from(value);
	let left = 0;
	let right = old.length;
	while (left < old.length && left < next.length && old[left] === next[left]) left++;
	const delta = next.length - old.length;
	while (right > left && right + delta > left && old[right - 1] === next[right + delta - 1]) right--;
	let start = 0;
	let offset = 0;
	return runs.flatMap((run, i) => {
		offset += Array.from(parts[i]).length;
		let stop = offset;
		if (offset >= right) stop += delta;
		else if (offset > left) stop += Math.round((offset - left) * delta / (right - left));
		const text = next.slice(start, stop).join('');
		start = stop;
		return text === parts[i] ? [] : contentEdit(doc, run, text, editString);
	});
}

function canFlatten(node) {
	const names = {
		attributedString: ['key'], fragment: ['content'], attributes: [], string: ['key'],
		font: ['key', 'name', 'metaFont', 'size'], color: ['key', 'red', 'green', 'blue', 'white', 'alpha', 'colorSpace', 'customColorSpace', 'systemColor', 'name'],
		real: ['key', 'value'], integer: ['key', 'value'], paragraphStyle: ['key', ...Object.keys(PARAGRAPH)],
	};
	const stack = [node];
	while (stack.length) {
		const item = stack.pop();
		if (!Object.hasOwn(names, item.name) || item.attrs.some(a => !names[item.name].includes(a.n))) return false;
		const key = attr(item, 'key');
		if (item.name === 'font' && key !== 'NSFont') return false;
		if (item.name === 'color' && !Object.hasOwn(RUN_COLORS, key)) return false;
		if (item.name === 'string' && key !== 'content') return false;
		if (item.name === 'paragraphStyle' && key !== 'NSParagraphStyle') return false;
		if (['real', 'integer'].includes(item.name) && !Object.hasOwn(RUN_PROPERTIES, key)) return false;
		for (const kid of item.kids) {
			if (kid.t === 'e') stack.push(kid);
			else if (kid.t !== 't') return false;
		}
	}
	return true;
}

function splitRun(doc, run, value, editString) {
	const text = Array.from(stringValue(run, doc.text, 'content') ?? '');
	if (value >= text.length || leaves(run.parent).length >= MAX_RUNS) throw new Error('Choose a split point inside the run.');
	if (!canFlatten(run)) throw new Error('This run contains unsupported formatting.');
	const changes = contentEdit(doc, run, text.slice(value).join(''), editString);
	const copy = xml.applyEdits(doc.text.slice(run.s, run.e), changes.map(e => ({ start: e.start - run.s, end: e.end - run.s, text: e.text })));
	const indent = xml.indentOf(doc.text, run);
	const gap = indent === undefined ? '' : xml.eolOf(doc.text) + indent;
	return [...contentEdit(doc, run, text.slice(0, value).join(''), editString), { start: run.e, end: run.e, text: gap + copy }];
}

function editRun(doc, field, value, ops) {
	const { run, key } = field;
	if (field.split) return splitRun(doc, run, Number(value), ops.editString);
	if (field.attr === 'content') return contentEdit(doc, run, value, ops.editString);
	const attrs = child(run, 'attributes');
	const property = keyed(attrs, key);
	if (attrs && (hasReference(attrs) || elements(attrs).filter(kid => attr(kid, 'key') === key).length > 1)) throw new Error('The run has ambiguous attributes.');
	if (property && hasReference(property)) throw new Error('The run contains a reference.');
	const insert = spec => attrs ? ops.addChild(doc, attrs, spec) : ops.addChild(doc, run, { name: 'attributes', kids: [spec] });
	if (field.type === 'color') {
		const { spec, edits } = ops.propertyElement(doc, field, value);
		return [...edits, ...(attrs ? ops.setKeyed(doc, attrs, key, spec) : spec ? insert(spec) : [])];
	}
	if (field.tag) {
		if (property && (property.name !== field.tag || elements(property).length)) throw new Error('The run property has an unsupported representation.');
		const next = field.type === 'bool' ? (value === 'YES' ? '1' : '0') : value || field.def;
		if (key === 'NSParagraphStyle' && ['minimumLineHeight', 'maximumLineHeight'].includes(field.attr)) {
			const height = name => Number(field.attr === name ? next : property && attr(property, name));
			const max = height('maximumLineHeight');
			if (max > 0 && height('minimumLineHeight') > max) throw new Error('Minimum line height cannot exceed maximum line height.');
		}
		if (property) return xml.setAttr(doc.xml, property, field.attr, next);
		const values = key === 'NSParagraphStyle' ? { alignment: 'natural', lineBreakMode: 'wordWrapping', baseWritingDirection: 'natural' } : {};
		values[field.attr] = next;
		return insert({ name: field.tag, attrs: [['key', key], ...Object.entries(values)] });
	}
	if (field.attr === 'name' && !/^[A-Za-z0-9._-]{1,100}$/.test(value)) throw new Error('Enter a PostScript font name.');
	if (property) {
		if (property.name !== 'font' || elements(property).length) throw new Error('The font contains another object.');
		const edits = xml.setAttr(doc.xml, property, field.attr, value);
		if (field.attr === 'name') {
			if (attr(property, 'size') === undefined && fontSize(property)) edits.push(...xml.setAttr(doc.xml, property, 'size', fontSize(property)));
			edits.push(...xml.removeAttr(doc.xml, property, 'metaFont'));
		}
		return edits;
	}
	return insert({ name: 'font', attrs: [['key', key], ['size', field.attr === 'size' ? value : '17'], ['name', field.attr === 'name' ? value : systemFont]] });
}

function editTextField(doc, el, holder, field, value, ops) {
	if (field.run) {
		const owner = field.run.parent.parent;
		const active = flag(owner, 'text') ? xml.setAttr(doc.xml, owner, 'usesAttributedText', 'YES') : [];
		return [...active, ...editRun(doc, field, value, ops)];
	}
	const { rich: node, textKey: key } = field;
	if (node && !valid(holder, key, node)) throw new Error('The attributed string is ambiguous or contains an unsupported object.');
	const fragment = content => ({ name: 'fragment', attrs: [['content', content]] });
	if (node && !field.format) {
		const active = flag(holder, key) ? xml.setAttr(doc.xml, holder, 'usesAttributedText', 'YES') : [];
		const edits = leaves(node).length ? editRuns(doc, node, value, ops.editString) : ops.addChild(doc, node, fragment(value));
		return [...active, ...edits];
	}
	if (field.format && value !== 'attributed') {
		if (!node) return [];
		if (!canFlatten(node)) throw new Error('Plain text cannot preserve additional attributes on these runs.');
		const text = textValue(holder, doc.text, key);
		const edits = flag(holder, key) ? xml.removeAttr(doc.xml, holder, 'usesAttributedText') : [];
		if (field.childText) return [...edits, { start: node.s, end: node.e, text: xml.render({ name: 'string', attrs: [['key', key]], text }, '') }];
		return [...edits, ...xml.setAttr(doc.xml, holder, key, text), ...xml.removeElement(doc.xml, node)];
	}
	const text = field.format ? textValue(holder, doc.text, key) ?? '' : value;
	const spec = { name: 'attributedString', attrs: [['key', TEXT_KEYS[key]]], kids: [fragment(text)] };
	if (!holder) return ops.addHolder(doc, el, field, undefined, [spec]);
	// Interface Builder discards this particular configuration font on the next save.
	if (holder.name === 'buttonConfiguration' && keyed(holder, key + 'FontDescription')) {
		throw new Error('Reset the ' + key + ' font before switching to attributed text. Set the font on the individual runs.');
	}
	if (!safeText(holder, key) || keyed(holder, TEXT_KEYS[key])) throw new Error('This text contains other objects.');
	const string = keyed(holder, key);
	const edits = flag(holder, key) ? xml.setAttr(doc.xml, holder, 'usesAttributedText', 'YES') : [];
	if (string) {
		if (string.attrs.some(a => a.n !== 'key')) throw new Error('The string has additional metadata.');
		const indent = xml.indentOf(doc.text, string) ?? '';
		return [...edits, { start: string.s, end: string.e, text: xml.render(spec, indent, xml.eolOf(doc.text)).slice(indent.length) }];
	}
	return [...edits, ...xml.removeAttr(doc.xml, holder, key), ...ops.addChild(doc, holder, spec)];
}

module.exports = { textSections, textValue, textRuns, readTextField, editTextField };
