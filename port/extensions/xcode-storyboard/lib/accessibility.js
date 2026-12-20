'use strict';
const { attr, elements, removeAttr, setAttr } = require('./xml');
const { checkedContainer } = require('./inspector-fields');

// Defaults exported by IBUIView. An explicit traits mask replaces the implicit traits instead of adding to them.
const accessible = new Set(['label', 'textField', 'textView', 'button', 'switch', 'slider', 'progressView']);
const defaultElement = tag => accessible.has(tag) ? 'YES' : 'NO';
const implicit = new Map([
	['label', 'staticText'], ['imageView', 'image'], ['button', 'button'], ['switch', 'button'], ['progressView', 'updatesFrequently'],
]);

function readTrait(tag, holder, key) {
	const present = holder ? attr(holder, key) === 'YES' : implicit.get(tag) === key;
	// The inspector presents the inverse of the archived notEnabled bit.
	return key === 'notEnabled' ? !present : present;
}

function checkedAccessibility(el, field) {
	const configuration = checkedContainer(el, 'accessibilityConfiguration');
	if (configuration === null || (configuration && field.under !== 'accessibilityConfiguration' &&
		checkedContainer(configuration, field.under) === null)) {
		throw new Error('This accessibility property is a reference or has competing values.');
	}
	if (configuration && field.under === 'accessibilityConfiguration') {
		const strings = elements(configuration).filter(node => attr(node, 'key') === field.attr);
		if (strings.length && (strings.length !== 1 || attr(configuration, field.attr) !== undefined ||
			strings[0].name !== 'string' || strings[0].attrs.length !== 1 || strings[0].kids.some(k => k.t !== 't'))) {
			throw new Error('This accessibility value contains other objects or additional metadata.');
		}
	}
	return configuration;
}

function editTrait(doc, entry, configuration, holder, key, value, addChild) {
	const on = key === 'notEnabled' ? value === 'NO' : value === 'YES';
	if (holder) {
		const edits = on ? setAttr(doc.xml, holder, key, 'YES') : removeAttr(doc.xml, holder, key);
		const any = on || holder.attrs.some(a => a.n !== 'none' && a.n !== key && a.v === 'YES');
		return edits.concat(any ? removeAttr(doc.xml, holder, 'none') : setAttr(doc.xml, holder, 'none', 'YES'));
	}
	const initial = implicit.get(entry.tag);
	const attrs = [['key', 'traits']];
	if (initial && initial !== key) attrs.push([initial, 'YES']);
	if (on) attrs.push([key, 'YES']);
	if (attrs.length === 1) attrs.push(['none', 'YES']);
	const traits = { name: 'accessibilityTraits', attrs };
	if (configuration) return addChild(doc, configuration, traits);
	return addChild(doc, entry.el, { name: 'accessibility', attrs: [['key', 'accessibilityConfiguration']], kids: [traits] });
}

module.exports = { defaultElement, readTrait, checkedAccessibility, editTrait };
