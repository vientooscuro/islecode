'use strict';
// The inspector of one object as data: Identity, Attributes, Size, Connections and runtime attributes.
const { attr, child } = require('./xml');
const { uikitName, labelOf, SIZE_FIELDS } = require('./schema');
const { readField, fieldsOf } = require('./props');
const { frameOf, userDefinedAttributes, variationsOf } = require('./model');
const { variationFields, variationKeys } = require('./variations');
const { nameOf, constraintLabel, connectionLabel } = require('./outline');

function describeField(doc, entry, field) {
	const out = { id: field.id, label: field.label, type: field.type };
	for (const key of ['values', 'min', 'max', 'step', 'optionalEmpty']) {
		if (field[key] !== undefined) {
			out[key] = field[key];
		}
	}
	out.value = readField(doc, entry, field);
	return out;
}

function autoresizing(entry) {
	const mask = entry.el.kids.find(kid => kid.t === 'e' && kid.name === 'autoresizingMask');
	if (!mask) {
		return undefined;
	}
	const flags = {};
	for (const name of ['flexibleMinX', 'widthSizable', 'flexibleMaxX', 'flexibleMinY', 'heightSizable', 'flexibleMaxY']) {
		flags[name] = attr(mask, name) === 'YES';
	}
	return flags;
}

function describeConstraint(doc, c) {
	return {
		id: c.id, label: constraintLabel(doc, c), relation: c.relation, constant: c.constant, multiplier: c.multiplier,
		priority: c.priority, isActive: c.isActive, firstAttribute: c.firstAttribute, secondAttribute: c.secondAttribute,
		hasSecond: c.second !== undefined, variations: c.variations.map(v => v.key), variationFields: variationFields(doc, c),
	};
}

function inspect(doc, id) {
	const entry = doc.objects.get(id);
	if (!entry) {
		return undefined;
	}
	const { identity, sections } = fieldsOf(entry.tag, doc, entry);
	const el = entry.el;
	const out = {
		id,
		tag: entry.tag,
		kind: entry.kind,
		name: nameOf(entry),
		cls: uikitName(entry.tag),
		title: labelOf(entry.tag),
		generic: sections.length === 0,
		identity: identity.map(field => describeField(doc, entry, field)),
		sections: sections.map(section => ({ name: section.section, fields: section.fields.map(field => describeField(doc, entry, field)) })),
		initial: entry.kind === 'controller' ? doc.initialViewController === id : undefined,
	};
	if (entry.kind === 'view' || entry.kind === 'controller' || entry.kind === 'guide') {
		const frame = frameOf(el);
		out.size = {
			frame: frame && { x: frame.x, y: frame.y, width: frame.width, height: frame.height },
			fixedFrame: attr(el, 'fixedFrame') === 'YES',
			autoresizing: autoresizing(entry),
			fields: entry.kind === 'view' ? SIZE_FIELDS.map(field => ({ id: field.id, label: field.label, type: field.type, min: field.min, max: field.max, value: readField(doc, entry, field), def: field.def })) : [],
			constraints: entry.constraints.map(c => describeConstraint(doc, c)),
			referencing: referencingConstraints(doc, entry),
		};
	}
	out.connections = {
		outgoing: entry.connections.map(c => connectionRow(doc, c)),
		incoming: [...doc.connections.values()].filter(c => c.destination === id && c.owner !== entry && c.kind !== 'relationship').map(c => ({ ...connectionRow(doc, c), from: nameOf(c.owner), fromId: c.owner.id })),
	};
	out.runtime = userDefinedAttributes(el).map((a, index) => ({ index, type: a.type, keyPath: a.keyPath, value: a.value ?? (a.element ? `<${a.element.name}>` : '') }));
	out.variations = variationsOf(el).map(v => v.key);
	out.variationKeys = variationKeys(doc);
	out.variationFields = variationFields(doc, entry);
	out.canHaveRuntime = entry.kind === 'view' || entry.kind === 'controller' || entry.kind === 'object';
	return out;
}

/** Constraints held by other views that mention this one, so that a deleted or edited view shows what depends on it. */
function referencingConstraints(doc, entry) {
	const out = [];
	for (const c of doc.constraints.values()) {
		if ((c.first === entry.id || c.second === entry.id) && c.owner !== entry) {
			out.push(describeConstraint(doc, c));
		}
	}
	return out;
}

function connectionRow(doc, c) {
	const broken = c.destination !== undefined && !doc.objects.has(c.destination);
	return { id: c.id, kind: c.kind, label: connectionLabel(doc, c), property: c.property, selector: c.selector, eventType: c.eventType, segueKind: c.segueKind, identifier: c.identifier, relationship: c.relationship, destination: c.destination, collectionClass: c.collectionClass, broken };
}

module.exports = { inspect, describeField };
