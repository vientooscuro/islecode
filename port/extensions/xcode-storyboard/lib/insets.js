'use strict';

const { attr, elements } = require('./xml');
const { ibNumber } = require('./format');

const SIDES = {
	inset: { minX: 'leading', minY: 'top', maxX: 'trailing', maxY: 'bottom' },
	edgeInsets: { top: 'top', left: 'leading', bottom: 'bottom', right: 'trailing' },
	directionalEdgeInsets: { top: 'top', leading: 'leading', bottom: 'bottom', trailing: 'trailing' },
};

function readInsets(field, node) {
	if (!node || !Object.hasOwn(SIDES, node.name)) return;
	const value = Object.fromEntries(Object.entries(SIDES[node.name]).map(([key, side]) => [side, Number(attr(node, key) ?? 0)]));
	if (field.fixedKey && attr(node, 'key') === field.fixedKey) value.mode = 'fixed';
	return value;
}

function coerceInsets(field, value) {
	if (value === '') return value;
	if (!value || typeof value !== 'object' || Array.isArray(value) ||
		!Object.keys(SIDES.directionalEdgeInsets).every(side => typeof value[side] === 'number' && Math.abs(value[side]) <= 1e6)) {
		throw new Error('Margins are four numbers.');
	}
	const { top, leading, bottom, trailing, mode } = value;
	if (mode !== undefined && (!field.fixedKey || !['fixed', 'directional'].includes(mode))) throw new Error('Choose a layout margins mode.');
	return { top, leading, bottom, trailing, mode };
}

function validInsets(field, node) {
	const fixed = field.fixedKey && attr(node, 'key') === field.fixedKey;
	// Older files can use minX/minY. Write the physical form accepted by Interface Builder.
	if (fixed ? !['inset', 'edgeInsets'].includes(node.name) : node.name !== field.tag) return false;
	return Object.hasOwn(SIDES, node.name) && !node.kids.length && node.attrs.every(a => a.n === 'key' || Object.hasOwn(SIDES[node.name], a.n));
}

function insetSpec(field, value, previous) {
	if (value === '') return;
	const fixed = field.fixedKey && (value.mode === 'fixed' || (value.mode === undefined && previous && attr(previous, 'key') === field.fixedKey));
	const name = fixed ? 'edgeInsets' : field.tag;
	const sides = Object.entries(SIDES[name]).map(([key, side]) => [key, ibNumber(value[side])]);
	return { name, attrs: [['key', fixed ? field.fixedKey : field.key], ...sides] };
}

function insetNode(holder, field) {
	const matches = elements(holder).filter(k => attr(k, 'key') === field.key || (field.fixedKey && attr(k, 'key') === field.fixedKey));
	if (matches.length > 1 || (matches.length && !validInsets(field, matches[0]))) {
		throw new Error('These insets are ambiguous or contain additional properties.');
	}
	return matches[0];
}

module.exports = { readInsets, coerceInsets, validInsets, insetNode, insetSpec };
