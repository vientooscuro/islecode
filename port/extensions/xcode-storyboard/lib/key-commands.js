'use strict';
// UIKeyCommand stores one numeric UIKeyModifierFlags mask (UIKit/UICommand.h). Keep bits
// that a newer SDK may have defined, including those above JavaScript's 32-bit bitwise range.
const xml = require('./xml');
const { SIMULATED_CONTROLLERS } = require('./schema');
const { attr, elements } = xml;
const INITIAL_FLAGS = (1n << 20n) | (1n << 19n) | (1n << 17n); // Command + Option + Shift
const KEY_ORDER = 'kljabcdefghimnopqrstuvwxyz0123456789';
const reference = el => el.attrs.some(a => ['ref', 'reference', 'source', 'destination', 'target'].includes(a.n));
const normalKey = value => value.normalize('NFC').toLowerCase();

function flagsOf(el) {
	const raw = attr(el, 'modifierFlags') ?? '0';
	if (!/^\d{1,20}$/.test(raw)) return;
	const mask = BigInt(raw);
	if (mask < (1n << 64n)) return mask;
}

function readModifier(el, bit) {
	const flags = flagsOf(el);
	return flags === undefined ? undefined : (flags & (1n << BigInt(bit))) !== 0n;
}

function commands(doc, owner) {
	if (!doc.supported || doc.launchScreen || owner?.kind !== 'controller' || !SIMULATED_CONTROLLERS.includes(owner.tag)) return;
	if (doc.kind === 'storyboard' ? owner.scene?.controller !== owner : owner.el.parent?.name !== 'objects') return;
	if (doc.duplicates?.includes(owner.id) || reference(owner.el) || attr(owner.el, 'keyCommands') !== undefined) return;
	const holders = elements(owner.el).filter(el => el.name === 'keyCommands' || attr(el, 'key') === 'keyCommands');
	if (!holders.length) return [];
	const holder = holders[0];
	if (holders.length > 1 || holder.name !== 'keyCommands' || holder.attrs.length) return;
	const items = elements(holder);
	for (const item of items) {
		const id = attr(item, 'id');
		if (item.name !== 'keyCommand' || !id || reference(item) || flagsOf(item) === undefined) return;
		if (doc.duplicates?.includes(id) || doc.objects.get(id)?.el !== item) return;
		if (elements(item).some(node => ['input', 'actionName', 'discoverabilityTitle', 'modifierFlags'].includes(attr(node, 'key')))) return;
	}
	return items;
}

function shortcutTitle(input, hasModifier) {
	const modifiers = [[21, 'Num '], [16, '⇪'], [18, '⌃'], [19, '⌥'], [17, '⇧'], [20, '⌘']];
	const prefix = modifiers.map(([bit, symbol]) => hasModifier(bit) ? symbol : '').join('');
	return prefix + (input === ' ' ? 'Space' : input.toUpperCase());
}

const singleKey = value => [...value.normalize('NFC')].length === 1 && !/[\u0000-\u001f\u007f-\u009f]/.test(value);
const matches = (el, input, mask) => flagsOf(el) === mask && normalKey(attr(el, 'input') ?? '') === normalKey(input);

function acceptsShortcut(doc, owner, input, mask) {
	const items = commands(doc, owner);
	return items && !items.some(el => matches(el, input, BigInt(mask)));
}

function newKeyCommand(doc, owner) {
	const items = commands(doc, owner);
	if (!items) return;
	const used = new Set(items.filter(el => flagsOf(el) === INITIAL_FLAGS).map(el => normalKey(attr(el, 'input') ?? '')));
	// Avoid standard Command shortcuts. The initial responder action is non-destructive.
	for (const input of KEY_ORDER) {
		if (!used.has(input)) return { name: 'keyCommand', attrs: [
			['input', input], ['modifierFlags', String(INITIAL_FLAGS)], ['actionName', 'copy:'], ['discoverabilityTitle', 'Copy'],
		] };
	}
}

function isKeyCommand(doc, entry) {
	return entry.tag === 'keyCommand' && commands(doc, entry.parent)?.includes(entry.el) === true;
}

function editKeyCommand(doc, entry, field, value) {
	const items = commands(doc, entry.parent);
	if (!items?.includes(entry.el)) throw new Error('This controller has ambiguous key commands.');
	if (field.attr === 'discoverabilityTitle' && !value.trim()) throw new Error('Enter a title for this key command.');
	if (field.attr === 'actionName' && !/^[A-Za-z_]\w*:$/.test(value)) throw new Error('Enter a one-argument selector such as copy:.');
	const changingKey = field.attr === 'input';
	if (changingKey && !singleKey(value)) {
		throw new Error('Enter a single key.');
	}
	if (!changingKey && !field.modifierBit) return xml.setAttr(doc.xml, entry.el, field.attr, value);
	const input = changingKey ? value : attr(entry.el, 'input') ?? '';
	const flags = flagsOf(entry.el);
	const bit = field.modifierBit ? 1n << BigInt(field.modifierBit) : 0n;
	const next = value === 'YES' ? flags | bit : flags & ~bit;
	if (items.some(item => item !== entry.el && matches(item, input, next))) {
		throw new Error('This controller already has a command for that shortcut.');
	}
	if (changingKey) return xml.setAttr(doc.xml, entry.el, 'input', value);
	return next === 0n ? xml.removeAttr(doc.xml, entry.el, 'modifierFlags') : xml.setAttr(doc.xml, entry.el, 'modifierFlags', String(next));
}

module.exports = { shortcutTitle, singleKey, acceptsShortcut, readModifier, newKeyCommand, editKeyCommand, isKeyCommand };
