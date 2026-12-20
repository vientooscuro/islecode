'use strict';
// A UICollectionView owns one layout. Resolve it again for every command, whether the user selected
// the collection or the layout itself. The UI never sends a child ID or an XML tag for a mode change.
const xml = require('./xml');
const { frameOf } = require('./model');
const { ibNumber } = require('./format');
const { listParts } = require('./library');
const { insertSpec } = require('./scenes');
const { classOf } = require('./schema');
const { attr, elements } = xml;

const FLOW = 'collectionViewFlowLayout';
const CUSTOM = 'collectionViewLayout';
const CLASS = { customClass: 'Layout Class', customModule: 'Layout Module', customModuleProvider: 'Module Provider' };
const referenced = el => el.attrs.some(a => ['ref', 'reference', 'source', 'destination', 'target'].includes(a.n));

function layoutOf(doc, owner) {
	if (!doc.supported || doc.launchScreen || owner?.tag !== 'collectionView' || doc.objects.get(owner.id) !== owner ||
		doc.duplicates?.includes(owner.id) || doc.connections.has(owner.id) || doc.constraints.has(owner.id) ||
		referenced(owner.el) || attr(owner.el, CUSTOM) !== undefined) return;
	const matches = elements(owner.el).filter(el => attr(el, 'key') === CUSTOM || el.name.endsWith('Layout'));
	const node = matches[0];
	if (matches.length !== 1 || ![FLOW, CUSTOM].includes(node.name) || attr(node, 'key') !== CUSTOM || referenced(node)) return;
	const id = attr(node, 'id');
	const layout = id && doc.objects.get(id);
	if (!layout || layout.el !== node || layout.parent !== owner || doc.duplicates?.includes(id) || doc.connections.has(id) || doc.constraints.has(id)) return;
	return layout;
}

function layoutSections(doc, entry, sections) {
	const owner = entry.tag === 'collectionView' ? entry : entry.parent;
	const layout = layoutOf(doc, owner);
	if (!layout || (entry !== owner && entry !== layout)) return;
	const flow = layout.tag === FLOW;
	const mode = { id: 'layoutMode', label: 'Layout', type: 'enum', values: ['flow', 'custom'], required: true, layoutMode: flow ? 'flow' : 'custom' };
	const first = sections[0] ?? { section: 'Custom Layout', fields: [] };
	const fields = [mode];
	if (entry === owner) {
		const cls = classOf(layout.tag);
		const mirror = field => ({ ...field, layoutField: true, source: layout.el });
		if (!flow || layout.el.attrs.some(a => Object.hasOwn(CLASS, a.n))) {
			for (const field of cls.identity) {
				if (!Object.hasOwn(CLASS, field.attr)) continue;
				fields.push({ ...mirror(field), id: field.id.replace(/^custom/, 'layout'), label: CLASS[field.attr] });
			}
		}
		if (flow) sections.splice(1, 0, { ...cls.sections[0], fields: cls.sections[0].fields.map(mirror) });
	}
	sections[0] = { ...first, fields: [...fields, ...first.fields] };
}

function checkLayoutField(doc, entry, field, value) {
	const el = field.layoutField ? field.source : entry.el;
	const owner = field.layoutField ? entry : entry.parent;
	if (owner?.tag === 'collectionView' && layoutOf(doc, owner)?.el !== el) throw new Error('Select a collection with a unique layout.');
	if (Object.hasOwn(CLASS, field.attr) && elements(el).some(node => attr(node, 'key') === field.attr)) {
		throw new Error('This layout class or module has a nested value. Review it in XML before editing.');
	}
	if (field.attr === 'customClass' && value && !require('./codeconn').validClass(value)) throw new Error('Enter a valid layout class name.');
	if (field.attr === 'customModule' && value && !require('./codeconn').validIdent(value)) throw new Error('Enter a valid layout module name.');
	const key = field.under ?? field.sizeMode;
	if (!key) return;
	const matches = elements(el).filter(node => attr(node, 'key') === key);
	const node = matches[0];
	if (matches.length > 1 || attr(el, key) !== undefined || (node && (node.name !== 'size' || attr(node, 'id') !== undefined || referenced(node)))) {
		throw new Error('This layout size is ambiguous or references another object.');
	}
}

function flowTemplate(owner, layout) {
	const spec = listParts('collectionView', () => layout.id, 0, false).kids[0];
	// A prototype without a custom size records the dimensions that can be restored after a round trip.
	const cell = owner.children.find(item => item.tag === 'collectionViewCell' && !elements(item.el).some(node => attr(node, 'key') === 'customSize'));
	const frame = cell && frameOf(cell.el);
	if (frame && [frame.width, frame.height].every(n => n >= 1 && n <= 1e9)) {
		const item = spec.kids.find(kid => kid.attrs.some(([key, value]) => key === 'key' && value === 'itemSize'));
		item.attrs = item.attrs.map(([key, value]) => [key, key === 'key' ? value : ibNumber(frame[key])]);
	}
	return spec;
}

const unsupported = () => { throw new Error('Review additional or ambiguous layout metadata in XML before switching layouts.'); };
const RESET = {
	minimumLineSpacing: 'Set Min Line Spacing to 10', minimumInteritemSpacing: 'Set Min Item Spacing to 10',
	scrollDirection: 'Set Scroll Direction to Vertical', sectionInsetReference: 'Set Inset Reference to Content Inset',
};
const SIZE = { itemSize: 'Item', headerReferenceSize: 'Header', footerReferenceSize: 'Footer' };

// ibtool removes every flow-specific setting from a custom layout on save. Only drop values that
// can be reconstructed from the library defaults and the existing cell. Never discard a custom size.
function removeFlow(doc, layout, spec) {
	const edits = [];
	const defaults = new Map([...spec.attrs, ['scrollDirection', 'vertical'], ['sectionInsetReference', 'contentInset']]);
	for (const { n, v } of layout.attrs) {
		if (!Object.hasOwn(RESET, n)) continue;
		const expected = defaults.get(n);
		if (v !== expected && Number(v) !== Number(expected)) throw new Error(RESET[n] + ' in Flow Layout before choosing Custom.');
		edits.push(...xml.removeAttr(doc.xml, layout, n));
	}
	const sizes = new Map(spec.kids.map(kid => {
		const { key, ...values } = Object.fromEntries(kid.attrs);
		return [key, { name: kid.name, values }];
	}));
	sizes.set('estimatedItemSize', { name: 'size', values: { width: '0', height: '0' } });
	for (const child of elements(layout)) {
		if (['connections', 'userDefinedRuntimeAttributes'].includes(child.name)) continue;
		const key = attr(child, 'key');
		const shape = sizes.get(key);
		if (!shape || child.name !== shape.name || child.kids.length ||
			child.attrs.some(a => a.n !== 'key' && !Object.hasOwn(shape.values, a.n))) unsupported();
		sizes.delete(key);
		for (const [axis, expected] of Object.entries(shape.values)) {
			if (Number(attr(child, axis) ?? 0) === Number(expected)) continue;
			if (key === 'sectionInset') throw new Error('Reset Section Insets to zero in Flow Layout before choosing Custom.');
			if (key === 'estimatedItemSize') throw new Error('Set Estimate Size to None in Flow Layout before choosing Custom.');
			throw new Error(`Set ${SIZE[key]} ${axis === 'width' ? 'Width' : 'Height'} to ${expected} in Flow Layout before choosing Custom.`);
		}
		edits.push(...xml.removeElement(doc.xml, child));
	}
	return edits;
}

function editLayout(doc, entry, mode) {
	const owner = entry.tag === 'collectionView' ? entry : entry.parent;
	const layout = layoutOf(doc, owner);
	if (!layout || (layout !== entry && owner !== entry)) throw new Error('Select a collection with a unique layout.');
	if (!['flow', 'custom'].includes(mode)) throw new Error('Choose Flow or Custom.');
	const el = layout.el;
	const name = mode === 'flow' ? FLOW : CUSTOM;
	if (el.name === name) return [];
	for (const { n, v } of el.attrs) {
		if (['key', 'id', 'userLabel'].includes(n)) continue;
		if (Object.hasOwn(CLASS, n)) {
			if (v) throw new Error('Clear Layout Class, Layout Module and Module Provider in the collection inspector before switching layouts.');
		} else if (el.name !== FLOW || !Object.hasOwn(RESET, n)) unsupported();
	}
	const spec = flowTemplate(owner, layout);
	const rename = start => ({ start, end: start + el.name.length, text: name });
	const edits = [rename(el.s + 1)];
	if (!el.self) edits.push(rename(el.cs + 2));
	if (mode === 'custom') return [...edits, ...removeFlow(doc, el, spec)];
	const children = elements(el);
	if (children.some(child => !['connections', 'userDefinedRuntimeAttributes'].includes(child.name))) unsupported();
	const order = spec.attrs.map(([key]) => key);
	for (const [key, value] of spec.attrs) {
		if (key !== 'key' && key !== 'id') edits.push(...xml.setAttr(doc.xml, el, key, value, order));
	}
	const indent = (xml.indentOf(doc.text, el) ?? '') + '    ';
	const eol = xml.eolOf(doc.text);
	const raw = spec.kids.map(kid => xml.render(kid, indent, eol)).join(eol);
	edits.push(...insertSpec(doc, { ...el, name }, raw, 0));
	return edits;
}

module.exports = { layoutOf, layoutSections, checkLayoutField, editLayout };
