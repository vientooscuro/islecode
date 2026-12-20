'use strict';
const xml = require('./xml');
const { attr, elements } = xml;
const SCALES = ['default', 'small', 'medium', 'large'];
const IMAGE_KEYS = new Map([
	['imageView', ['image', 'highlightedImage']], ['state', ['image', 'backgroundImage']],
	['buttonConfiguration', ['image']], ['backgroundConfiguration', ['image']], ['segment', ['image']],
	['barButtonItem', ['image']], ['tabBarItem', ['image', 'selectedImage']], ['navigationBar', ['shadowImage']],
	['tabBar', ['backgroundImage', 'selectionIndicatorImage', 'shadowImage']],
	['navigationBarAppearance', ['backgroundImage', 'shadowImage']], ['toolbarAppearance', ['backgroundImage', 'shadowImage']],
	['tabBarAppearance', ['backgroundImage', 'shadowImage']],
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
	if (direct !== undefined) return direct ? { image: direct, symbol: false } : undefined;
	const node = reference(el, key);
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
		attr: 'symbolScale', source, def: 'default',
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

function editImage(doc, holder, field, value, insert) {
	const key = field.attr;
	const matches = holder ? elements(holder).filter(kid => attr(kid, 'key') === key) : [];
	const ref = matches[0];
	if (ref && (!editable(ref) || matches.length !== 1 || attr(holder, key) !== undefined)) {
		throw new Error('This image has an ambiguous representation or contains another object.');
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

module.exports = { imageField, imageFields, imageValue, editImage, symbolSpec };
