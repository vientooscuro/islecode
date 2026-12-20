'use strict';
// The built-in slots of a UITableViewCell are references to subviews, not properties of the cell.
const xml = require('./xml');
const { classOf, CELL_STYLES } = require('./schema');
const { frameOf } = require('./model');
const { rectAttrs } = require('./format');
const { idFactory, insertSpec } = require('./scenes');
const { symbolSpec } = require('./images');
const { attr, elements, childrenNamed } = xml;

const SLOTS = [
	['textLabel', 'Text Label', 'cell'],
	['detailTextLabel', 'Detail Label', 'cellDetail'],
	['imageView', 'Cell Image', 'cell'],
];
const CELL_REFS = SLOTS.map(([key]) => key);
const LABEL_FIELDS = ['text', 'font', 'textColor', 'textAlignment', 'numberOfLines', 'lineBreakMode', 'adjustsFontForContentSizeCategory'];

function slotOf(entry) {
	const content = entry.parent;
	const cell = content?.parent;
	if (content?.tag !== 'tableViewCellContentView' || cell?.tag !== 'tableViewCell') return;
	const keys = CELL_REFS.filter(key => attr(cell.el, key) === entry.id);
	if (keys.length) return { cell, keys };
}

function cellSections(doc, entry) {
	const containers = elements(entry.el).filter(kid => attr(kid, 'key') === 'contentView');
	if (containers.length !== 1 || doc.duplicates?.includes(entry.id)) return [];
	const content = entry.children.find(kid => kid.el === containers[0] && kid.tag === 'tableViewCellContentView');
	if (!content || !content.id || doc.duplicates?.includes(content.id) || (attr(content.el, 'tableViewCell') ?? entry.id) !== entry.id) return [];
	const subviews = childrenNamed(content.el, 'subviews');
	if (subviews.length > 1 || subviews[0]?.attrs.length) return [];
	const style = attr(entry.el, 'style');
	const sections = [];
	for (const [ref, section, prefix] of SLOTS) {
		const id = attr(entry.el, ref);
		const image = ref === 'imageView';
		if (id === undefined) {
			if (!CELL_STYLES.includes(style) || (ref === 'detailTextLabel' && style === 'IBUITableViewCellStyleDefault')) continue;
			if (image && style === 'IBUITableViewCellStyleValue2') continue;
			if (elements(entry.el).some(kid => attr(kid, 'key') === ref)) continue;
			const newSlot = { ref, content, holder: subviews[0], style };
			const fields = image ? [
				{ id: 'cellImage', type: 'string', label: 'Image', newSlot },
				{ id: 'cellImageSystemName', type: 'string', label: 'Image SF Symbol', newSlot, imageEdit: 'symbol' },
			] : [{ id: prefix + 'Text', type: 'text', label: 'Text', newSlot }];
			sections.push({ section, fields });
			continue;
		}
		const target = doc.objects.get(id);
		if (!target || target.parent !== content || target.el.parent !== subviews[0] || doc.duplicates?.includes(id)) continue;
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
	const x = inset + (attr(entry.el, 'imageView') ? size + 8 : 0);
	const usable = Math.max(1, width - x - inset);
	const detail = slot.ref === 'detailTextLabel';
	if (slot.style === 'IBUITableViewCellStyleSubtitle') return { x, y: detail ? height / 2 : 0, width: usable, height: height / 2 };
	if (slot.style === 'IBUITableViewCellStyleDefault') return { x, y: 0, width: usable, height };
	const split = usable * (slot.style === 'IBUITableViewCellStyleValue2' ? 0.35 : 0.5);
	return { x: x + (detail ? split : 0), y: 0, width: detail ? usable - split : split, height };
}

function addCellSlot(doc, entry, field, value) {
	if (!value) return [];
	const slot = field.newSlot;
	const id = idFactory(doc)();
	const attrs = [['opaque', 'NO'], ['userInteractionEnabled', 'NO']];
	const kids = [
		{ name: 'rect', attrs: [['key', 'frame'], ...rectAttrs(initialFrame(entry, slot))] },
		{ name: 'autoresizingMask', attrs: [['key', 'autoresizingMask']] },
	];
	const image = slot.ref === 'imageView';
	if (image) {
		attrs.push(['contentMode', 'scaleAspectFit']);
		if (field.imageEdit === 'symbol') kids.push(symbolSpec('image', value));
		else attrs.push(['image', value]);
	} else {
		const right = slot.style === (slot.ref === 'textLabel' ? 'IBUITableViewCellStyleValue2' : 'IBUITableViewCellStyleValue1');
		attrs.push(['contentMode', 'left'], ['text', value], ['textAlignment', right ? 'right' : 'natural'], ['lineBreakMode', 'tailTruncation']);
		kids.push({ name: 'fontDescription', attrs: [['key', 'fontDescription'], ['type', 'system'], ['pointSize', '0.0']] });
	}
	attrs.push(['id', id]);
	const spec = { name: image ? 'imageView' : 'label', attrs, kids };
	const edits = xml.setAttr(doc.xml, entry.el, slot.ref, id);
	if (slot.holder) return [...edits, ...insertSpec(doc, slot.holder, spec)];
	const before = elements(slot.content.el).findIndex(kid => !['rect', 'autoresizingMask'].includes(kid.name));
	return [...edits, ...insertSpec(doc, slot.content.el, { name: 'subviews', kids: [spec] }, before < 0 ? undefined : before)];
}

module.exports = { CELL_REFS, slotOf, cellSections, addCellSlot };
