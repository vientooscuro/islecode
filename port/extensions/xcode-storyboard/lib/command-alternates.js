'use strict';
// UIKit uses the same six modifiers for both commands. IB archives a controller shortcut
// as a number and a menu alternate as a keyed set of flags.
const xml = require('./xml');
const { attr, elements } = xml;
const MODIFIERS = [
	['Command', 'Command', 20], ['Option', 'Option', 19], ['Shift', 'Shift', 17], ['Control', 'Control', 18],
	['CapsLock', 'Caps Lock', 16], ['NumericPad', 'Numeric Pad', 21],
];
const FLAGS = MODIFIERS.map(([id, , bit]) => [id[0].toLowerCase() + id.slice(1), 1 << bit]);
const ALL = FLAGS.reduce((bits, [, flag]) => bits | flag, 0);
// Offer Option, Shift, then combinations with Control and Command before Caps Lock and the keypad.
const COMBINATIONS = Array.from({ length: 63 }, (_, i) =>
	[19, 17, 18, 20, 16, 21].reduce((mask, bit, index) => ((i + 1) & (1 << index)) ? mask | (1 << bit) : mask, 0));
const reference = el => el.attrs.some(a => ['ref', 'reference', 'source', 'destination', 'target'].includes(a.n));
const unique = (doc, el, id) => id && doc.objects.get(id)?.el === el && !doc.duplicates?.includes(id) &&
	!doc.connections.has(id) && !doc.constraints.has(id);

function alternates(doc, owner) {
	if (owner?.tag !== 'command' || owner.parent?.tag !== 'menu' || owner.el.parent.name !== 'children' ||
		!doc.supported || doc.launchScreen || !unique(doc, owner.el, owner.id) || reference(owner.el) || attr(owner.el, 'alternates') !== undefined) return;
	const holders = elements(owner.el).filter(el => el.name === 'alternates' || attr(el, 'key') === 'alternates');
	if (!holders.length) return [];
	const holder = holders[0];
	if (holders.length !== 1 || holder.name !== 'alternates' || attr(holder, 'id') !== undefined || reference(holder)) return;
	const items = elements(holder);
	for (const item of items) {
		const id = attr(item, 'id');
		if (item.name !== 'commandAlternate' || reference(item) || (id !== undefined && !unique(doc, item, id))) return;
	}
	return items;
}

const isAlternate = (doc, entry) => entry.tag === 'commandAlternate' && alternates(doc, entry.parent)?.includes(entry.el) === true;

function flagsOf(item) {
	const nodes = elements(item).filter(node => node.name === 'keyModifierFlags' || attr(node, 'key') === 'modifierFlags');
	const raw = attr(item, 'modifierFlags');
	if (raw !== undefined) {
		// Recover a legacy numeric mask only if every bit can be represented in the keyed form.
		const value = Number(raw);
		if (!nodes.length && /^\d+$/.test(raw) && value <= ALL && (value & ALL) === value) return { mask: value, legacy: true };
		return;
	}
	const node = nodes[0];
	if (!node) return { mask: 0 };
	if (nodes.length !== 1 || node.name !== 'keyModifierFlags' || attr(node, 'key') !== 'modifierFlags' ||
		attr(node, 'id') !== undefined || reference(node) || elements(node).length) return;
	let mask = 0;
	for (const [key, bit] of FLAGS) {
		const value = attr(node, key);
		if (value === 'YES') mask |= bit;
		else if (value !== undefined && value !== 'NO') return;
	}
	return { mask, node };
}

function shortcutFlags(el) {
	const flags = flagsOf(el);
	if (!flags) return;
	const node = flags.node;
	if (node && (node.kids.length || node.attrs.some(a => a.n !== 'key' && !FLAGS.some(([key]) => a.n === key)))) return;
	return flags;
}

function readAlternateModifier(item, bit) {
	const flags = flagsOf(item);
	return flags && Boolean(flags.mask & (1 << bit));
}

function usedModifiers(owner, items, exclude) {
	const used = new Set();
	for (const el of [owner.el, ...items]) {
		if (el === exclude) continue;
		const flags = flagsOf(el);
		if (!flags) return;
		used.add(flags.mask);
	}
	return used;
}

const flagsSpec = mask => ({
	name: 'keyModifierFlags', attrs: [['key', 'modifierFlags'], ...FLAGS.filter(([, bit]) => mask & bit).map(([key]) => [key, 'YES'])],
});

function newAlternate(doc, owner) {
	const items = alternates(doc, owner);
	const used = items && usedModifiers(owner, items);
	if (!used) return;
	const mask = COMBINATIONS.find(value => !used.has(value));
	if (mask) return {
		name: 'commandAlternate', attrs: [['title', 'Alternate ' + (items.length + 1)], ['actionName', 'copy:']],
		kids: [flagsSpec(mask)],
	};
}

function editAlternateModifier(doc, owner, item, bit, value) {
	const items = alternates(doc, owner);
	const flags = items?.includes(item) && flagsOf(item);
	const used = flags && usedModifiers(owner, items, item);
	if (!used) throw new Error('This command has ambiguous or unsupported modifier flags.');
	const flag = 1 << bit;
	const mask = value === 'YES' ? flags.mask | flag : flags.mask & ~flag;
	if (!mask) throw new Error('Choose another modifier before clearing the last one.');
	if (used.has(mask)) throw new Error('This command already uses that modifier combination.');
	if (!flags.node) {
		const edits = xml.insertChild(doc.xml, item, flagsSpec(mask));
		if (flags.legacy) edits.push(...xml.removeAttr(doc.xml, item, 'modifierFlags'));
		return edits;
	}
	const [key] = FLAGS.find(([, bits]) => bits === flag);
	return value === 'YES' ? xml.setAttr(doc.xml, flags.node, key, value) : xml.removeAttr(doc.xml, flags.node, key);
}

module.exports = { MODIFIERS, alternates, isAlternate, newAlternate, shortcutFlags, readAlternateModifier, editAlternateModifier };
