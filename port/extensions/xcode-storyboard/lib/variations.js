'use strict';
// Size-class values belong to a view or constraint. Its Installed override lives on the owner of the
// corresponding subviews or constraints collection, as a mask with an include or exclude reference.
const xml = require('./xml');
const { varyingFields } = require('./schema');
const { validInsets } = require('./insets');
const { readField, coerce, unchanged, propertyElement, editsFor, addChild } = require('./props');

const { attr } = xml;
const HEIGHTS = ['heightClass=compact', 'heightClass=regular'];
const WIDTHS = ['widthClass=compact', 'widthClass=regular'];
const KEYS = Object.freeze([...WIDTHS, ...HEIGHTS, ...HEIGHTS.flatMap(h => WIDTHS.map(w => h + '-' + w))]);
const isVariationKey = key => key === 'default' || KEYS.includes(key);
const canVary = doc => doc.supported && attr(doc.root, 'useTraitCollections') !== 'NO';
const variationKeys = doc => canVary(doc) ? KEYS : [];
const CONSTANT = { id: 'constant', label: 'Constant', attr: 'constant', type: 'number', min: -1e7, max: 1e7, def: 0 };
const INSTALLED = { id: 'installed', label: 'Installed', type: 'bool' };

// ibtool writes height before width. Match existing alternate spellings without rewriting their key or
// discarding extra traits from unrelated variations. Only canonical keys are accepted from the webview.
function storedKey(key) {
	if (isVariationKey(key) || !key || key.length > 64) return key;
	const parts = key.split(/-|,\s*|\s+/);
	if (parts.length !== 2) return key;
	const height = parts.find(part => HEIGHTS.includes(part));
	const width = parts.find(part => WIDTHS.includes(part));
	return height && width ? height + '-' + width : key;
}

function matching(traits = {}) {
	const h = 'heightClass=' + traits.heightClass;
	const w = 'widthClass=' + traits.widthClass;
	// Resolve one property at a time, independent of the order of variations in the XML.
	const keys = ['default'];
	if (HEIGHTS.includes(h)) keys.push(h);
	if (WIDTHS.includes(w)) keys.push(w);
	if (keys.length === 3) keys.push(h + '-' + w);
	return keys;
}

// During canvas rendering a mask may be consulted by every sibling. Parsed elements are immutable and
// replaced on the next document change, so their indexes can be shared without retaining old documents.
const indexes = new WeakMap();
function indexed(parent, name, key, strict = false) {
	let entries = indexes.get(parent);
	if (!entries) {
		entries = new Map();
		indexes.set(parent, entries);
	}
	if (!entries.has(name)) {
		const map = new Map();
		for (const node of parent.kids) {
			if (node.t !== 'e') continue;
			const reference = name === 'reference';
			if (reference ? !['include', 'exclude'].includes(node.name) : name !== 'property' && node.name !== name) continue;
			const raw = attr(node, reference ? 'reference' : 'key');
			const value = name === 'variation' ? storedKey(raw) : raw;
			map.set(value, map.has(value) ? null : node);
		}
		entries.set(name, map);
	}
	const found = entries.get(name).get(key);
	if (strict && (found === null || (found && attr(found, 'id') !== undefined))) throw new Error('This size-class entry is ambiguous or contains another object.');
	return found ?? undefined;
}

function placement(target) {
	const owner = target.owner ?? target.parent;
	const collection = target.owner ? 'constraints' : 'subviews';
	const container = target.el.parent;
	if (!owner || !target.id || container?.name !== collection) return;
	// An anonymous collection cell content view is flattened by the object index, but owns its XML masks.
	const host = container.parent;
	if (host !== owner.el && !((owner.tag === 'collectionViewCell' || owner.tag === 'collectionViewFullScreenCell') && host?.parent === owner.el &&
		host.name === 'view' && attr(host, 'key') === 'contentView')) return;
	return { owner: host, collection, reference: target.id, base: target.isActive !== false };
}

function maskFor(place, key, strict = false) {
	const variation = indexed(place.owner, 'variation', key, strict);
	const mask = variation && indexed(variation, 'mask', place.collection, strict);
	const item = mask && indexed(mask, 'reference', place.reference, strict);
	return { variation, mask, item };
}

function structuralMask(owner, collection, reference, key) {
	return maskFor({ owner, collection, reference }, storedKey(key), true);
}

// Structural edits must also preserve the default mask and traits not offered by the picker.
// Group references per mask so embedding several siblings never produces duplicate variations.
function memberships(owner, collection, ids) {
	const result = [];
	for (const variation of xml.childrenNamed(owner, 'variation')) {
		const key = attr(variation, 'key');
		for (const mask of xml.childrenNamed(variation, 'mask')) {
			if (attr(mask, 'key') !== collection) continue;
			const items = [];
			for (const item of xml.elements(mask)) {
				const reference = attr(item, 'reference');
				if (!ids.has(reference)) continue;
				if (!key || structuralMask(owner, collection, reference, key).item !== item ||
					item.attrs.some(a => a.n !== 'reference') || item.kids.length) {
					throw new Error('Check the Installed mask in the text editor before changing this object.');
				}
				items.push(item);
			}
			if (items.length) result.push({ key, mask, items });
		}
	}
	return result;
}

function installed(place, keys) {
	if (!place) return true;
	let value = place.base;
	for (const key of keys) {
		const { item } = maskFor(place, key);
		if (item) value = item.name === 'include';
	}
	return value;
}

const unsafeProperty = node => node.attrs.some(a => ['id', 'reference', 'ref', 'target', 'destination', 'source'].includes(a.n)) || node.kids.some(kid => kid.t !== 't');

function propertyNode(variation, field, strict = false) {
	const name = field.key ?? field.attr;
	if (strict && field.key && attr(variation, field.key) !== undefined) throw new Error('The property has an unexpected size-class representation.');
	const node = indexed(variation, 'property', name, strict);
	const fixed = field.fixedKey && indexed(variation, 'property', field.fixedKey, strict);
	if (field.type === 'insets' && (fixed || node)) {
		if (!(node && fixed) && validInsets(field, fixed ?? node)) return fixed ?? node;
		if (strict) throw new Error('These margins are ambiguous or contain additional properties.');
		return;
	}
	if (!node) return;
	const expected = field.type === 'font' ? ['fontDescription', 'nil'] : field.type === 'color' ? ['color', 'nil'] :
		field.type === 'string' ? ['imageReference'] : [];
	if (!expected.includes(node.name) || attr(variation, name) !== undefined || unsafeProperty(node)) {
		if (strict) throw new Error('This size-class property is ambiguous or contains another object.');
		return;
	}
	return node;
}

function present(variation, field) {
	return !!variation && ((field.attr && attr(variation, field.attr) !== undefined) || !!propertyNode(variation, field));
}

function supported(target) {
	return target.owner ? [CONSTANT] : varyingFields(target.tag);
}

function variationFields(doc, target) {
	if (!target.id || !canVary(doc)) return [];
	const fields = [];
	const place = placement(target);
	if (place) {
		const overrides = [];
		for (const key of KEYS) {
			const { item } = maskFor(place, key);
			if (item) overrides.push({ key, value: item.name === 'include' });
		}
		fields.push({ ...INSTALLED, value: installed(place, ['default']), overrides });
	}
	for (const field of supported(target)) {
		const overrides = [];
		for (const key of KEYS) {
			const variation = indexed(target.el, 'variation', key);
			if (present(variation, field)) overrides.push({ key, value: readField(doc, { el: variation }, field) });
		}
		const display = { id: field.id, label: field.label, type: field.type, value: readField(doc, target, field), overrides };
		for (const name of ['values', 'min', 'max', 'step']) if (field[name] !== undefined) display[name] = field[name];
		fields.push(display);
	}
	return fields;
}

/** A shallow render-only projection. A variation can replace a base image attribute with an imageReference and vice versa. */
function effectiveEntry(entry, traits) {
	const keys = matching(traits);
	let el = entry.el;
	for (const key of keys) {
		if (key === 'default') continue;
		const variation = indexed(entry.el, 'variation', key);
		if (!variation) continue;
		for (const field of supported(entry)) {
			const value = field.attr && variation.attrs.find(a => a.n === field.attr);
			const node = propertyNode(variation, field);
			if (!value && !node) continue;
			const name = field.key ?? field.attr;
			const attrs = el.attrs.filter(a => a.n !== name);
			const kids = el.kids.filter(k => k.t !== 'e' || (attr(k, 'key') !== name && (!field.fixedKey || attr(k, 'key') !== field.fixedKey)));
			if (value) attrs.push(value);
			if (node) kids.push(node);
			el = { ...el, attrs, kids };
		}
	}
	return { ...entry, el, installed: installed(placement(entry), keys) };
}

function effectiveConstraint(constraint, traits) {
	const keys = matching(traits);
	let constant = constraint.constant;
	for (const key of keys) {
		const variation = key !== 'default' && indexed(constraint.el, 'variation', key);
		const value = variation ? Number(attr(variation, 'constant')) : NaN;
		if (Number.isFinite(value)) constant = value;
	}
	return { ...constraint, constant, isActive: installed(placement(constraint), keys) };
}

function editTarget(doc, id, key, fieldId) {
	if (!canVary(doc)) throw new Error('This document does not use size classes.');
	if (!isVariationKey(key) || (key === 'default' && fieldId !== 'installed')) throw new Error('Unknown size class.');
	const entry = doc.objects.get(id);
	const constraint = doc.constraints.get(id);
	if (!id || !!entry === !!constraint || doc.duplicates?.includes(id) || doc.connections.has(id) ||
		(constraint && constraint.owner.constraints.some(item => item !== constraint && item.id === id))) {
		throw new Error('The object is gone or ambiguous.');
	}
	const target = entry ?? constraint;
	const place = placement(target);
	const field = fieldId === 'installed' && place ? INSTALLED : supported(target).find(f => f.id === fieldId);
	if (!field) throw new Error('This property cannot vary by size class.');
	if (field === INSTALLED) return { field, place, ...maskFor(place, key, true) };
	const variation = indexed(target.el, 'variation', key, true);
	const node = variation && propertyNode(variation, field, true);
	return { target, field, variation, node };
}

// Remove an empty IB wrapper only when no unrelated values, metadata, instructions or comments would be lost.
function emptyAfter(doc, parent, removed, name) {
	return parent.attrs.every(a => a.n === 'key' || a.n === name) &&
		parent.kids.every(kid => kid === removed || (kid.t === 't' && !doc.text.slice(kid.s, kid.e).trim()));
}

function removeOverride(doc, { field, variation, node, mask, item }) {
	if (!variation) return [];
	if (field === INSTALLED) {
		if (!item) return [];
		if (item.attrs.some(a => a.n !== 'reference') || item.kids.length) throw new Error('The installed mask contains additional values.');
		if (!emptyAfter(doc, mask, item)) return xml.removeElement(doc.xml, item);
		node = mask;
	} else if (!present(variation, field)) {
		return [];
	}
	if (emptyAfter(doc, variation, node, field.attr)) return xml.removeElement(doc.xml, variation);
	return node ? xml.removeElement(doc.xml, node) : xml.removeAttr(doc.xml, variation, field.attr);
}

function setInstalled(doc, info, key, value) {
	const { place, variation, mask, item } = info;
	const name = value ? 'include' : 'exclude';
	if (item?.name === name) return [];
	if (key === 'default' && value === place.base) return removeOverride(doc, info);
	const spec = { name, attrs: [['reference', place.reference]] };
	if (item) {
		if (item.attrs.some(a => a.n !== 'reference') || item.kids.length) throw new Error('The installed mask contains additional values.');
		return [{ start: item.s, end: item.e, text: xml.render(spec, '') }];
	}
	if (mask) return addChild(doc, mask, spec);
	const list = { name: 'mask', attrs: [['key', place.collection]], kids: [spec] };
	if (variation) return addChild(doc, variation, list);
	return addChild(doc, place.owner, { name: 'variation', attrs: [['key', key]], kids: [list] });
}

function setVariation(doc, id, key, fieldId, value) {
	const info = editTarget(doc, id, key, fieldId);
	const { target, field, variation } = info;
	const coerced = coerce(field, value);
	if (field === INSTALLED) return setInstalled(doc, info, key, value);
	if (coerced === '' || (field.type === 'font' && coerced.kind === 'default')) return removeOverride(doc, info);
	if (variation) {
		const entry = { el: variation };
		if (present(variation, field) && unchanged(value, readField(doc, entry, field))) return [];
		return editsFor(doc, entry, field, coerced);
	}
	const spec = { name: 'variation', attrs: [['key', key]] };
	if (field.attr) {
		spec.attrs.push([field.attr, coerced]);
		return addChild(doc, target.el, spec);
	}
	const property = propertyElement(doc, field, coerced);
	return [...property.edits, ...addChild(doc, target.el, { ...spec, kids: [property.spec] })];
}

function removeVariation(doc, id, key, fieldId) {
	return removeOverride(doc, editTarget(doc, id, key, fieldId));
}

module.exports = { variationKeys, isVariationKey, variationFields, setVariation, removeVariation, effectiveEntry, effectiveConstraint, memberships, structuralMask };
