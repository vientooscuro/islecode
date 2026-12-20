'use strict';
const xml = require('./xml');
const { insertSpec } = require('./scenes');
const { attr, elements } = xml;
const SCALES = ['default', 'small', 'medium', 'large'];
const IMAGE_KEYS = new Map([
	['imageView', ['image', 'highlightedImage']], ['state', ['image', 'backgroundImage']],
	['buttonConfiguration', ['image']], ['backgroundConfiguration', ['image']], ['segment', ['image']],
	['listContentConfiguration', ['image']],
	['barButtonItem', ['image', 'landscapeImage', 'largeContentSizeImage']],
	['tabBarItem', ['image', 'landscapeImage', 'largeContentSizeImage', 'selectedImage']],
	['navigationBar', ['shadowImage', 'backIndicatorImage', 'backIndicatorTransitionMaskImage']],
	['tabBar', ['backgroundImage', 'selectionIndicatorImage', 'shadowImage']],
	['navigationBarAppearance', ['backgroundImage', 'shadowImage']], ['toolbarAppearance', ['backgroundImage', 'shadowImage']],
	['tabBarAppearance', ['backgroundImage', 'shadowImage', 'selectionIndicatorImage']],
	['barButtonItemStateAppearance', ['backgroundImage']],
	['textField', ['background', 'disabledBackground']], ['slider', ['minimumValueImage', 'maximumValueImage']],
	['progressView', ['trackImage', 'progressImage']], ['searchBar', ['backgroundImage', 'scopeBarBackgroundImage']],
]);

const imageField = field => field.attr && /(?:^image|Image|^background|^disabledBackground)$/.test(field.attr);
const supported = (el, field) => IMAGE_KEYS.get(el?.name ?? field.path?.at(-1)?.[0] ?? (field.state ? 'state' : field.under === 'configuration' ? 'buttonConfiguration' :
	field.under === 'configurationBackground' ? 'backgroundConfiguration' : undefined))?.includes(field.attr);

function reference(el, key) {
	return el?.kids.find(node => node.t === 'e' && node.name === 'imageReference' && attr(node, 'key') === key);
}

/** The key matters when a control uses different catalogs for its normal, highlighted or background image. */
function imageValue(el, key = 'image') {
	if (!el) return;
	const direct = attr(el, key);
	if (direct !== undefined && (key !== 'image' || el.name !== 'imageView')) return direct ? { image: direct, symbol: false } : undefined;
	const node = direct === undefined ? reference(el, key) : el;
	const image = node && attr(node, 'image');
	if (!image) return;
	const symbol = attr(node, 'catalog') === 'system';
	const scale = attr(node, 'symbolScale');
	return symbol && SCALES.includes(scale) ? { image, symbol, symbolScale: scale } : { image, symbol };
}

function editable(node) {
	return node.name === 'imageReference' && !node.kids.length &&
		!node.attrs.some(a => ['id', 'reference', 'ref', 'target', 'destination', 'source'].includes(a.n));
}

function imageFields(holder, field) {
	if (!supported(holder, field)) return [field];
	const matches = holder ? elements(holder).filter(kid => attr(kid, 'key') === field.attr) : [];
	const source = matches[0];
	if (source && (!editable(source) || matches.length !== 1 || attr(holder, field.attr) !== undefined)) return [field];
	const current = imageValue(holder, field.attr);
	if (!current) return [field, { ...field, id: field.id + 'SystemName', label: field.label + ' SF Symbol', imageEdit: 'symbol' }];
	const result = [field, {
		...field, id: field.id + 'Source', label: field.label + ' Source', imageEdit: 'source', type: 'enum', values: ['asset', 'system'],
	}];
	if (current.symbol) result.push({
		id: field.id + 'SymbolScale', type: 'enum', label: field.label + ' Symbol Scale', values: SCALES,
		attr: 'symbolScale', source, def: 'default', imageEdit: source ? undefined : 'directScale', iosOnly: field.iosOnly,
	});
	return result;
}

function requireSymbol(name) {
	if (name.length > 256 || !/^[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)*$/.test(name)) throw new Error('Enter an SF Symbol name such as star.fill.');
}

function symbolSpec(key, name) {
	requireSymbol(name);
	return { name: 'imageReference', attrs: [['key', key], ['image', name], ['catalog', 'system']] };
}

// Without a matching document resource, ibtool can reopen a system reference as a local asset.
// A symbol may share its name with a project image. Never replace that image or remove shared resources.
function ensureSymbolResource(doc, holder, field, value) {
	let name;
	if (field.imageEdit === 'symbol') name = value;
	else if (field.imageEdit === 'source') {
		if (value === 'system') name = imageValue(holder, field.attr)?.image;
	} else if (field.attr === 'symbolScale') {
		if (holder && attr(holder, 'catalog') === 'system') name = attr(holder, 'image');
	} else if (imageValue(holder, field.attr)?.symbol) name = value;
	if (!name) return [];
	requireSymbol(name);
	const containers = xml.childrenNamed(doc.root, 'resources');
	const resources = containers[0];
	if (containers.length > 1 || attr(doc.root, 'resources') !== undefined ||
		resources?.attrs.some(a => ['id', 'ref', 'reference', 'target', 'source', 'destination'].includes(a.n))) {
		throw new Error('The document has an ambiguous image resource collection.');
	}
	if (doc.resources.images.some(image => image.name === name && attr(image.el, 'catalog') === 'system')) return [];
	// Use IB's placeholder size until it can look up the exact metrics from the platform catalog.
	const spec = { name: 'image', attrs: [['name', name], ['catalog', 'system'], ['width', '32'], ['height', '32']] };
	return resources ? insertSpec(doc, resources, spec) : insertSpec(doc, doc.root, { name: 'resources', kids: [spec] });
}

function editImage(doc, holder, field, value, insert) {
	const key = field.imageEdit === 'directScale' ? 'image' : field.attr;
	const matches = holder ? elements(holder).filter(kid => attr(kid, 'key') === key) : [];
	const ref = matches[0];
	if (ref && (!editable(ref) || matches.length !== 1 || attr(holder, key) !== undefined)) {
		throw new Error('This image has an ambiguous representation or contains another object.');
	}
	// IB writes the normal image inline until a symbol scale requires a reference.
	if (!ref && holder?.name === 'imageView' && key === 'image' && imageValue(holder)?.symbol) {
		if (!field.imageEdit && value) {
			requireSymbol(value);
			return xml.setAttr(doc.xml, holder, key, value);
		}
		const edits = [...xml.removeAttr(doc.xml, holder, 'catalog'), ...xml.removeAttr(doc.xml, holder, 'symbolScale')];
		if (field.imageEdit === 'source') return value === 'system' ? [] : edits;
		edits.push(...xml.removeAttr(doc.xml, holder, key));
		if (field.imageEdit === 'directScale') {
			const spec = symbolSpec(key, attr(holder, key));
			if (value && value !== 'default') spec.attrs.push(['symbolScale', value]);
			edits.push(...insert(spec));
		}
		return edits;
	}
	const remove = () => {
		if (ref.attrs.some(a => !['key', 'catalog', 'image', 'symbolScale'].includes(a.n))) throw new Error('This image contains additional properties.');
		return xml.removeElement(doc.xml, ref);
	};
	if (!field.imageEdit) {
		if (!ref) return;
		if (!value) return remove();
		if (attr(ref, 'catalog') === 'system') requireSymbol(value);
		return xml.setAttr(doc.xml, ref, 'image', value);
	}
	const current = imageValue(holder, key);
	if (field.imageEdit === 'source' && value !== 'system') {
		return ref && current ? [...remove(), ...xml.setAttr(doc.xml, holder, key, current.image)] : [];
	}
	const name = field.imageEdit === 'symbol' ? value : current?.image;
	if (!name) return [];
	const spec = symbolSpec(key, name);
	if (ref) return [...xml.setAttr(doc.xml, ref, 'image', name), ...xml.setAttr(doc.xml, ref, 'catalog', 'system')];
	const edits = holder ? xml.removeAttr(doc.xml, holder, key) : [];
	return [...edits, ...insert(spec)];
}

// UIKit requires an image and transition mask together. Start both from the same image and keep
// subsequent edits independent. Removing the indicator resets both, including any symbol references.
function pairedIndicator(doc, holder, field, value) {
	if (holder?.name !== 'navigationBar' || field.imageEdit === 'source') return;
	const keys = ['backIndicatorImage', 'backIndicatorTransitionMaskImage'];
	if (!keys.includes(field.attr)) return;
	if (!value) {
		if (field.imageEdit) return [];
		if (field.attr === keys[1] && imageValue(holder, keys[0])) throw new Error('Clear Back Indicator to remove its transition mask.');
		return keys.flatMap(attr => editImage(doc, holder, { attr }, '') ?? xml.removeAttr(doc.xml, holder, attr));
	}
	if (keys.some(key => imageValue(holder, key))) return;
	if (elements(holder).some(el => keys.includes(attr(el, 'key')))) throw new Error('The back indicator contains a different object.');
	if (field.imageEdit !== 'symbol') return keys.flatMap(key => xml.setAttr(doc.xml, holder, key, value));
	const indent = (xml.indentOf(doc.text, holder) ?? '') + '    ';
	const eol = xml.eolOf(doc.text);
	const rendered = keys.map(key => xml.render(symbolSpec(key, value), indent, eol)).join(eol);
	const before = elements(holder).findIndex(el => ['userDefinedRuntimeAttributes', 'connections', 'variation'].includes(el.name));
	return [...keys.flatMap(key => xml.removeAttr(doc.xml, holder, key)), ...insertSpec(doc, holder, rendered, before < 0 ? undefined : before)];
}

module.exports = { imageField, imageFields, imageValue, editImage, symbolSpec, pairedIndicator, ensureSymbolResource };
