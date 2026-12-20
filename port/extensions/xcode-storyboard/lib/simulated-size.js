'use strict';
const xml = require('./xml');
const { screenOf } = require('./devices');
const { insertSpec } = require('./scenes');
const { frameOf } = require('./model');
const { ibNumber } = require('./format');
const { SIZE_TAGS } = require('./view-metrics');
const { attr, elements } = xml;

const metricKey = 'simulatedDestinationMetrics';
const sizeKey = 'freeformSize';
const modes = new Map(Object.entries(SIZE_TAGS).map(([mode, tag]) => [tag, mode]));
const keyed = (el, key) => elements(el).filter(node => attr(node, 'key') === key);
const positive = value => value > 0 && value <= 1e9;

function simulatedSize(el) {
	if (!el || simulatedSizeMode(el) !== 'freeform') return;
	const size = keyed(el, sizeKey)[0];
	if (size?.name !== 'size') return;
	const width = Number(attr(size, 'width'));
	const height = Number(attr(size, 'height'));
	if (positive(width) && positive(height)) return { width, height };
}

function simulatedSizeMode(el) {
	if (!el || attr(el, metricKey) !== undefined) return;
	const nodes = keyed(el, metricKey);
	if (nodes.length === 0) return 'inferred';
	if (nodes.length === 1) return modes.get(nodes[0].name);
}

// Controllers store a separate size. A top-level XIB view takes its freeform dimensions from its frame.
function editSimulatedSize(doc, entry, field, value) {
	const el = entry.el;
	const checked = key => {
		const nodes = keyed(el, key);
		const node = nodes[0];
		if (attr(el, key) !== undefined || nodes.length > 1 || (node && (
			(key === metricKey ? !modes.has(node.name) : node.name !== 'size') ||
			node.attrs.some(a => ['id', 'ref', 'reference', 'target', 'source', 'destination'].includes(a.n)) || elements(node).length))) {
			throw new Error('This object has unsupported or ambiguous simulated size metrics.');
		}
		return node;
	};
	const metrics = checked(metricKey);
	const size = checked(sizeKey);
	const mode = field.simulatedMode ? value || 'inferred' : 'freeform';
	const tag = SIZE_TAGS[mode];
	const edits = [], specs = [];
	if (metrics && metrics.name !== tag) {
		if (metrics.kids.length || metrics.attrs.some(a => a.n !== 'key')) throw new Error('The simulated size contains additional properties.');
		if (tag) edits.push({ start: metrics.s, end: metrics.e, text: xml.render({ name: tag, attrs: [['key', metricKey]] }, '') });
		else edits.push(...xml.removeElement(doc.xml, metrics));
	} else if (tag && !metrics) {
		specs.push({ name: tag, attrs: [['key', metricKey]] });
	}
	if (size && (entry.kind !== 'controller' || metrics?.name !== SIZE_TAGS.freeform)) {
		throw new Error('The freeform size is not paired with a freeform controller.');
	}
	if (mode === 'freeform' && entry.kind === 'controller') {
		const view = keyed(el, 'view')[0];
		const frame = view && frameOf(view);
		const device = screenOf(doc.device?.id, doc.device?.orientation);
		const attrs = [['key', sizeKey]];
		for (const axis of ['width', 'height']) {
			if (size && field.attr !== axis && attr(size, axis) !== undefined) continue;
			const dimension = field.attr === axis ? value : ibNumber(positive(frame?.[axis]) ? frame[axis] : device[axis]);
			if (size) edits.push(...xml.setAttr(doc.xml, size, axis, dimension));
			else attrs.push([axis, dimension]);
		}
		if (!size) specs.push({ name: 'size', attrs });
	} else if (size) {
		if (size.kids.length || size.attrs.some(a => !['key', 'width', 'height'].includes(a.n))) {
			throw new Error('The simulated size contains additional properties.');
		}
		edits.push(...xml.removeElement(doc.xml, size));
	}
	if (specs.length) {
		const indent = (xml.indentOf(doc.text, el) ?? '') + '    ';
		const eol = xml.eolOf(doc.text);
		const before = elements(el).findIndex(node => attr(node, 'key') === 'canvasLocation' || ['connections', 'variation', 'userDefinedRuntimeAttributes'].includes(node.name));
		const rendered = specs.map(spec => xml.render(spec, indent, eol)).join(eol);
		edits.push(...insertSpec(doc, el, rendered, before === -1 ? undefined : before));
	}
	return edits;
}

module.exports = { simulatedSize, simulatedSizeMode, editSimulatedSize };
