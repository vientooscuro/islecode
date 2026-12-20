'use strict';

const xml = require('./xml');
const { attr, elements } = xml;
const WEIGHTS = ['ultraLight', 'thin', 'light', 'regular', 'medium', 'semibold', 'bold', 'heavy', 'black'];
const SCALES = ['default', 'small', 'medium', 'large'];
const MODES = ['pointSize', 'font'];
const preferred = 'preferredSymbolConfiguration';
const keyOf = owner => owner.name === 'buttonConfiguration' ? preferred + 'ForImage' : preferred;
const keyed = (owner, key) => owner?.kids.find(node => node.t === 'e' && attr(node, 'key') === key);
const choice = (value, values) => values.includes(value) ? value : 'unspecified';

function symbolSections(entry) {
	const owners = [entry.el];
	if (entry.tag === 'button') {
		owners.length = 0;
		const all = elements(entry.el);
		for (const state of ['configuration', 'normal', 'highlighted', 'selected', 'disabled', 'focused']) {
			const matches = all.filter(node => attr(node, 'key') === state);
			if (matches.length === 1 && matches[0].name === (state === 'configuration' ? 'buttonConfiguration' : 'state')) owners.push(matches[0]);
		}
	}
	const sections = [];
	for (const owner of owners) {
		const state = attr(owner, 'key');
		const name = owner === entry.el ? '' : state === 'configuration' ? 'Configured' : state[0].toUpperCase() + state.slice(1);
		const prefix = !name || state === 'normal' ? 'symbol' : state + 'Symbol';
		const key = keyOf(owner);
		const matches = elements(owner).filter(node => attr(node, 'key') === key);
		const node = matches[0];
		if (matches.length > 1 || (node && node.name !== preferred) || attr(owner, key) !== undefined) continue;
		if (!node && !attr(owner, 'image') && !keyed(owner, 'image') &&
			!(entry.tag === 'imageView' && (attr(owner, 'highlightedImage') || keyed(owner, 'highlightedImage')))) continue;
		const mode = node && attr(node, 'configurationType');
		const field = (suffix, label, attr, options) => ({
			id: prefix + suffix, label, attr, symbolConfig: { owner, node, key }, ...options,
		});
		const select = values => ({ type: 'enum', required: true, values: ['unspecified', ...values] });
		const fields = [field('Mode', 'Configuration', 'configurationType', select(MODES))];
		if (mode === 'pointSize') fields.push(field('PointSize', 'Point Size', 'pointSize', { type: 'number', min: 1, max: 1000 }));
		if (mode === 'font') fields.push(field('Font', 'Font', undefined, { type: 'font', key: 'fontDescription' }));
		fields.push(field('Scale', 'Scale', 'scale', select(SCALES)), field('Weight', 'Weight', 'weight', select(WEIGHTS)));
		sections.push({ section: (name ? name + ' ' : '') + 'Symbol Configuration', fields });
	}
	return sections;
}

function readSymbol(field, readFont) {
	const { node } = field.symbolConfig;
	if (field.type === 'font') return readFont(keyed(node, field.key));
	const raw = node && attr(node, field.attr);
	return field.type === 'number' ? Number(raw ?? 17) : choice(raw, field.values);
}

// Switching size modes replaces either an attribute or a nested font, never the image reference.
function editSymbol(doc, field, value, { fontSpec, addChild, setKeyed }) {
	const { node, owner, key } = field.symbolConfig;
	if (field.type === 'enum' && !field.values.includes(value)) throw new Error('Choose a symbol configuration value.');
	const font = keyed(node, 'fontDescription');
	if (node && (node.attrs.some(a => !['key', 'configurationType', 'pointSize', 'weight', 'scale'].includes(a.n)) ||
		node.kids.some(k => k !== font && (k.t !== 't' || doc.text.slice(k.s, k.e).trim())) ||
		(font && (font.name !== 'fontDescription' || font.kids.length || font.attrs.some(a => !['key', 'style', 'type', 'name', 'family', 'weight', 'pointSize'].includes(a.n)))))) {
		throw new Error('The symbol configuration contains additional data.');
	}
	if (field.type === 'font' && value.kind !== 'default') return setKeyed(doc, node, field.key, fontSpec(field.key, value));
	const property = field.attr ?? 'configurationType';
	const next = property === 'configurationType' && field.type === 'font' ? 'unspecified' : value;
	const attrs = new Map(node?.attrs.map(a => [a.n, a.v]) ?? [['key', key]]);
	if (next === 'unspecified') attrs.delete(property);
	else attrs.set(property, next);
	if (property === 'configurationType') {
		if (next === 'pointSize') attrs.set('pointSize', '17');
		else attrs.delete('pointSize');
	}
	const useFont = attrs.get('configurationType') === 'font';
	if (attrs.size === 1 && (!font || property === 'configurationType')) return node ? xml.removeElement(doc.xml, node) : [];
	if (node && property !== 'configurationType') {
		return next === 'unspecified' ? xml.removeAttr(doc.xml, node, property) : xml.setAttr(doc.xml, node, property, next);
	}
	const spec = { name: preferred, attrs: [...attrs] };
	if (useFont) spec.kids = [fontSpec('fontDescription', { kind: 'style', style: 'UICTFontTextStyleBody' })];
	if (!node) {
		if (!owner.self && !doc.text.slice(owner.oe, owner.cs).includes('\n') && !elements(owner).some(kid => ['connections', 'variation'].includes(kid.name))) {
			return [{ start: owner.cs, end: owner.cs, text: xml.render(spec, '') }];
		}
		return addChild(doc, owner, spec);
	}
	const indent = xml.indentOf(doc.text, node) ?? '';
	return [{ start: node.s, end: node.e, text: xml.render(spec, indent, xml.eolOf(doc.text)).slice(indent.length) }];
}

function symbolStyle(owner) {
	const node = keyed(owner, keyOf(owner));
	if (node?.name !== preferred) return;
	const font = keyed(node, 'fontDescription');
	const base = font && (attr(font, 'type') === 'boldSystem' ? 'bold' : attr(font, 'weight'));
	const scale = attr(node, 'scale');
	const weight = attr(node, 'weight') ?? base;
	return {
		scale: SCALES.includes(scale) ? scale : undefined,
		weight: WEIGHTS.includes(weight) ? weight : undefined,
		size: attr(node, 'configurationType') === 'pointSize' ? Number(attr(node, 'pointSize') ?? 17) : undefined,
		font,
	};
}

module.exports = { symbolSections, readSymbol, editSymbol, symbolStyle, WEIGHTS };
