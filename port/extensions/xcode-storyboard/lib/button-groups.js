'use strict';
// IB stores one navigation button as a keyed item, but several as a collection of unkeyed items.
const xml = require('./xml');
const { idFactory, insertSpec } = require('./scenes');
const { titleItem } = require('./library');
const { attr, elements } = xml;

const GROUPS = {
	leftBarButtonItems: { single: 'leftBarButtonItem', id: 'leftBarButtonCount', label: 'Left Buttons' },
	rightBarButtonItems: { single: 'rightBarButtonItem', id: 'rightBarButtonCount', label: 'Right Buttons' },
	toolbarItems: { id: 'toolbarButtonCount', label: 'Toolbar Buttons' },
};
const CONTROLLERS = ['viewController', 'tableViewController', 'collectionViewController'];
const reference = el => el.attrs.some(a => ['ref', 'reference', 'source', 'destination', 'target'].includes(a.n));

function buttonGroup(doc, owner, name) {
	if (!Object.hasOwn(GROUPS, name) || doc.launchScreen || !owner || doc.duplicates?.includes(owner.id)) return;
	const { single, id, label } = GROUPS[name];
	if (single ? owner.tag !== 'navigationItem' : doc.kind !== 'storyboard' || owner.scene?.controller !== owner || !CONTROLLERS.includes(owner.tag)) return;
	if (attr(owner.el, name) !== undefined || (single && attr(owner.el, single) !== undefined)) return;
	const matches = elements(owner.el).filter(node => node.name === name || attr(node, 'key') === name || (single && attr(node, 'key') === single));
	if (matches.length > 1) return;
	const node = matches[0];
	const grouped = node?.name === name;
	if (node && (reference(node) || (grouped ? node.attrs.length > 0 : !single || node.name !== 'barButtonItem'))) return;
	const items = grouped ? elements(node) : node ? [node] : [];
	for (const item of items) {
		const key = attr(item, 'id');
		if (item.name !== 'barButtonItem' || (grouped && attr(item, 'key') !== undefined) || !key || reference(item)) return;
		if (doc.duplicates?.includes(key) || doc.objects.get(key)?.parent !== owner) return;
	}
	return { name, id, label, node, single, grouped, count: items.length };
}

function buttonCounts(doc, entry) {
	const fields = [];
	const names = entry.tag === 'navigationItem' ? ['leftBarButtonItems', 'rightBarButtonItems'] : ['toolbarItems'];
	for (const name of names) {
		const group = buttonGroup(doc, entry, name);
		if (!group) continue;
		const { id, label, count } = group;
		fields.push({ id, label, type: 'int', buttonGroup: group, min: count, max: Math.max(count, Math.min(count + 16, 64)), def: count });
	}
	return fields;
}

function addButtons(doc, owner, group, count) {
	const nextId = idFactory(doc);
	const items = [];
	for (let i = group.count; i < count; i++) items.push(titleItem('barButtonItem', 'Item ' + (i + 1), nextId()));
	if (!items.length) return [];
	const { node, name, grouped, single } = group;
	const eol = xml.eolOf(doc.text);
	if (!node) {
		let spec = { name, kids: items };
		if (single && count === 1) {
			spec = items[0];
			spec.attrs.unshift(['key', single]);
		}
		const before = elements(owner.el).findIndex(el => ['navigationItem', 'userDefinedRuntimeAttributes', 'connections', 'variation'].includes(el.name));
		return insertSpec(doc, owner.el, spec, before < 0 ? undefined : before);
	}
	const indent = xml.indentOf(doc.text, node) ?? '';
	const inner = indent + '    ';
	const rendered = items.map(item => xml.render(item, inner, eol)).join(eol);
	if (grouped) return insertSpec(doc, node, rendered);
	// Keep the original item's contents byte-exact, including actions, identifiers and future keys.
	const [key] = xml.removeAttr(doc.xml, node, 'key');
	const original = doc.text.slice(node.s, key.start) + doc.text.slice(key.end, node.e);
	const text = ['<' + name + '>', inner + original, rendered, indent + '</' + name + '>'].join(eol);
	return [{ start: node.s, end: node.e, text }];
}

module.exports = { buttonGroup, buttonCounts, addButtons };
