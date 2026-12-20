'use strict';
// A reset is scoped to one keyed group, but it can affect states the inspector is not displaying.
// Only discard supported values. Keep references, unknown fields and comments intact.
const xml = require('./xml');
const { attr } = xml;

const attributes = (...names) => Object.fromEntries(names.map(name => [name, true]));
const background = {
	backgroundEffect: true, backgroundColor: 'color', backgroundImage: 'imageReference',
	backgroundImageContentMode: true, shadowColor: 'color', shadowImage: 'imageReference',
};
const title = { titleTextAttributes: 'textAttributes', titlePositionAdjustment: 'offsetWrapper' };
const buttons = { buttonAppearance: 'barButtonItemAppearance', doneButtonAppearance: 'barButtonItemAppearance' };
const states = (tag, names) => Object.fromEntries(names.map(name => [name, tag]));
const groups = new Map([
	['navigationBarAppearance', {
		...background, ...title, ...buttons, largeTitleTextAttributes: 'textAttributes', backButtonAppearance: 'barButtonItemAppearance',
	}],
	['toolbarAppearance', { ...background, ...buttons }],
	['tabBarAppearance', {
		...background, selectionIndicatorTintColor: 'color', selectionIndicatorImage: 'imageReference',
		stackedItemPositioning: true, stackedItemWidth: true, stackedItemSpacing: true,
		stackedLayoutAppearance: 'tabBarItemAppearance', inlineLayoutAppearance: 'tabBarItemAppearance', compactInlineLayoutAppearance: 'tabBarItemAppearance',
	}],
	['barButtonItemAppearance', states('barButtonItemStateAppearance', ['normal', 'highlighted', 'disabled', 'focused'])],
	['tabBarItemAppearance', states('tabBarItemStateAppearance', ['normal', 'selected', 'disabled', 'focused'])],
	['barButtonItemStateAppearance', { ...title, backgroundImage: 'imageReference', backgroundImagePositionAdjustment: 'offsetWrapper' }],
	['tabBarItemStateAppearance', {
		...title, iconColor: 'color', badgePositionAdjustment: 'offsetWrapper', badgeBackgroundColor: 'color',
		badgeTextAttributes: 'textAttributes', badgeTitlePositionAdjustment: 'offsetWrapper',
	}],
	['textAttributes', { fontDescription: 'fontDescription', textColor: 'color', textShadowColor: 'color', textShadowOffset: 'offsetWrapper' }],
	['fontDescription', attributes('name', 'family', 'type', 'weight', 'style', 'pointSize')],
	['color', attributes('red', 'green', 'blue', 'white', 'alpha', 'colorSpace', 'customColorSpace', 'systemColor', 'name')],
	['imageReference', attributes('image', 'catalog', 'symbolScale')],
	['offsetWrapper', attributes('horizontal', 'vertical')],
	['nil', {}],
]);

function supported(doc, node) {
	const keys = groups.get(node.name);
	if (!keys) return false;
	const seen = new Set();
	for (const { n } of node.attrs) {
		if (n === 'key') continue;
		if (keys[n] !== true && keys[n] !== 'imageReference') return false;
		seen.add(n);
	}
	for (const kid of node.kids) {
		if (kid.t === 't' && !doc.text.slice(kid.s, kid.e).trim()) continue;
		if (kid.t !== 'e') return false;
		const key = attr(kid, 'key');
		if (!Object.hasOwn(keys, key) || seen.has(key)) return false;
		if (kid.name !== keys[key] && !(kid.name === 'nil' && keys[key] === 'color')) return false;
		if (!supported(doc, kid)) return false;
		seen.add(key);
	}
	return true;
}

function clearAppearance(doc, holder) {
	if (!supported(doc, holder)) throw new Error('Resetting this appearance would remove additional properties.');
	return xml.removeElement(doc.xml, holder);
}

function checkBarValue(doc, holder, field) {
	const values = xml.elements(holder).filter(node => attr(node, 'key') === field.key);
	const node = values[0];
	const expected = field.type === 'font' ? 'fontDescription' : 'color';
	if (attr(holder, field.key) !== undefined || values.length > 1 || (node &&
		((node.name !== expected && node.name !== 'nil') || !supported(doc, node)))) {
		throw new Error('This appearance value is ambiguous or has additional properties.');
	}
}

module.exports = { checkBarValue, clearAppearance };
