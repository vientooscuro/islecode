'use strict';
const xml = require('./xml');
const { screenOf } = require('./devices');
const { insertSpec } = require('./scenes');
const { frameOf } = require('./model');
const { ibNumber } = require('./format');
const { attr, elements } = xml;

const metricKey = 'simulatedDestinationMetrics';
const sizeKey = 'freeformSize';
const metricTag = 'freeformSimulatedSizeMetrics';
const keyed = (el, key) => elements(el).filter(node => attr(node, 'key') === key);
const positive = value => value > 0 && value <= 1e9;

function simulatedSize(el) {
	if (!el || keyed(el, metricKey)[0]?.name !== metricTag) return;
	const size = keyed(el, sizeKey)[0];
	if (size?.name !== 'size') return;
	const width = Number(attr(size, 'width'));
	const height = Number(attr(size, 'height'));
	if (positive(width) && positive(height)) return { width, height };
}

function simulatedSizeMode(el) {
	return keyed(el, metricKey)[0]?.name === metricTag ? 'freeform' : 'inferred';
}

// The size is a designer setting on the controller. The root view's constraints and frame remain untouched.
function editSimulatedSize(doc, entry, field, value) {
	const el = entry.el;
	const checked = (key, name) => {
		const nodes = keyed(el, key);
		const node = nodes[0];
		if (nodes.length > 1 || (node && (node.name !== name || node.attrs.some(a => ['id', 'ref', 'reference'].includes(a.n)) || elements(node).length))) {
			throw new Error('The controller has unsupported or ambiguous simulated size metrics.');
		}
		return node;
	};
	const metrics = checked(metricKey, metricTag);
	const size = checked(sizeKey, 'size');
	if (field.simulatedMode && value !== 'freeform') {
		const existing = [metrics, size].filter(Boolean);
		if (existing.some(node => node.kids.length || node.attrs.some(a => !(node === size ? ['key', 'width', 'height'] : ['key']).includes(a.n)))) {
			throw new Error('The simulated size contains additional properties.');
		}
		return existing.flatMap(node => xml.removeElement(doc.xml, node));
	}
	const view = keyed(el, 'view')[0];
	const frame = view && frameOf(view);
	const device = screenOf(doc.device?.id, doc.device?.orientation);
	const specs = [];
	const edits = [];
	if (!metrics) specs.push({ name: metricTag, attrs: [['key', metricKey]] });
	const attrs = [['key', sizeKey]];
	for (const axis of ['width', 'height']) {
		if (size && field.attr !== axis && positive(Number(attr(size, axis)))) continue;
		const dimension = field.attr === axis ? value : ibNumber(positive(frame?.[axis]) ? frame[axis] : device[axis]);
		if (size) edits.push(...xml.setAttr(doc.xml, size, axis, dimension));
		else attrs.push([axis, dimension]);
	}
	if (!size) specs.push({ name: 'size', attrs });
	if (specs.length) {
		const indent = (xml.indentOf(doc.text, el) ?? '') + '    ';
		const eol = xml.eolOf(doc.text);
		const before = elements(el).findIndex(node => node === size || ['connections', 'variation', 'userDefinedRuntimeAttributes'].includes(node.name));
		const rendered = specs.map(spec => xml.render(spec, indent, eol)).join(eol);
		edits.push(...insertSpec(doc, el, rendered, before === -1 ? undefined : before));
	}
	return edits;
}

module.exports = { simulatedSize, simulatedSizeMode, editSimulatedSize };
