'use strict';
// Structural edits as text edits: frames, constraints, connections, runtime attributes, the initial controller. Each takes
// the opened document and ids from it, validates its arguments, and returns `{ start, end, text }[]`.
const xml = require('./xml');
const { ibNumber } = require('./format');
const { editableReference, frameOf } = require('./model');
const { coerceColor, propertyElement, setKeyed } = require('./props');

const { attr } = xml;
const RELATIONS = ['equal', 'lessThanOrEqual', 'greaterThanOrEqual'];

const need = (value, message) => {
	if (!value) {
		throw new Error(message);
	}
	return value;
};

const finite = (value, name, limit = 1e7) => {
	if (typeof value !== 'number' || !Number.isFinite(value) || Math.abs(value) > limit) {
		throw new Error(`${name} is not a valid number.`);
	}
	return value;
};

function setFrame(doc, id, frame) {
	const entry = need(doc.objects.get(id), 'The object is gone.');
	const found = frameOf(entry.el);
	if (!found || entry.reference) {
		throw new Error('This object has no frame.');
	}
	const edits = [];
	for (const name of ['x', 'y', 'width', 'height']) {
		if (frame[name] !== undefined) {
			const value = finite(frame[name], name);
			if ((name === 'width' || name === 'height') && value < 0) {
				throw new Error('A size cannot be negative.');
			}
			edits.push(...xml.setAttr(doc.xml, found.el, name, ibNumber(value), ['x', 'y', 'width', 'height']));
		}
	}
	return edits;
}

/** A constant, multiplier, priority, relation or active flag of a constraint; a default value removes its attribute. */
function setConstraint(doc, id, field, value) {
	const constraint = need(doc.constraints.get(id), 'The constraint is gone.');
	const el = constraint.el;
	switch (field) {
		case 'constant': {
			const constant = finite(value, 'The constant');
			return constant === 0 ? xml.removeAttr(doc.xml, el, 'constant') : xml.setAttr(doc.xml, el, 'constant', ibNumber(constant));
		}
		case 'multiplier': {
			const text = typeof value === 'number' ? String(value) : value;
			const ok = typeof text === 'string' && text.length <= 80 && /^(?:\d+(?:\.\d+)?)(?::\d+(?:\.\d+)?)?$/.test(text) && text.split(':').every(part => Number(part) > 0);
			if (!ok) {
				throw new Error('The multiplier is a positive number or a ratio such as 16:9.');
			}
			return text === '1' ? xml.removeAttr(doc.xml, el, 'multiplier') : xml.setAttr(doc.xml, el, 'multiplier', text);
		}
		case 'priority': {
			const priority = finite(value, 'The priority', 1000);
			if (!Number.isInteger(priority) || priority < 1) {
				throw new Error('The priority is a whole number from 1 to 1000.');
			}
			return priority === 1000 ? xml.removeAttr(doc.xml, el, 'priority') : xml.setAttr(doc.xml, el, 'priority', String(priority));
		}
		case 'relation':
			if (!RELATIONS.includes(value)) {
				throw new Error('Unknown relation.');
			}
			return value === 'equal' ? xml.removeAttr(doc.xml, el, 'relation') : xml.setAttr(doc.xml, el, 'relation', value);
		case 'isActive':
			if (typeof value !== 'boolean') {
				throw new Error('Active is on or off.');
			}
			return value ? xml.removeAttr(doc.xml, el, 'isActive') : xml.setAttr(doc.xml, el, 'isActive', 'NO');
		default:
			return require('./constraint-fields').setConstraintField(doc, id, field, value);
	}
}

/** Removes `el`, and its container when it was the only element in it (IB writes no empty <constraints/> or <connections/>). */
function removeFromContainer(doc, el) {
	const container = el.parent;
	if (container && xml.elements(container).length === 1 && ['constraints', 'connections', 'userDefinedRuntimeAttributes', 'subviews'].includes(container.name)) {
		return xml.removeElement(doc.xml, container);
	}
	return xml.removeElement(doc.xml, el);
}

const removeConstraint = (doc, id) => require('./structure').removeConstraint(doc, id);
const removeConnection = (doc, id) => removeFromContainer(doc, need(doc.connections.get(id), 'The connection is gone.').el);

const KEY_PATH = /^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*){0,8}$/;
const RUNTIME_AXES = { point: ['x', 'y'], size: ['width', 'height'], rect: ['x', 'y', 'width', 'height'] };
const RUNTIME_TYPES = ['string', 'number', 'boolean', 'nil', 'color', 'image', ...Object.keys(RUNTIME_AXES)];

function runtimeSpec(doc, holder, spec, previous) {
	if (typeof spec?.keyPath !== 'string' || !KEY_PATH.test(spec.keyPath) || spec.keyPath.length > 200) {
		throw new Error('The key path is not valid.');
	}
	if (!RUNTIME_TYPES.includes(spec.type)) {
		throw new Error('Unknown attribute type.');
	}
	if (holder && xml.childrenNamed(holder, 'userDefinedRuntimeAttribute').some(item => item !== previous && attr(item, 'keyPath') === spec.keyPath)) {
		throw new Error('An attribute with this key path already exists.');
	}
	let edits = [];
	const out = { name: 'userDefinedRuntimeAttribute', attrs: [['type', spec.type], ['keyPath', spec.keyPath]] };
	switch (spec.type) {
		case 'image':
		case 'string':
			if (typeof spec.value !== 'string' || spec.value.length > 10000) {
				throw new Error('The value must be text.');
			}
			out.attrs.push(['value', spec.value]);
			break;
		case 'number':
			// Xcode reads a numeric attribute's child only. A value on the wrapper silently becomes zero.
			{
				const value = finite(spec.value, 'The value');
				out.kids = [{ name: Number.isInteger(value) ? 'integer' : 'real', attrs: [['key', 'value'], ['value', String(value)]] }];
			}
			break;
		case 'point':
		case 'size':
		case 'rect':
			out.kids = [{ name: spec.type, attrs: [['key', 'value'], ...RUNTIME_AXES[spec.type].map(axis => [axis, ibNumber(finite(spec.value?.[axis], axis))])] }];
			break;
		case 'boolean':
			if (typeof spec.value !== 'boolean') {
				throw new Error('The value must be on or off.');
			}
			out.attrs.push(['value', spec.value ? 'YES' : 'NO']);
			break;
		case 'color': {
			const color = coerceColor(spec.value);
			if (color.kind === 'default') throw new Error('Choose a color or remove this attribute.');
			const property = propertyElement(doc, { type: 'color', key: 'value' }, color);
			out.kids = [property.spec];
			edits = property.edits;
			break;
		}
		default:
	}
	return { item: out, edits };
}

function canHaveRuntime(entry) {
	if (entry.reference) return false;
	return ['view', 'controller', 'object'].includes(entry.kind) ||
		['barButtonItem', 'tabBarItem', 'navigationItem'].includes(entry.tag);
}

function addRuntime(doc, id, spec) {
	const entry = need(doc.objects.get(id), 'The object is gone.');
	if (!canHaveRuntime(entry)) throw new Error('This object cannot have runtime attributes.');
	const holder = xml.child(entry.el, 'userDefinedRuntimeAttributes');
	const { item, edits } = runtimeSpec(doc, holder, spec);
	if (holder) {
		return [...xml.insertChild(doc.xml, holder, item), ...edits];
	}
	const kids = xml.elements(entry.el);
	const at = kids.findIndex(kid => ['connections', 'variation'].includes(kid.name));
	return [...xml.insertChild(doc.xml, entry.el, { name: 'userDefinedRuntimeAttributes', kids: [item] }, at === -1 ? undefined : at), ...edits];
}

function runtimeAt(doc, id, index) {
	const entry = need(doc.objects.get(id), 'The object is gone.');
	if (entry.reference) throw new Error('A storyboard reference cannot have runtime attributes.');
	const holder = need(xml.child(entry.el, 'userDefinedRuntimeAttributes'), 'The attribute is gone.');
	return { holder, item: need(xml.childrenNamed(holder, 'userDefinedRuntimeAttribute')[index], 'The attribute is gone.') };
}

function setRuntime(doc, id, index, spec) {
	const { item, holder } = runtimeAt(doc, id, index);
	const next = runtimeSpec(doc, holder, spec, item);
	if (spec.type === 'color' && attr(item, 'type') === 'color') {
		const values = xml.elements(item).filter(el => attr(el, 'key') === 'value');
		if (values.length !== 1 || values[0].name !== 'color') throw new Error('This runtime color has an ambiguous value.');
		return [...xml.setAttr(doc.xml, item, 'keyPath', spec.keyPath), ...setKeyed(doc, item, 'value', next.item.kids[0]), ...next.edits];
	}
	const indent = xml.indentOf(doc.text, item) ?? '';
	const text = xml.render(next.item, indent, xml.eolOf(doc.text)).slice(indent.length);
	return [{ start: item.s, end: item.e, text }, ...next.edits];
}

function removeRuntime(doc, id, index) {
	return removeFromContainer(doc, runtimeAt(doc, id, index).item);
}

function setInitial(doc, id, initial = true) {
	if (typeof initial !== 'boolean') throw new Error('Initial must be on or off.');
	if (doc.kind !== 'storyboard' || !doc.supported) throw new Error('Only storyboards have an initial controller.');
	const entry = need(doc.objects.get(id), 'The object is gone.');
	if (entry.kind !== 'controller' || entry.scene?.controller !== entry || doc.duplicates?.includes(id) ||
		(entry.reference && !editableReference(doc, entry))) {
		throw new Error('Select the unique view controller of a scene.');
	}
	if (initial) return xml.setAttr(doc.xml, doc.root, 'initialViewController', id);
	if (doc.initialViewController !== id) return [];
	if (doc.launchScreen) throw new Error('A launch screen needs an initial controller.');
	return xml.removeAttr(doc.xml, doc.root, 'initialViewController');
}

module.exports = { RUNTIME_AXES, canHaveRuntime, setFrame, setConstraint, removeConstraint, removeConnection, addRuntime, setRuntime, removeRuntime, setInitial, removeFromContainer, need, finite };
