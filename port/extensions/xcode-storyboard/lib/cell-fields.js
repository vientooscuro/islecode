'use strict';
// The built-in slots of a UITableViewCell are references to subviews, not properties of the cell.
const xml = require('./xml');
const { classOf, CELL_STYLES } = require('./schema');
const { frameOf, num, stringProperty } = require('./model');
const { rectAttrs } = require('./format');
const { idFactory, insertSpec } = require('./scenes');
const { imageValue, symbolSpec } = require('./images');
const { attr, elements, childrenNamed } = xml;

const SLOTS = [
	['textLabel', 'Text Label', 'cell'],
	['detailTextLabel', 'Detail Label', 'cellDetail'],
	['imageView', 'Cell Image', 'cell'],
];
const CELL_REFS = SLOTS.map(([key]) => key);
const LABEL_FIELDS = ['text', 'font', 'textColor', 'textAlignment', 'numberOfLines', 'lineBreakMode', 'adjustsFontForContentSizeCategory'];

// A null result means that the value is present but cannot be identified unambiguously.
function listConfiguration(el) {
	const matches = elements(el).filter(node => node.name === 'listContentConfiguration' || attr(node, 'key') === 'contentConfiguration');
	const node = matches[0];
	if (attr(el, 'contentConfiguration') !== undefined || matches.length > 1 || (node &&
		(node.name !== 'listContentConfiguration' || attr(node, 'key') !== 'contentConfiguration' ||
			node.attrs.some(a => ['id', 'ref', 'reference', 'source', 'destination', 'target'].includes(a.n))))) return null;
	return node;
}

function listContentOf(el, source) {
	const node = listConfiguration(el);
	if (!node) return;
	const entry = { el: node, source };
	return {
		style: attr(node, 'style') ?? 'cell',
		text: stringProperty(entry, 'text'),
		secondaryText: stringProperty(entry, 'secondaryText'),
		image: imageValue(node),
		prefersSideBySideTextAndSecondaryText: attr(node, 'prefersSideBySideTextAndSecondaryText') === 'YES',
		imageToTextPadding: num(attr(node, 'imageToTextPadding'), 0),
		textToSecondaryTextHorizontalPadding: num(attr(node, 'textToSecondaryTextHorizontalPadding'), 0),
		textToSecondaryTextVerticalPadding: num(attr(node, 'textToSecondaryTextVerticalPadding'), 0),
	};
}

function slotOf(entry) {
	const content = entry.parent;
	const cell = content?.parent;
	if (content?.tag !== 'tableViewCellContentView' || cell?.tag !== 'tableViewCell') return;
	const keys = CELL_REFS.filter(key => attr(cell.el, key) === entry.id);
	if (keys.length) return { cell, keys };
}

function slotContainer(doc, entry) {
	const containers = elements(entry.el).filter(kid => attr(kid, 'key') === 'contentView');
	if (containers.length !== 1 || doc.duplicates?.includes(entry.id) || attr(entry.el, 'contentView') !== undefined) return;
	const content = entry.children.find(kid => kid.el === containers[0] && kid.tag === 'tableViewCellContentView');
	if (!content || !content.id || doc.duplicates?.includes(content.id) || (attr(content.el, 'tableViewCell') ?? entry.id) !== entry.id) return;
	const subviews = childrenNamed(content.el, 'subviews');
	if (subviews.length > 1 || subviews[0]?.attrs.length) return;
	return { content, holder: subviews[0] };
}

function cellSections(doc, entry) {
	const container = slotContainer(doc, entry);
	if (!container) return [];
	const { content, holder } = container;
	const style = attr(entry.el, 'style');
	const sections = [];
	for (const [ref, section, prefix] of SLOTS) {
		const id = attr(entry.el, ref);
		const image = ref === 'imageView';
		if (id === undefined) {
			if (!CELL_STYLES.includes(style) || (ref === 'detailTextLabel' && style === 'IBUITableViewCellStyleDefault')) continue;
			if (image && style === 'IBUITableViewCellStyleValue2') continue;
			if (elements(entry.el).some(kid => attr(kid, 'key') === ref)) continue;
			const newSlot = { ref, content, holder, style };
			const fields = image ? [
				{ id: 'cellImage', type: 'string', label: 'Image', newSlot },
				{ id: 'cellImageSystemName', type: 'string', label: 'Image SF Symbol', newSlot, imageEdit: 'symbol' },
			] : [{ id: prefix + 'Text', type: 'text', label: 'Text', newSlot }];
			sections.push({ section, fields });
			continue;
		}
		const target = doc.objects.get(id);
		if (!target || target.parent !== content || target.el.parent !== holder || doc.duplicates?.includes(id)) continue;
		if (target.tag !== (image ? 'imageView' : 'label') || slotOf(target)?.keys.length !== 1) continue;
		const names = image ? ['image', 'highlightedImage'] : LABEL_FIELDS;
		const fields = classOf(target.tag).sections[0].fields.filter(field => names.includes(field.id));
		sections.push({ section, fields: fields.map(field => ({
			...field, source: target.el, id: prefix + field.id[0].toUpperCase() + field.id.slice(1),
		})) });
	}
	return sections;
}

// IB computes final frames from the style. Give the new subview a usable frame without changing any
// authored frames, constraints or custom views that were already in the content view.
function initialFrame(entry, slot) {
	const { width, height } = frameOf(slot.content.el) ?? frameOf(entry.el) ?? { width: 320, height: 44 };
	const inset = Math.min(16, Math.max(0, width / 8));
	const size = Math.max(1, Math.min(32, height, width - inset * 2));
	if (slot.ref === 'imageView') return { x: inset, y: (height - size) / 2, width: size, height: size };
	const x = inset + (slot.withImage || attr(entry.el, 'imageView') ? size + 8 : 0);
	const usable = Math.max(1, width - x - inset);
	const detail = slot.ref === 'detailTextLabel';
	if (slot.style === 'IBUITableViewCellStyleSubtitle') return { x, y: detail ? height / 2 : 0, width: usable, height: height / 2 };
	if (slot.style === 'IBUITableViewCellStyleDefault') return { x, y: 0, width: usable, height };
	const split = usable * (slot.style === 'IBUITableViewCellStyleValue2' ? 0.35 : 0.5);
	return { x: x + (detail ? split : 0), y: 0, width: detail ? usable - split : split, height };
}

function slotSpec(entry, slot, id, value) {
	const attrs = [['opaque', 'NO'], ['userInteractionEnabled', 'NO']];
	const kids = [
		{ name: 'rect', attrs: [['key', 'frame'], ...rectAttrs(initialFrame(entry, slot))] },
		{ name: 'autoresizingMask', attrs: [['key', 'autoresizingMask']] },
	];
	const image = slot.ref === 'imageView';
	if (image) {
		attrs.push(['contentMode', 'scaleAspectFit']);
		if (value.symbol) {
			const symbol = symbolSpec('image', value.image);
			if (value.symbolScale) symbol.attrs.push(['symbolScale', value.symbolScale]);
			kids.push(symbol);
		} else attrs.push(['image', value.image]);
	} else {
		const right = slot.style === (slot.ref === 'textLabel' ? 'IBUITableViewCellStyleValue2' : 'IBUITableViewCellStyleValue1');
		attrs.push(['contentMode', 'left'], ['text', value], ['textAlignment', right ? 'right' : 'natural'], ['lineBreakMode', 'tailTruncation']);
		kids.push({ name: 'fontDescription', attrs: [['key', 'fontDescription'], ['type', 'system'], ['pointSize', '0.0']] });
	}
	attrs.push(['id', id]);
	return { name: image ? 'imageView' : 'label', attrs, kids };
}

// Insert all restored labels and the image together. Separate insertions into an empty holder would overlap.
function addCellSlots(doc, entry, slot, values) {
	const nextId = idFactory(doc);
	const edits = [];
	const kids = [];
	for (const [ref, value] of Object.entries(values)) {
		if (!value) continue;
		const id = nextId();
		kids.push(slotSpec(entry, { ...slot, ref, withImage: !!values.imageView }, id, value));
		edits.push(...xml.setAttr(doc.xml, entry.el, ref, id));
	}
	if (!kids.length) return [];
	if (slot.holder) {
		const indent = (xml.indentOf(doc.text, slot.holder) ?? '') + '    ';
		const eol = xml.eolOf(doc.text);
		const raw = kids.map(spec => xml.render(spec, indent, eol)).join(eol);
		return [...edits, ...insertSpec(doc, slot.holder, raw)];
	}
	const before = elements(slot.content.el).findIndex(kid => !['rect', 'autoresizingMask'].includes(kid.name));
	return [...edits, ...insertSpec(doc, slot.content.el, { name: 'subviews', kids }, before < 0 ? undefined : before)];
}

function addCellSlot(doc, entry, field, value) {
	if (!value) return [];
	const { ref } = field.newSlot;
	const content = ref === 'imageView' ? { image: value, symbol: field.imageEdit === 'symbol' } : value;
	return addCellSlots(doc, entry, field.newSlot, { [ref]: content });
}

module.exports = { CELL_REFS, slotOf, slotContainer, cellSections, addCellSlot, addCellSlots, listConfiguration, listContentOf };
