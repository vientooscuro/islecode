'use strict';
// UIListContentConfiguration and the built-in UILabel/UIImageView slots are mutually exclusive.
// ibtool silently drops the configuration on a prototype, even though importing a style succeeds.
const xml = require('./xml');
const { CELL_STYLES } = require('./schema');
const { stringProperty } = require('./model');
const { imageValue, symbolSpec } = require('./images');
const { CELL_REFS, slotContainer, listConfiguration, listContentOf, addCellSlots } = require('./cell-fields');
const { staticHost } = require('./table');
const { attr, elements } = xml;

const STYLES = {
	cell: 'Cell', subtitleCell: 'Subtitle Cell', valueCell: 'Value Cell',
	plainHeader: 'Plain Header', plainFooter: 'Plain Footer', groupedHeader: 'Grouped Header', groupedFooter: 'Grouped Footer',
	sidebarCell: 'Sidebar Cell', sidebarSubtitleCell: 'Sidebar Subtitle Cell', sidebarHeader: 'Sidebar Header',
	accompaniedSidebarCell: 'Accompanied Sidebar Cell', accompaniedSidebarSubtitleCell: 'Accompanied Sidebar Subtitle Cell',
};
const LABELS = {
	'': 'Custom', IBUITableViewCellStyleDefault: 'Basic', IBUITableViewCellStyleValue1: 'Right Detail',
	IBUITableViewCellStyleValue2: 'Left Detail', IBUITableViewCellStyleSubtitle: 'Subtitle', ...STYLES,
};
const SIDE = 'prefersSideBySideTextAndSecondaryText';
const PADDING = ['imageToTextPadding', 'textToSecondaryTextHorizontalPadding', 'textToSecondaryTextVerticalPadding'];
const has = (node, key) => attr(node, key) !== undefined || elements(node).some(kid => attr(kid, 'key') === key);
const simple = (el, keys) => el.attrs.every(a => keys.includes(a.n)) && el.kids.length === 0;
const blank = (doc, node) => node.t === 't' && !doc.text.slice(node.s, node.e).trim();
const stringNode = (doc, node) => node.name === 'string' && node.attrs.length === 1 &&
	node.kids.every(kid => kid.t === 't' && !doc.text.startsWith('<![CDATA[', kid.s));

function contentSections(doc, node) {
	const editable = key => {
		const matches = elements(node).filter(kid => attr(kid, 'key') === key);
		return !matches.length || (matches.length === 1 && attr(node, key) === undefined &&
			(key === 'image' ? matches[0].name === 'imageReference' : ['text', 'secondaryText'].includes(key) && stringNode(doc, matches[0])));
	};
	const fields = [
		{ id: 'configurationText', type: 'text', label: 'Text', attr: 'text' },
		{ id: 'configurationSecondaryText', type: 'text', label: 'Secondary Text', attr: 'secondaryText' },
		{ id: 'configurationImage', type: 'string', label: 'Image', attr: 'image' },
		{ id: SIDE, type: 'bool', label: 'Side by Side Text', attr: SIDE },
		...PADDING.map((id, index) => ({ id, type: 'number', label: ['Image to Text', 'Text Horizontal', 'Text Vertical'][index], attr: id, step: 0.5, def: 0 })),
	];
	const present = entries => entries.filter(field => editable(field.attr)).map(field => ({ ...field, source: node }));
	return [
		{ section: 'Content Configuration', fields: present(fields.slice(0, 4)) },
		{ section: 'Padding', fields: present(fields.slice(4)) },
	];
}

function listInspector(doc, entry) {
	const { el, parent, id } = entry;
	const config = listConfiguration(el);
	const row = el.parent.name === 'cells' && parent?.tag === 'tableViewSection' && !doc.duplicates?.includes(parent.id) && staticHost(doc, parent);
	// Xcode offers new list styles for static rows. It also preserves existing configurations in standalone XIB cells.
	const standalone = doc.kind === 'xib' && el.parent.name === 'objects' && !!config;
	const enabled = doc.supported && !doc.launchScreen && (row || standalone) && doc.objects.get(id) === entry && !doc.duplicates?.includes(id) &&
		!doc.connections.has(id) && !doc.constraints.has(id);
	if (!enabled && config === undefined) return;
	const current = config ? attr(config, 'style') ?? 'cell' : attr(el, 'style') ?? '';
	const known = config ? Object.hasOwn(STYLES, current) : !current || CELL_STYLES.includes(current);
	if (!enabled || !known || config === null || elements(config ?? el).some(kid => attr(kid, 'key') === 'style') ||
		(config && (has(el, 'style') || CELL_REFS.some(key => has(el, key))))) {
		return { sections: [] };
	}
	const style = {
		id: 'style', type: 'enum', label: 'Style', attr: 'style', listStyle: true, current,
		values: ['', ...CELL_STYLES, ...Object.keys(STYLES)], labels: LABELS, required: true,
	};
	return { style, sections: config && contentSections(doc, config) };
}

function checkImage(node) {
	return node.name === 'imageReference' && simple(node, ['key', 'image', 'catalog', 'symbolScale']) &&
		!!attr(node, 'image') && [undefined, 'system'].includes(attr(node, 'catalog')) &&
		(attr(node, 'symbolScale') === undefined || (attr(node, 'catalog') === 'system' && ['default', 'small', 'medium', 'large'].includes(attr(node, 'symbolScale'))));
}

// Only the standard views generated for the four legacy styles can be removed. A configured cell cannot
// retain a label's class, color, font override, constraint or arbitrary nested metadata.
function transferableSlot(doc, target, ref, style) {
	const image = ref === 'imageView';
	const detail = ref === 'detailTextLabel';
	const right = style === (detail ? 'IBUITableViewCellStyleValue1' : 'IBUITableViewCellStyleValue2');
	const pointSize = style === 'IBUITableViewCellStyleValue2' ? 13 : detail && style === 'IBUITableViewCellStyleSubtitle' ? 15 : 0;
	const allowed = {
		opaque: 'NO', multipleTouchEnabled: 'YES', userInteractionEnabled: 'NO', insetsLayoutMarginsFromSafeArea: 'NO',
		...(image ? { clipsSubviews: 'YES', catalog: 'system' } : {
			contentMode: 'left', textAlignment: right ? 'right' : 'natural', lineBreakMode: 'tailTruncation',
			baselineAdjustment: 'alignBaselines', adjustsFontSizeToFit: 'NO', numberOfLines: '1',
		}),
	};
	const key = image ? 'image' : 'text';
	const seen = new Set();
	for (const { n, v } of target.attrs) {
		if (n === 'id') continue;
		if (n === key) seen.add(key);
		else if (image && n === 'contentMode' && ['scaleAspectFit', 'scaleToFill'].includes(v)) continue;
		else if (image && n === 'symbolScale' && attr(target, 'catalog') === 'system' && ['default', 'small', 'medium', 'large'].includes(v)) continue;
		else if (!Object.hasOwn(allowed, n) || allowed[n] !== v) return false;
	}
	for (const child of target.kids) {
		if (blank(doc, child)) continue;
		if (child.t !== 'e') return false;
		const k = attr(child, 'key');
		if (!k || seen.has(k)) return false;
		seen.add(k);
		if (k === 'frame' && child.name === 'rect' && simple(child, ['key', 'x', 'y', 'width', 'height'])) continue;
		if (k === 'autoresizingMask' && child.name === k && simple(child, ['key'])) continue;
		if (k === key && (image ? checkImage(child) : stringNode(doc, child))) continue;
		if (!image && ['textColor', 'highlightedColor'].includes(k) && child.name === 'nil' && simple(child, ['key'])) continue;
		if (!image && k === 'fontDescription' && child.name === k && simple(child, ['key', 'type', 'pointSize']) &&
			attr(child, 'type') === 'system' && [0, pointSize].includes(Number(attr(child, 'pointSize')))) continue;
		return false;
	}
	return !image || !!imageValue(target);
}

function moveSlots(doc, entry) {
	const { el } = entry;
	const style = attr(el, 'style');
	const ids = new Set();
	const values = {};
	const edits = [];
	const container = slotContainer(doc, entry);
	for (const ref of CELL_REFS) {
		if (!has(el, ref)) continue;
		const id = attr(el, ref);
		const target = doc.objects.get(id);
		const image = ref === 'imageView';
		if (!target || !container || !container.holder || ids.has(id) || doc.duplicates?.includes(id) ||
			target.parent !== container.content || target.el.parent !== container.holder || target.tag !== (image ? 'imageView' : 'label') ||
			elements(el).some(node => attr(node, 'key') === ref)) throw new Error('The cell has an ambiguous built-in view. Check its references in XML.');
		if (!transferableSlot(doc, target.el, ref, style)) {
			throw new Error(`The ${image ? 'image view' : 'label'} has custom formatting or metadata. Reset it to the standard appearance before changing styles.`);
		}
		ids.add(id);
		if (image) values.image = imageValue(target.el);
		else values[ref === 'textLabel' ? 'text' : 'secondaryText'] = stringProperty(target, 'text');
		edits.push(...xml.removeAttr(doc.xml, el, ref));
	}
	if (!ids.size) return { edits, values };
	// Check outside references only on a destructive style conversion, never when inspecting a row.
	const pending = [doc.root];
	while (pending.length) {
		const node = pending.pop();
		for (const { n, v } of node.attrs) {
			if (!ids.has(v) || (n === 'id' && doc.objects.get(v)?.el === node) || (node === el && CELL_REFS.includes(n))) continue;
			throw new Error('A built-in cell view is referenced elsewhere. Remove its connections and constraints before changing styles.');
		}
		for (const kid of elements(node)) pending.push(kid);
	}
	const { holder } = container;
	if (holder.kids.every(kid => blank(doc, kid) || (kid.t === 'e' && ids.has(attr(kid, 'id'))))) {
		edits.push(...xml.removeElement(doc.xml, holder));
	} else {
		for (const id of ids) edits.push(...xml.removeElement(doc.xml, doc.objects.get(id).el));
	}
	return { edits, values };
}

function configure(doc, entry, style, addChild) {
	const { edits, values } = moveSlots(doc, entry);
	if (!Object.keys(values).length) {
		values.text = 'Title';
		values.secondaryText = /subtitle/i.test(style) ? 'Subtitle' : 'Detail';
	}
	const attrs = [['key', 'contentConfiguration'], ['style', style === 'cell' ? undefined : style],
		['text', values.text], ['secondaryText', values.secondaryText]];
	const kids = [];
	if (values.image?.symbol) {
		const symbol = symbolSpec('image', values.image.image);
		if (values.image.symbolScale) symbol.attrs.push(['symbolScale', values.image.symbolScale]);
		kids.push(symbol);
	} else if (values.image) attrs.push(['image', values.image.image]);
	return [...edits, ...xml.removeAttr(doc.xml, entry.el, 'style'), ...addChild(doc, entry.el, { name: 'listContentConfiguration', attrs, kids })];
}

function restore(doc, entry, config, style) {
	const values = listContentOf(entry.el, doc.text);
	const unsupported = () => { throw new Error('The configuration has additional properties or metadata. Review it in XML before changing styles.'); };
	const names = new Set();
	for (const { n, v } of config.attrs) {
		names.add(n);
		if (PADDING.includes(n)) {
			if (Number(v) !== 0) throw new Error('Reset all Padding values to zero before switching to a legacy style.');
		} else if (n === SIDE) {
			if (v !== 'NO') throw new Error('Turn off Side by Side Text before switching to a legacy style.');
		} else if (!['key', 'style', 'text', 'secondaryText', 'image'].includes(n)) unsupported();
	}
	for (const node of config.kids) {
		if (blank(doc, node)) continue;
		if (node.t !== 'e') unsupported();
		const key = attr(node, 'key');
		if (names.has(key) || !(key === 'image' ? checkImage(node) : ['text', 'secondaryText'].includes(key) && stringNode(doc, node))) unsupported();
		names.add(key);
	}
	if (!style && (values.text || values.secondaryText || values.image)) throw new Error('Clear Text, Secondary Text and Image before choosing Custom.');
	if (style === 'IBUITableViewCellStyleDefault' && values.secondaryText) throw new Error('Clear Secondary Text or choose Subtitle instead of Basic.');
	if (style === 'IBUITableViewCellStyleValue2' && values.image) throw new Error('Clear Image or choose Right Detail instead of Left Detail.');
	const edits = xml.removeElement(doc.xml, config);
	if (!style) return edits;
	const slot = slotContainer(doc, entry);
	if (!slot) throw new Error('A legacy style needs a unique cell content view. Check the content view in XML.');
	return [...edits, ...xml.setAttr(doc.xml, entry.el, 'style', style), ...addCellSlots(doc, entry, { ...slot, style }, {
		textLabel: values.text, detailTextLabel: values.secondaryText, imageView: values.image,
	})];
}

function editListStyle(doc, entry, style, addChild) {
	const config = listConfiguration(entry.el);
	if (Object.hasOwn(STYLES, style)) {
		if (!config) return configure(doc, entry, style, addChild);
		return style === 'cell' ? xml.removeAttr(doc.xml, config, 'style') : xml.setAttr(doc.xml, config, 'style', style);
	}
	if (config) return restore(doc, entry, config, style);
	return style ? xml.setAttr(doc.xml, entry.el, 'style', style) : xml.removeAttr(doc.xml, entry.el, 'style');
}

module.exports = { listInspector, editListStyle };
