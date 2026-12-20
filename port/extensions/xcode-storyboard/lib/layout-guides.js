'use strict';
// System guides are objects, not view flags. Scroll content and frame guides share one IB switch.
const xml = require('./xml');
const { frameOf } = require('./model');
const { VIEW_KINDS } = require('./library');
const { ibNumber } = require('./format');
const { idFactory, insertSpec } = require('./scenes');

const { attr, elements } = xml;
const HOSTS = new Set(['view', 'window', 'stackView', 'scrollView', 'tableViewCellContentView', 'collectionViewCellContentView', 'collectionReusableView']);
const VIEWS = new Set([...HOSTS, ...VIEW_KINDS]);
const SCROLL = new Set(['scrollView', 'textView', 'collectionView', 'tableView']);
const SAFE = ['safeArea'];
const KEYBOARD = ['keyboard'];
const CONTENT = ['contentLayoutGuide', 'frameLayoutGuide'];
const tagFor = key => key === 'keyboard' ? 'keyboardLayoutGuide' : 'viewLayoutGuide';
const unique = (doc, entry) => entry?.id && doc.objects.get(entry.id) === entry && !doc.duplicates?.includes(entry.id) &&
	!doc.constraints.has(entry.id) && !doc.connections.has(entry.id);
const enabled = (doc, entry) => doc?.platform === 'ios' && attr(doc.root, 'useAutolayout') === 'YES' && unique(doc, entry);

// An absent group is editable. A partial, differently encoded or ambiguous group is not.
function group(doc, owner, keys) {
	const guides = [];
	if (owner.el.kids.some(k => k.t === 'e' && k.name === 'layoutGuides' &&
		k.kids.some(g => g.t === 'e' && keys.includes(attr(g, 'key'))))) return;
	if (keys === KEYBOARD && owner.el.kids.some(k => k.t === 'e' && k.name === 'keyboardLayoutGuide' && attr(k, 'key') !== 'keyboard')) return;
	for (const key of keys) {
		if (attr(owner.el, key) !== undefined) return;
		const matches = owner.el.kids.filter(k => k.t === 'e' && attr(k, 'key') === key);
		if (matches.length > 1) return;
		if (!matches.length) continue;
		const el = matches[0];
		const id = attr(el, 'id');
		if (!id || !/^[A-Za-z0-9-]{1,40}$/.test(id) || id === 'safeArea' || id === 'superview') return;
		const guide = doc.objects.get(id);
		if (el.name !== tagFor(key) || !unique(doc, guide) || guide.el !== el || guide.parent !== owner || guide.kind !== 'guide') return;
		guides.push({ key, id, el });
	}
	if (guides.length === 0 || guides.length === keys.length) return guides;
}

function guideFields(doc, entry) {
	const fields = [];
	const toggle = (id, label, keys) => {
		const guides = group(doc, entry, keys);
		if (guides) fields.push({ id, label, type: 'bool', layout: true, keys, guides, def: guides.length > 0 });
	};
	if (HOSTS.has(entry.tag)) {
		if (attr(doc.root, 'useSafeAreas') === 'YES') toggle('useSafeAreaLayoutGuide', 'Safe Area Layout Guide', SAFE);
		toggle('useKeyboardLayoutGuide', 'Keyboard Layout Guide', KEYBOARD);
	}
	if (SCROLL.has(entry.tag)) toggle('useScrollViewLayoutGuides', 'Content Layout Guides', CONTENT);
	return fields;
}

function pinGuides(doc, owner) {
	if (!enabled(doc, owner)) return [];
	return guideFields(doc, owner).flatMap(field => field.keys === SAFE ? [] : field.guides.map(({ key, id }) => ({ key, id })));
}

const AXES = ['Width', 'Height'];
const AMBIGUITY = { always: 'Always Verify', ignoreSizes: 'Verify Position Only', off: 'Never Verify' };
const dimension = axis => 'placeholderIntrinsic' + axis;
function affected(doc, entry, referencing) {
	if (attr(entry.el, 'translatesAutoresizingMaskIntoConstraints') !== 'NO') return false;
	if (entry.parent?.tag === 'stackView' && entry.el.parent.name === 'subviews') return true;
	if (entry.tag === 'stackView' && entry.children.some(k => k.el.parent.name === 'subviews')) return true;
	const namesView = c => (c.first ?? c.owner.id) === entry.id || c.second === entry.id;
	if (entry.constraints.some(namesView)) return true;
	if (referencing) return referencing.length > 0;
	for (const c of doc.constraints.values()) if (namesView(c)) return true;
	return false;
}

function layoutFields(doc, entry, referencing) {
	if (!enabled(doc, entry)) return [];
	const { el } = entry;
	if (entry.kind === 'guide' && entry.tag === 'keyboardLayoutGuide' && unique(doc, entry.parent) &&
		HOSTS.has(entry.parent.tag) && group(doc, entry.parent, KEYBOARD)?.[0]?.el === el) {
		const value = attr(el, 'followsUndockedKeyboard');
		return [undefined, 'NO', 'YES'].includes(value) ? [{
			id: 'followsUndockedKeyboard', label: 'Follows Undocked Keyboard', type: 'bool', layout: true, def: value === 'YES',
		}] : [];
	}
	if (entry.kind !== 'view' || !VIEWS.has(entry.tag)) return [];
	const fields = guideFields(doc, entry);
	for (const field of fields) {
		if (!field.def) continue;
		const reason = removalBlocker(doc, entry, field);
		if (reason) Object.assign(field, { disabled: true, reason });
	}
	const frame = frameOf(el);
	if (!frame || !affected(doc, entry, referencing)) return fields;
	const verify = attr(el, 'verifyAmbiguity') ?? 'always';
	if (Object.hasOwn(AMBIGUITY, verify)) fields.push({
		id: 'verifyAmbiguity', label: 'Ambiguity', type: 'enum', required: true, layout: true, def: verify,
		values: Object.keys(AMBIGUITY), labels: AMBIGUITY,
	});
	// IB encodes a blank dimension as "infinite". Two blanks still mean Placeholder.
	const dimensions = AXES.map(axis => ({ axis, raw: attr(el, dimension(axis)) }));
	const specified = raw => raw !== undefined && raw !== 'infinite';
	if (dimensions.some(({ raw }) => specified(raw) && (!raw.trim() || !(Number(raw) >= 0 && Number(raw) <= 1e9)))) return fields;
	const placeholder = dimensions.some(({ raw }) => raw !== undefined);
	fields.push({
		id: 'intrinsicSize', label: 'Intrinsic Size', type: 'enum', required: true, layout: true, def: placeholder ? 'placeholder' : 'default',
		values: ['default', 'placeholder'], labels: { default: 'Default (System Defined)', placeholder: 'Placeholder (Design Time)' },
	});
	if (placeholder) {
		for (const { axis, raw } of dimensions) {
			fields.push({ id: 'hasIntrinsic' + axis, label: 'Specify ' + axis, type: 'bool', layout: true, axis, def: specified(raw) });
			if (specified(raw)) fields.push({ id: dimension(axis), label: 'Intrinsic ' + axis, type: 'number', min: 0, layout: true, def: Number(raw) });
		}
	}
	return fields;
}

function insertGuides(doc, owner, keys) {
	const nextId = idFactory(doc);
	const indent = (xml.indentOf(doc.text, owner) ?? '') + '    ';
	const eol = xml.eolOf(doc.text);
	const text = keys.map(key => xml.render({ name: tagFor(key), attrs: [['key', key], ['id', nextId()]] }, indent, eol)).join(eol);
	const at = elements(owner).findIndex(k => ['constraints', 'variation', 'userDefinedRuntimeAttributes', 'connections'].includes(k.name));
	return insertSpec(doc, owner, text, at < 0 ? undefined : at);
}

// Indexed constraints omit variations, unresolved references and unknown archive objects.
// Check the raw XML once per immutable document, only when inspecting an enabled guide switch.
const referenceIndex = new WeakMap();
function referencedGuides(doc) {
	if (referenceIndex.has(doc)) return referenceIndex.get(doc);
	const ids = new Set();
	const pending = [doc.root];
	while (pending.length) {
		const el = pending.pop();
		for (const { n, v } of el.attrs) {
			const guide = doc.objects.get(v);
			if (guide?.kind === 'guide' && !(n === 'id' && guide.el === el)) ids.add(v);
		}
		for (const kid of el.kids) if (kid.t === 'e') pending.push(kid);
	}
	referenceIndex.set(doc, ids);
	return ids;
}

function removalBlocker(doc, entry, { keys, guides }) {
	const used = referencedGuides(doc);
	if (guides.some(g => used.has(g.id))) return 'This layout guide is in use. Remove its constraints, variations or connections first.';
	// IB recreates this guide on load, including after its own inspector has removed the XML node.
	if (keys === SAFE && entry.parent?.kind === 'controller' && attr(entry.el, 'key') === 'view') {
		return 'Interface Builder restores this guide on the root view of a controller when the document uses safe areas.';
	}
	for (const { el, key } of guides) {
		if (key === 'keyboard' && attr(el, 'followsUndockedKeyboard') === 'YES') return 'Turn off Follows Undocked Keyboard before removing the guide.';
		if (el.attrs.some(a => a.n !== 'id' && a.n !== 'key' && !(key === 'keyboard' && a.n === 'followsUndockedKeyboard' && a.v === 'NO')) ||
			(!el.self && doc.text.slice(el.oe, el.cs).trim())) return 'This guide contains additional data. Remove it in the text editor.';
	}
}

function editLayoutField(doc, entry, field, value) {
	const { el } = entry;
	if (field.disabled) throw new Error(field.reason);
	if (field.keys) return value === 'YES' ? insertGuides(doc, el, field.keys) : field.guides.flatMap(g => xml.removeElement(doc.xml, g.el));
	if (field.type === 'enum' && !field.values.includes(value)) throw new Error('Choose a layout option.');
	if (field.id === 'followsUndockedKeyboard' || field.id === 'verifyAmbiguity') {
		return value === 'NO' || value === 'always' ? xml.removeAttr(doc.xml, el, field.id) : xml.setAttr(doc.xml, el, field.id, value);
	}
	if (field.id === 'intrinsicSize' || field.axis) {
		const frame = frameOf(el);
		return (field.axis ? [field.axis] : AXES).flatMap(axis => {
			if (value === 'default') return xml.removeAttr(doc.xml, el, dimension(axis));
			if (value === 'NO') return xml.setAttr(doc.xml, el, dimension(axis), 'infinite');
			const initial = frame[axis.toLowerCase()];
			if (initial < 0 || initial > 1e9) throw new Error('Set a valid frame size first.');
			return xml.setAttr(doc.xml, el, dimension(axis), ibNumber(initial));
		});
	}
	return xml.setAttr(doc.xml, el, field.id, value);
}

module.exports = { layoutFields, editLayoutField, pinGuides };
