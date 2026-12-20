'use strict';
// A keyed view belongs directly to its owner. Once created it has its own inspector and can be
// removed through Delete, which also handles outlets, constraints and references to its descendants.
const xml = require('./xml');
const { ibNumber, rectAttrs } = require('./format');
const { frameOf } = require('./model');
const { make, SIZES } = require('./library');
const { idFactory, insertSpec } = require('./scenes');
const { prototypeHost } = require('./table');
const { attr, elements } = xml;
const STRETCH = ['view', 'label', 'imageView', 'button', 'stackView', 'visualEffectView'];
const TYPES = [...STRETCH, 'segmentedControl', 'textField', 'searchBar', 'switch', 'slider', 'stepper', 'activityIndicatorView', 'progressView', 'pageControl'];
const SLOTS = {
	tableView: { tableHeaderView: 'Header View', tableFooterView: 'Footer View' },
	collectionView: { sectionHeaderView: 'Section Header', sectionFooterView: 'Section Footer', backgroundView: 'Background View' },
	navigationItem: { titleView: 'Title View' },
	barButtonItem: { customView: 'Custom View' },
};
const referenced = el => el.attrs.some(a => ['ref', 'reference', 'source', 'destination', 'target'].includes(a.n));
const available = (el, key) => attr(el, key) === undefined && !elements(el).some(kid => kid.name === key || attr(kid, 'key') === key);

function supplementarySlot(doc, owner, key) {
	if (!prototypeHost(doc, owner) || attr(owner.el, 'collectionViewLayout') !== undefined) return;
	const layouts = elements(owner.el).filter(el => attr(el, 'key') === 'collectionViewLayout' || el.name.endsWith('Layout'));
	const layout = layouts[0];
	if (layouts.length !== 1 || layout.name !== 'collectionViewFlowLayout' || attr(layout, 'key') !== 'collectionViewLayout' || referenced(layout)) return;
	const id = attr(layout, 'id');
	if (!id || doc.duplicates?.includes(id) || doc.objects.get(id)?.el !== layout) return;
	const direction = attr(layout, 'scrollDirection') ?? 'vertical';
	if (!['vertical', 'horizontal'].includes(direction)) return;
	const header = key === 'sectionHeaderView';
	const sizeKey = header ? 'headerReferenceSize' : 'footerReferenceSize';
	const sizes = elements(layout).filter(el => attr(el, 'key') === sizeKey);
	const size = sizes[0];
	if (sizes.length > 1 || attr(layout, sizeKey) !== undefined) return;
	if (size && (size.name !== 'size' || attr(size, 'id') !== undefined || referenced(size) || elements(size).length)) return;
	const dimensions = { width: 0, height: 0 };
	for (const axis of ['width', 'height']) {
		const value = size ? Number(attr(size, axis) ?? 0) : 0;
		if (!Number.isFinite(value) || value < 0) return;
		dimensions[axis] = value;
	}
	return { layout, size, sizeKey, dimensions, horizontal: direction === 'horizontal', identifier: header ? 'Header' : 'Footer' };
}

function viewSlotSection(doc, entry) {
	if (!Object.hasOwn(SLOTS, entry.tag) || !doc.supported || doc.launchScreen || doc.duplicates?.includes(entry.id) || referenced(entry.el)) return;
	if (entry.tag === 'barButtonItem' && (attr(entry.el, 'key') === 'backBarButtonItem' || !available(entry.el, 'systemItem'))) return;
	const fields = [];
	const collection = entry.tag === 'collectionView';
	for (const [id, label] of Object.entries(SLOTS[entry.tag])) {
		if (!available(entry.el, id)) continue;
		const supplementary = collection && id !== 'backgroundView';
		const viewSlot = supplementary ? supplementarySlot(doc, entry, id) : true;
		if (!viewSlot) continue;
		const values = supplementary ? ['none', 'collectionReusableView'] : ['none', ...(id === 'backgroundView' ? STRETCH : TYPES)];
		fields.push({ id, label, type: 'enum', values, def: 'none', viewSlot });
	}
	if (fields.length) return { section: collection ? 'Supplementary Views' : 'Custom Views', fields };
}

function supplementaryView(doc, owner, slot, id, edits) {
	const { layout, size, sizeKey, dimensions, horizontal, identifier } = slot;
	const axis = horizontal ? 'width' : 'height';
	// A zero length on the scrolling axis prevents a flow layout from requesting the view.
	const length = dimensions[axis] || 44;
	if (!dimensions[axis]) {
		if (size) edits.push(...xml.setAttr(doc.xml, size, axis, ibNumber(length)));
		else edits.push(...insertSpec(doc, layout, { name: 'size', attrs: [
			['key', sizeKey], ['width', ibNumber(horizontal ? length : 0)], ['height', ibNumber(horizontal ? 0 : length)],
		] }));
	}
	const used = new Set(owner.children.map(kid => attr(kid.el, 'reuseIdentifier')));
	let reuse = identifier;
	for (let suffix = 2; used.has(reuse); suffix++) reuse = identifier + suffix;
	const frame = frameOf(owner.el);
	const width = horizontal ? length : frame?.width || 320;
	const height = horizontal ? frame?.height || 240 : length;
	return {
		name: 'collectionReusableView', attrs: [['contentMode', 'scaleToFill'], ['reuseIdentifier', reuse], ['id', id]],
		kids: [rect(width, height), mask()],
	};
}

const rect = (width, height) => ({ name: 'rect', attrs: [['key', 'frame'], ...rectAttrs({ x: 0, y: 0, width, height })] });
const mask = (fixed = false, background = false) => ({
	name: 'autoresizingMask', attrs: [['key', 'autoresizingMask'], [fixed ? 'flexibleMaxX' : 'widthSizable', 'YES'], [background ? 'heightSizable' : 'flexibleMaxY', 'YES']],
});

function customView(owner, key, kind, id, nextId) {
	const spec = make(kind, id, { x: 0, y: 0 }, nextId);
	const frame = frameOf(owner.el);
	const [naturalWidth, naturalHeight] = SIZES[kind];
	const fixed = ['switch', 'stepper', 'activityIndicatorView'].includes(kind);
	const width = fixed ? naturalWidth : key === 'titleView' ? 160 : key === 'customView' ? 92 : frame?.width || 320;
	const height = !STRETCH.includes(kind) ? naturalHeight : key === 'backgroundView' ? frame?.height || 240 : owner.tag === 'tableView' ? 44 : 36;
	spec.attrs = spec.attrs.filter(([name]) => !['fixedFrame', 'translatesAutoresizingMaskIntoConstraints'].includes(name));
	const others = spec.kids.filter(kid => !['rect', 'autoresizingMask'].includes(kid.name));
	if (kind === 'visualEffectView') others.find(kid => kid.name === 'view').kids = [rect(width, height)];
	spec.kids = [rect(width, height), mask(fixed, key === 'backgroundView'), ...others];
	return spec;
}

function addViewSlot(doc, owner, field, kind) {
	if (!kind || !field.values.includes(kind)) throw new Error('Choose a view type.');
	if (kind === 'none') return [];
	const edits = [];
	const nextId = idFactory(doc);
	const spec = kind === 'collectionReusableView' ? supplementaryView(doc, owner, field.viewSlot, nextId(), edits) :
		customView(owner, field.id, kind, nextId(), nextId);
	// Two reusable views would otherwise have indistinguishable names in the outline.
	spec.attrs.unshift(['key', field.id], ['userLabel', field.label]);
	const before = elements(owner.el).findIndex(kid => ['prototypes', 'sections', 'userDefinedRuntimeAttributes', 'connections', 'variation'].includes(kid.name));
	edits.push(...insertSpec(doc, owner.el, spec, before < 0 ? undefined : before));
	return edits;
}

module.exports = { viewSlotSection, addViewSlot };
