'use strict';
// The inspector and the Object Library append the same IB objects. Counts never remove existing objects.
const xml = require('./xml');
const { cellSpec, titleItem } = require('./library');
const { frameOf, stringProperty } = require('./model');
const { idFactory, insertSpec } = require('./scenes');
const { prototypeType, prototypeHost, staticHost } = require('./table');
const { attr, elements } = xml;

const BARS = new Map([['navigationBar', 'navigationItem'], ['toolbar', 'barButtonItem'], ['tabBar', 'tabBarItem']]);
const reference = el => el.attrs.some(a => ['ref', 'reference', 'source', 'destination', 'target'].includes(a.n));
const unique = (doc, id) => id && !doc.duplicates?.includes(id) && !doc.connections.has(id) && !doc.constraints.has(id);
const LISTS = new Set(['cells', 'sections', 'prototypes']);

// A reference or alternate spelling could point at a different list even when the expected wrapper exists.
function indirectList(el) {
	return el.attrs.some(a => LISTS.has(a.n)) || el.kids.some(kid => {
		const key = kid.t === 'e' && attr(kid, 'key');
		return key === 'dataMode' || LISTS.has(key);
	});
}

function readableIdentifier(el) {
	const strings = el.kids.filter(kid => kid.t === 'e' && attr(kid, 'key') === 'reuseIdentifier');
	if (!strings.length) return true;
	const [value] = strings;
	return strings.length === 1 && attr(el, 'reuseIdentifier') === undefined && value.name === 'string' &&
		value.attrs.length === 1 && value.kids.every(kid => kid.t === 't');
}

function collection(doc, owner) {
	const { tag } = owner;
	if (tag === 'navigationItem' && doc.platform === 'ios') {
		return { id: 'centerGroupCount', label: 'Center Groups', name: 'centerItemGroups', kind: 'barButtonItemGroup' };
	}
	if (tag === 'barButtonItemGroup' && doc.platform === 'ios' && owner.parent?.tag === 'navigationItem' &&
		itemGroup(doc, owner.parent)?.node === owner.el.parent) {
		return { id: 'itemCount', label: 'Buttons', name: 'barButtonItems', kind: 'barButtonItem' };
	}
	if (BARS.has(tag)) {
		// Controller-owned bars get their items from the child controllers.
		if (owner.parent?.kind === 'controller' || (tag === 'toolbar' && doc.platform === 'tvos')) return;
		return { id: 'itemCount', label: 'Items', name: 'items', kind: BARS.get(tag) };
	}
	if (tag === 'tableViewSection') {
		if (staticHost(doc, owner) && unique(doc, owner.parent.id) && !owner.el.parent.attrs.length && !reference(owner.parent.el) &&
			!indirectList(owner.parent.el) && !indirectList(owner.el)) {
			return { id: 'rowCount', label: 'Rows', name: 'cells', kind: 'tableViewCell' };
		}
	} else if (tag === 'tableView' || tag === 'collectionView') {
		if (indirectList(owner.el)) return;
		if (prototypeHost(doc, owner)) {
			const table = tag === 'tableView';
			return { id: 'prototypeCount', label: 'Prototypes', name: table ? 'prototypes' : 'cells', kind: prototypeType(doc, owner), prefix: table ? 'Cell' : 'Item' };
		}
		if (staticHost(doc, owner)) return { id: 'sectionCount', label: 'Sections', name: 'sections', kind: 'tableViewSection' };
	}
}

// The palette and the inspector ask about the same immutable entry in a single selection.
const groups = new WeakMap();
function itemGroup(doc, owner) {
	if (!owner || !doc.supported || doc.launchScreen || doc.objects.get(owner.id) !== owner) return;
	if (groups.has(owner)) return groups.get(owner);
	const group = collection(doc, owner);
	if (!group || reference(owner.el) || !unique(doc, owner.id)) return;
	const { name, kind } = group;
	if (attr(owner.el, name) !== undefined) return;
	const matches = elements(owner.el).filter(el => el.name === name || attr(el, 'key') === name);
	if (matches.length > 1) return;
	const node = matches[0];
	if (node && (node.name !== name || node.attrs.length || node.kids.some(k => k.t === 't' && doc.text.slice(k.s, k.e).trim()))) return;
	const items = node ? elements(node) : [];
	for (const el of items) {
		const id = attr(el, 'id');
		if (el.name !== kind || attr(el, 'key') !== undefined || reference(el) || !unique(doc, id)) return;
		const child = doc.objects.get(id);
		if (child?.el !== el || child.parent !== owner) return;
		if (group.prefix && !readableIdentifier(el)) return;
	}
	const result = { ...group, node, count: items.length };
	groups.set(owner, result);
	return result;
}

function identifiers(owner, prefix) {
	const used = new Set(owner.children.map(child => stringProperty(child, 'reuseIdentifier')));
	let index = 1;
	return () => {
		let name;
		do {
			name = index === 1 ? prefix : prefix + index;
			index++;
		} while (used.has(name));
		return name;
	};
}

function appendItems(doc, owner, group, count) {
	const { kind, prefix, node, name } = group;
	const nextId = idFactory(doc);
	const nextIdentifier = prefix && identifiers(owner, prefix);
	const table = owner.tag === 'tableViewSection' ? owner.parent : owner;
	const width = frameOf(table.el)?.width || 320;
	const items = [];
	let firstId;
	for (let i = group.count; i < count; i++) {
		const id = nextId();
		firstId ??= id;
		if (kind === 'barButtonItemGroup') {
			items.push({ name: kind, attrs: [['id', id]], kids: [
				{ name: 'barButtonItem', attrs: [['key', 'representativeItem'], ['title', 'Group ' + (i + 1)], ['id', nextId()]] },
				{ name: 'barButtonItems', kids: [titleItem('barButtonItem', 'Item 1', nextId())] },
			] });
		} else if (kind === 'tableViewSection') {
			items.push({ name: kind, attrs: [['id', id]] });
		} else if (kind === 'tableViewCell' || prefix) {
			// A static row also needs a content view, but has no reuse identifier.
			items.push(cellSpec(kind, id, nextId, nextIdentifier?.(), width));
		} else {
			items.push(titleItem(kind, (kind === 'navigationItem' ? 'Title ' : 'Item ') + (i + 1), id));
		}
	}
	let edits;
	if (node) {
		const indent = (xml.indentOf(doc.text, node) ?? '') + '    ';
		const eol = xml.eolOf(doc.text);
		edits = insertSpec(doc, node, items.map(item => xml.render(item, indent, eol)).join(eol));
	} else {
		const before = elements(owner.el).findIndex(el => ['userDefinedRuntimeAttributes', 'connections', 'variation'].includes(el.name));
		edits = insertSpec(doc, owner.el, { name, kids: items }, before < 0 ? undefined : before);
	}
	if (prefix && attr(owner.el, 'dataMode') === undefined) edits.push(...xml.setAttr(doc.xml, owner.el, 'dataMode', 'prototypes'));
	return { edits, id: firstId };
}

module.exports = { itemGroup, appendItems };
