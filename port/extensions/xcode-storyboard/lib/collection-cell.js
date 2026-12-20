'use strict';
// IBUICollectionViewCell-Size.inspector uses two independent pieces of the archive. A custom size
// overrides both content view shapes. Without a size, the identified content view means Automatic.
const xml = require('./xml');
const { idFactory } = require('./scenes');
const { attr, elements } = xml;
const CONTENT = 'collectionViewCellContentView';
const unique = (doc, entry) => entry?.id && doc.objects.get(entry.id) === entry && !doc.duplicates?.includes(entry.id) &&
	!doc.connections.has(entry.id) && !doc.constraints.has(entry.id);
const referenced = el => el.attrs.some(a => ['ref', 'reference', 'target', 'source', 'destination'].includes(a.n));
const collectionCell = entry => entry?.tag === 'collectionViewCell' || entry?.tag === 'collectionViewFullScreenCell';
const isCollectionContent = entry => entry.tag === CONTENT ||
	(collectionCell(entry.parent) && attr(entry.el, 'key') === 'contentView');

// Keep the legacy view anonymous. The model indexes its subviews as direct children of the cell.
// A missing container is distinct from a malformed one in older standalone XIBs.
function collectionContent(doc, cell) {
	if (!collectionCell(cell) || !unique(doc, cell) || referenced(cell.el) || attr(cell.el, 'contentView') !== undefined) return null;
	const views = elements(cell.el).filter(el => attr(el, 'key') === 'contentView' || el.name === CONTENT);
	const el = views[0];
	if (!el) return doc.kind === 'xib' && !cell.parent ? undefined : null;
	if (views.length !== 1 || attr(el, 'key') !== 'contentView' || referenced(el)) return null;
	const id = attr(el, 'id');
	if (el.name === 'view' && id === undefined) return { ...cell, el, tag: el.name };
	const item = doc.objects.get(id);
	if (el.name !== CONTENT || !unique(doc, item) || item.parent !== cell || item.el !== el) return null;
	return item;
}

function cellSizeFields(doc, entry, sections) {
	const content = collectionContent(doc, entry);
	const sizes = elements(entry.el).filter(el => attr(el, 'key') === 'customSize');
	const size = sizes[0];
	const valid = doc.supported && !doc.launchScreen && content !== null && sizes.length <= 1 &&
		attr(entry.el, 'customSize') === undefined && (!size || (size.name === 'size' && !referenced(size) && attr(size, 'id') === undefined));
	const first = sections[0];
	const fields = valid ? [...first.fields] : first.fields.filter(f => !f.sizeMode && f.under !== 'customSize');
	if (valid && content) {
		const modern = content.tag === CONTENT;
		const index = fields.findIndex(f => f.sizeMode === 'customSize');
		fields[index] = {
			...fields[index], values: ['automatic', 'custom', 'default'], labels: { default: 'Default (Discouraged)' },
			required: true, cellContent: content, def: size ? 'custom' : modern ? 'automatic' : 'default',
		};
		if (size) fields.push({ id: 'usesContentView', label: 'Content View', type: 'bool', cellContent: content, def: modern });
	}
	sections[0] = { ...first, fields };
}

function checkDemotion(doc, content) {
	const keys = ['id', 'key', 'clipsSubviews', 'opaque', 'multipleTouchEnabled', 'contentMode', 'insetsLayoutMarginsFromSafeArea', 'hidden', 'tag', 'alpha'];
	if (content.el.attrs.some(a => !keys.includes(a.n)) ||
		elements(content.el).some(el => !['rect', 'autoresizingMask', 'subviews'].includes(el.name))) {
		throw new Error('This content view has its own settings. Keep Content View enabled or clear its custom properties, guides and constraints first.');
	}
	// The anonymous form has no ID. Check the original archive as it may contain references not indexed
	// as outlets or constraints. Only a downgrade pays for this traversal.
	const pending = [doc.root];
	while (pending.length) {
		const el = pending.pop();
		if (el.attrs.some(a => a.v === content.id && !(el === content.el && a.n === 'id'))) {
			throw new Error('The content view is referenced. Disconnect its outlets and constraints before choosing Default or disabling Content View.');
		}
		for (const kid of elements(el)) pending.push(kid);
	}
}

function editCellSize(doc, entry, field, value, editSize) {
	const content = field.cellContent;
	if (field.sizeMode && !field.values.includes(value)) throw new Error('Choose Automatic, Custom or Default.');
	if (value === 'custom') return editSize(doc, entry.el, field, value);
	const edits = field.sizeMode ? editSize(doc, entry.el, field, 'default') : [];
	const modern = value === 'automatic' || value === 'YES';
	if (modern === (content.tag === CONTENT)) return edits;
	if (!modern) checkDemotion(doc, content);
	const { el } = content;
	const text = modern ? CONTENT : 'view';
	const rename = start => ({ start, end: start + el.name.length, text });
	edits.push(rename(el.s + 1));
	if (!el.self) edits.push(rename(el.cs + 2));
	edits.push(...(modern ? xml.setAttr(doc.xml, el, 'id', idFactory(doc)()) : xml.removeAttr(doc.xml, el, 'id')));
	return edits;
}

module.exports = { collectionCell, collectionContent, isCollectionContent, cellSizeFields, editCellSize };
