'use strict';
const xml = require('./xml');
const { addScene, idFactory } = require('./scenes');
const { attr, childrenNamed } = xml;
const SUPPLEMENTARY = 'supplementaryViewController';
const COMPACT = 'compactViewController';
const MODES = {
	secondaryOnly: 'Secondary Only', beside: 'One Column Beside', over: 'One Column Overlay',
	twoBeside: 'Two Columns Beside', twoOver: 'Two Columns Overlay', twoDisplace: 'Two Columns Displace',
};
const BEHAVIORS = {
	tile: ['beside', 'twoBeside'],
	overlay: ['over', 'twoOver'],
	displace: ['beside', 'twoDisplace'],
};

const relation = (entry, key) => entry.connections.filter(c => c.kind === 'relationship' && c.relationship === key);

function style(entry) {
	if (relation(entry, SUPPLEMENTARY).length) return 'tripleColumn';
	return attr(entry.el, 'allowDoubleColumnStyle') === 'YES' ? 'doubleColumn' : 'unspecified';
}

// UISplitViewController.h limits the display modes of each column layout and split behavior.
function modes(layout, behavior) {
	const allowed = Object.hasOwn(BEHAVIORS, behavior) ? BEHAVIORS[behavior] : undefined;
	return ['automatic', ...Object.keys(MODES).filter(key => (layout === 'tripleColumn' || !key.startsWith('two')) &&
		(key === 'secondaryOnly' || !allowed || allowed.includes(key)))];
}

function splitFields(doc, entry) {
	const fields = [];
	if (doc.kind === 'storyboard' && !doc.launchScreen && entry.scene?.controller === entry) {
		fields.push(
			{ id: 'splitStyle', label: 'Style', type: 'enum', attr: 'allowDoubleColumnStyle', values: ['doubleColumn', 'tripleColumn', 'unspecified'], split: true, required: true },
			{ id: 'separateCompactController', label: 'Separate Compact Controller', type: 'bool', split: true },
		);
	}
	fields.push(
		{ id: 'preferredDisplayMode', label: 'Display Mode', type: 'enum', attr: 'preferredDisplayMode', split: true,
			values: modes(style(entry), attr(entry.el, 'behavior')), labels: MODES, required: true },
		{ id: 'preferredSplitBehavior', label: 'Behavior', type: 'enum', attr: 'behavior', split: true,
			values: ['automatic', 'tile', 'overlay', 'displace'], required: true },
	);
	return fields;
}

function readSplit(entry, field) {
	if (field.id === 'splitStyle') return style(entry);
	if (field.id === 'separateCompactController') return !!relation(entry, COMPACT).length;
	return attr(entry.el, field.attr) ?? 'automatic';
}

// A supplementary or compact column is a relationship segue. Keep the scene intact on disconnect.
function column(doc, entry, key, enabled) {
	const links = relation(entry, key);
	if (childrenNamed(entry.el, 'connections').length > 1 || links.length > 1 || doc.duplicates?.includes(entry.id)) {
		throw new Error('The split view controller relationships are ambiguous.');
	}
	const previous = links[0];
	if (!!previous === enabled) return [];
	if (previous) {
		if (previous.el.kids.length || previous.el.attrs.some(a => !['kind', 'relationship', 'destination', 'id'].includes(a.n))) {
			throw new Error('This column has a customized segue. Edit it in Connections first.');
		}
		return xml.removeElement(doc.xml, previous.el);
	}
	const nextId = idFactory(doc);
	const added = addScene(doc, 'viewController', nextId);
	const spec = { name: 'segue', attrs: [
		['destination', added.id], ['kind', 'relationship'], ['relationship', key], ['id', nextId()],
	] };
	return [...added.edits, ...require('./codeconn').addConnectionEdits(doc, entry, spec)];
}

function editSplit(doc, entry, field, value) {
	const el = entry.el;
	if (field.id === 'separateCompactController') return column(doc, entry, COMPACT, value === 'YES');
	if (!field.values.includes(value)) throw new Error('Choose a split view option.');
	const edits = [];
	if (field.id === 'splitStyle') {
		edits.push(...column(doc, entry, SUPPLEMENTARY, value === 'tripleColumn'));
		edits.push(...(value === 'unspecified' ? xml.removeAttr(doc.xml, el, field.attr) : xml.setAttr(doc.xml, el, field.attr, 'YES')));
	} else {
		edits.push(...(value === 'automatic' ? xml.removeAttr(doc.xml, el, field.attr) : xml.setAttr(doc.xml, el, field.attr, value)));
	}
	const mode = attr(el, 'preferredDisplayMode');
	if (field.id !== 'preferredDisplayMode' && Object.hasOwn(MODES, mode)) {
		const layout = field.id === 'splitStyle' ? value : style(entry);
		const behavior = field.attr === 'behavior' ? value : attr(el, 'behavior');
		if (!modes(layout, behavior).includes(mode)) edits.push(...xml.removeAttr(doc.xml, el, 'preferredDisplayMode'));
	}
	return edits;
}

module.exports = { splitFields, readSplit, editSplit };
