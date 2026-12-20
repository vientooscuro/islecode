'use strict';
const xml = require('./xml');
const { ibNumber } = require('./format');
const { attr } = xml;

const SIZE_TAGS = {
	freeform: 'freeformSimulatedSizeMetrics',
	formSheet: 'modalFormSheetSimulatedSizeMetrics',
	pageSheet: 'modalPageSheetSimulatedSizeMetrics',
	primary: 'splitViewMasterSimulatedSizeMetrics',
	secondary: 'splitViewDetailSimulatedSizeMetrics',
};
const SIZE_MODE = {
	id: 'simulatedSizeMode', label: 'Size', type: 'enum', simulatedMode: true,
	values: ['inferred', ...Object.keys(SIZE_TAGS)], required: true,
};

function option(el, id, label, name, values) {
	const raw = attr(el, name);
	if ((raw !== undefined && !values.includes(raw)) || el.kids.some(child => child.t === 'e' && attr(child, 'key') === name)) return;
	return { id, label, type: 'enum', attr: name, values, def: values[0], required: true, omitDefault: true };
}

function appContext(el) {
	return option(el, 'simulatedAppContext', 'Simulated App Context', 'simulatedAppContext', ['none', 'notificationCenter']);
}

function keyboardField(doc, entry) {
	if (doc.platform !== 'ios' || entry?.kind !== 'controller' || entry.reference) return;
	return option(entry.el, 'simulatedKeyboard', 'Keyboard', 'keyboardType', ['inferred', 'off', 'on']);
}

// A missing rect denotes the full unit rectangle. An omitted component in a stored rect is zero.
const STRETCH = { x: 0, y: 0, width: 1, height: 1 };
function stretching(rect) {
	return { section: 'Stretching', fields: Object.entries(STRETCH).map(([axis, initial]) => {
		const label = axis[0].toUpperCase() + axis.slice(1);
		return {
			id: 'contentStretch' + label, label, type: 'number', under: 'contentStretch', attr: axis,
			min: 0, max: 1, step: 0.05, def: rect ? 0 : initial,
		};
	}) };
}

function editStretch(doc, el, rect, axis, value, addChild) {
	if (!rect) {
		const attrs = [['key', 'contentStretch']];
		for (const [key, initial] of Object.entries(STRETCH)) attrs.push([key, key === axis ? value : ibNumber(initial)]);
		return addChild(doc, el, { name: 'rect', attrs });
	}
	if (!rect.kids.length && rect.attrs.every(a => a.n === 'key' || Object.hasOwn(STRETCH, a.n)) &&
		Object.entries(STRETCH).every(([key, initial]) => Number(key === axis ? value : attr(rect, key) ?? 0) === initial)) {
		return xml.removeElement(doc.xml, rect);
	}
	return xml.setAttr(doc.xml, rect, axis, value);
}

module.exports = { SIZE_TAGS, SIZE_MODE, appContext, keyboardField, stretching, editStretch };
