'use strict';
// UIKit represents changes to its standard menus as a sparse tree. An absent menu inherits
// its system items. Only a menuDeletion with that identifier hides a child.
const xml = require('./xml');
const { idFactory, insertSpec } = require('./scenes');
const { attr, elements, childrenNamed } = xml;

const groups = {
	root: ['file', 'edit', 'format', 'view', 'window', 'help'],
	file: ['new-scene', 'open', 'close', 'document', 'print'],
	open: ['open-recent'],
	edit: ['undo-redo', 'standard-edit', 'find', 'spelling', 'substitutions', 'transformations', 'speech'],
	spelling: ['spelling-panel', 'spelling-options'],
	substitutions: ['substitutions-panel', 'substitution-options'],
	format: ['font', 'text'],
	font: ['text-style', 'text-size', 'text-color', 'text-style-pasteboard'],
	text: ['alignment', 'writing-direction'],
	view: ['toolbar', 'fullscreen'],
	window: ['minimize-and-zoom', 'bring-all-to-front'],
};
const titles = { 'undo-redo': 'Undo & Redo', fullscreen: 'Full Screen', 'minimize-and-zoom': 'Minimize & Zoom' };
const nameOf = key => Object.hasOwn(titles, key) ? titles[key] : key.replace(/-/g, ' ').replace(/\b[a-z]/g, s => s.toUpperCase());
const identifier = key => key === 'speech' ? 'com.apple.command.speech' : 'com.apple.menu.' + key;
const fieldId = key => 'menu' + key.replace(/(^|-)([a-z])/g, (_, sep, c) => c.toUpperCase());
const systemItem = entry => ['menu', 'command'].includes(entry?.tag) && attr(entry.el, 'isSystemItem') === 'YES';
const linked = el => el.attrs.some(a => ['ref', 'reference', 'source', 'target', 'destination'].includes(a.n));
const unique = (doc, entry) => entry?.id && doc.objects.get(entry.id) === entry && !doc.duplicates?.includes(entry.id) &&
	!doc.constraints.has(entry.id) && !doc.connections.has(entry.id) && !linked(entry.el);

function editableMenu(doc, entry) {
	return doc.platform === 'ios' && doc.kind === 'storyboard' && !doc.launchScreen && unique(doc, entry) &&
		entry.scene?.menu === entry && !entry.scene.controller &&
		entry.scene.objects.every(item => item === entry || item.kind === 'placeholder');
}

function menuChild(doc, entry) {
	if (entry?.parent?.tag !== 'menu' || entry.el.parent.name !== 'children' || systemItem(entry) ||
		!['command', 'menu'].includes(entry.tag) || !unique(doc, entry) || !unique(doc, entry.parent)) return false;
	const holder = entry.el.parent;
	return childrenNamed(entry.parent.el, 'children').length === 1 && !holder.attrs.length &&
		elements(holder).every(node => ['menu', 'command'].includes(node.name) && !linked(node));
}

function checkMenuIdentifier(entry, identifier) {
	if (!identifier || !entry.scene?.menu) return;
	if (/^com\.apple\.(menu|command)\./.test(identifier)) throw new Error('Choose an identifier outside the system menu namespace.');
	if (entry.parent?.children.some(item => item !== entry && item.tag === 'menu' && attr(item.el, 'identifier') === identifier)) {
		throw new Error('Another menu already uses this identifier.');
	}
}

function responderId(doc, entry) {
	const targets = (entry.scene?.objects ?? doc.topLevel ?? []).filter(item =>
		item.kind === 'placeholder' && attr(item.el, 'placeholderIdentifier') === 'IBFirstResponder');
	return targets.length === 1 && unique(doc, targets[0]) ? targets[0].id : undefined;
}

function menuState(el) {
	const lists = el ? childrenNamed(el, 'systemMenuChildDeletions') : [];
	const children = el ? childrenNamed(el, 'children') : [];
	if (lists.length > 1 || children.length > 1 || lists[0]?.attrs.length || children[0]?.attrs.length ||
		(el && (attr(el, 'children') !== undefined || attr(el, 'systemMenuChildDeletions') !== undefined))) return;
	const removed = new Map();
	for (const node of lists.length ? childrenNamed(lists[0], 'menuDeletion') : []) {
		const anchor = attr(node, 'anchor');
		if (!anchor || removed.has(anchor)) return;
		removed.set(anchor, node);
	}
	const explicit = new Map();
	for (const node of children.length ? childrenNamed(children[0], 'menu') : []) {
		const key = attr(node, 'identifier');
		if (!key) continue;
		if (explicit.has(key) || removed.has(key)) return;
		explicit.set(key, node);
	}
	return { removed, explicit, list: lists[0], children: children[0] };
}

// Project inherited groups onto the bar without inventing XML nodes or document identifiers.
function inheritedItems(entry) {
	if (!systemItem(entry) || entry.tag !== 'menu') return;
	const key = Object.keys(groups).find(key => attr(entry.el, 'identifier') === identifier(key));
	const state = menuState(entry.el);
	if (!state || !key) return;
	const names = key === 'root' ? ['application', ...groups.root] : groups[key];
	return names.filter(child => !state.removed.has(identifier(child))).map(child => {
		const stored = state.explicit.get(identifier(child));
		return { title: nameOf(child), field: child === 'application' ? 'initialMenu' : fieldId(child), id: stored && attr(stored, 'id') };
	});
}

// A restored setting can leave an empty wrapper for the inherited menu. Keep every
// customization, including comments, unknown attributes and referenced identifiers.
function emptySystemMenu(doc, el, key) {
	const entry = doc.objects.get(attr(el, 'id'));
	if (entry?.el !== el || !systemItem(entry) || !unique(doc, entry) || attr(el, 'title') !== nameOf(key) || el.attrs.length !== 4) return false;
	const blank = node => node.t === 't' && !doc.text.slice(node.s, node.e).trim();
	const state = menuState(el);
	if (!state || state.list || el.kids.some(node => node !== state.children && !blank(node))) return false;
	for (const kid of state.children?.kids ?? []) {
		if (blank(kid)) continue;
		if (kid.t !== 'e' || kid.name !== 'menu') return false;
		const child = groups[key]?.find(child => attr(kid, 'identifier') === identifier(child));
		if (!child || !emptySystemMenu(doc, kid, child)) return false;
	}
	return true;
}

function removeEmptyMenu(doc, node) {
	const ids = new Set();
	const collect = el => {
		if (attr(el, 'id')) ids.add(attr(el, 'id'));
		elements(el).forEach(collect);
	};
	collect(node);
	const check = el => {
		if (el === node) return;
		if (el.attrs.some(a => ids.has(a.v))) throw new Error('This system menu is referenced by another object.');
		elements(el).forEach(check);
	};
	check(doc.root);
	return xml.removeElement(doc.xml, node);
}

function systemSections(doc, entry) {
	const key = Object.keys(groups).find(key => attr(entry.el, 'identifier') === identifier(key));
	const sections = [];
	function visit(parent, el, path, base) {
		const state = menuState(el);
		if (!state) return;
		if (el) base = { el, children: state.children };
		const fields = [];
		sections.push({ section: parent === 'root' ? 'System Provided Items' : nameOf(parent), fields });
		for (const child of groups[parent]) {
			const anchor = identifier(child);
			const node = state.explicit.get(anchor);
			const deletion = state.removed.get(anchor);
			const id = fieldId(child);
			const label = nameOf(child);
			// Hiding a customized submenu would discard that submenu when Interface Builder rewrites it.
			const disabled = node ? !emptySystemMenu(doc, node, child) : Boolean(deletion && (deletion.attrs.length !== 1 || deletion.kids.length));
			const item = node && doc.objects.get(attr(node, 'id'));
			const valid = !deletion && (!node || (systemItem(item) && item.el === node && unique(doc, item) && menuState(node)));
			const addMenuCommand = Boolean(valid && (Object.hasOwn(groups, child) || child === 'help'));
			fields.push({ id, label, type: 'bool', def: !deletion, menu: { el, path, state, anchor, deletion, base, node, child }, disabled, addMenuCommand,
				reason: disabled ? 'Remove customizations before hiding this menu.' : undefined });
			if (valid && Object.hasOwn(groups, child)) {
				if (node) visit(child, node, []);
				else visit(child, undefined, [...path, child], base);
			}
		}
	}
	if (key) visit(key, entry.el, []);
	return sections.filter(section => section.fields.length);
}

function menuSections(doc, entry, sections) {
	const main = entry.scene?.menu;
	if (!main) return sections;
	if (!editableMenu(doc, main) || !unique(doc, entry)) return [];
	const result = systemItem(entry) ? [] : sections.slice();
	if (main === entry) result.unshift({ section: 'Main Menu', fields: [
		{ id: 'initialMenu', label: 'Is Initial Menu', type: 'bool', def: doc.initialMenu === entry.id, menu: { initial: true } },
	] });
	if (systemItem(entry)) result.push(...systemSections(doc, entry));
	return result;
}

function editMenu(doc, entry, field, on) {
	const { initial, el, path, state, anchor, deletion, base, node } = field.menu;
	if (field.disabled) throw new Error(field.reason);
	if (initial) return on ? xml.setAttr(doc.xml, doc.root, 'initialMenu', entry.id) : xml.removeAttr(doc.xml, doc.root, 'initialMenu');
	if (on) {
		const sole = state.list.kids.every(kid => kid === deletion || (kid.t === 't' && !doc.text.slice(kid.s, kid.e).trim()));
		return xml.removeElement(doc.xml, sole ? state.list : deletion);
	}
	const spec = { name: 'menuDeletion', attrs: [['anchor', anchor]] };
	const edits = node ? removeEmptyMenu(doc, node) : [];
	if (state.list) return [...edits, ...insertSpec(doc, state.list, spec)];
	const group = { name: 'systemMenuChildDeletions', kids: [spec] };
	if (el) return [...edits, ...insertSpec(doc, el, group)];
	return insertPath(doc, base, path, group, idFactory(doc));
}

function addMenuCommand(doc, id, fieldId) {
	const entry = doc.objects.get(id);
	const field = entry?.tag === 'menu' && systemItem(entry) && entry.scene?.menu &&
		menuSections(doc, entry, []).flatMap(section => section.fields).find(field => field.id === fieldId);
	if (!field?.addMenuCommand) throw new Error('Choose an enabled system submenu.');
	const { base, path, child, node } = field.menu;
	const nextId = idFactory(doc);
	const command = nextId();
	const spec = { name: 'command', attrs: [['title', 'Action'], ['id', command]] };
	const group = { name: 'children', kids: [spec] };
	const children = node && menuState(node).children;
	const edits = !node ? insertPath(doc, base, [...path, child], group, nextId) :
		children ? insertSpec(doc, children, spec) : insertSpec(doc, node, group, 0);
	return { id: command, edits };
}

function insertPath(doc, base, path, group, nextId) {
	for (let i = path.length - 1; i >= 0; --i) {
		const key = path[i];
		const menu = { name: 'menu', attrs: [['isSystemItem', 'YES'], ['title', nameOf(key)], ['identifier', identifier(key)], ['id', nextId()]], kids: [group] };
		group = { name: 'children', kids: [menu] };
	}
	// Start at the nearest explicitly stored ancestor of the missing path.
	if (base.children) return insertSpec(doc, base.children, group.kids[0]);
	return insertSpec(doc, base.el, group, 0);
}

module.exports = { inheritedItems, editableMenu, menuSections, editMenu, addMenuCommand, checkMenuIdentifier, systemItem, menuChild, responderId };
