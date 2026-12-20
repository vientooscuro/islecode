'use strict';
// The inspector of one object as data: Identity, Attributes, Size, Connections and runtime attributes.
const { attr, child } = require('./xml');
const { uikitName, labelOf, SIZE_FIELDS } = require('./schema');
const { readField, fieldsOf, readColor } = require('./props');
const { actionEvents, unwindContext, connectionFields, popoverAnchor, relationships } = require('./connection-fields');
const { RUNTIME_AXES, canHaveRuntime } = require('./edit');
const { editableReference, frameOf, userDefinedAttributes, variationsOf } = require('./model');
const { layoutFields, pinGuides } = require('./layout-guides');
const { variationFields, variationKeys } = require('./variations');
const { kindsFor, containerOf, VIEW_KINDS, GESTURE_KINDS, tableModes } = require('./structure');
const { responderId, systemItem } = require('./main-menu');
const { nameOf, constraintLabel, connectionLabel } = require('./outline');

function describeField(doc, entry, field) {
	const out = { id: field.id, label: field.label, type: field.type };
	for (const key of ['values', 'min', 'max', 'step', 'optionalEmpty', 'labels', 'disabled', 'reason']) {
		if (field[key] !== undefined) {
			out[key] = field[key];
		}
	}
	if (field.addMenuCommand) out.addMenuCommand = true;
	if (field.type === 'insets') out.directional = field.tag === 'directionalEdgeInsets';
	if (field.buttonGroup || field.itemGroup) {
		out.appendOnly = true;
		out.indexed = true;
	}
	if (field.required || field.configurationMode || field.viewSlot) out.required = true;
	if (field.run || ['segment', 'listContentConfiguration', 'commandAlternate'].includes(field.source?.name) ||
		field.layoutField || field.cellContent || field.mapField || field.menu || field.repair || field.refresh || field.source?.name === 'refreshControl' || field.additional) out.indexed = true;
	out.value = readField(doc, entry, field);
	if (field.type === 'string' && (field.id === 'propertyListString' || (entry.tag === 'label' && field.id === 'text') ||
		(entry.tag === 'button' && ['title', 'subtitle'].includes(field.attr)) || /[\r\n]/.test(out.value ?? ''))) {
		out.multiline = true;
	}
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

function describeConstraint(doc, c, selected) {
	const fields = variationFields(doc, c);
	const installed = fields.find(field => field.id === 'installed');
	return {
		id: c.id, label: constraintLabel(doc, c), relation: c.relation, constant: c.constant, multiplier: c.multiplier,
		priority: c.priority, isActive: c.isActive, firstAttribute: c.firstAttribute, secondAttribute: c.secondAttribute,
		hasSecond: c.second !== undefined, installed: installed?.value, variations: c.variations.map(v => v.key), variationFields: fields,
		fields: selected && selected === c.id ? require('./constraint-fields').constraintFields(doc, c.id) : undefined,
	};
}

// On a leaf, adding a view inserts a sibling in the nearest container. Gestures and accessories belong to the selection.
function libraryFor(doc, entry) {
	const result = [];
	for (let target = entry; target; target = target.parent) {
		const kinds = kindsFor(doc, target.id);
		// Drag points are local to the XML insertion target, which may be an identified content view.
		const container = kinds.some(kind => VIEW_KINDS.includes(kind)) ? containerOf(doc, target.id) : undefined;
		for (const kind of kinds) {
			const view = VIEW_KINDS.includes(kind);
			if (!view && entry !== target) continue;
			const group = view ? 'Views' : GESTURE_KINDS.includes(kind) ? 'Gestures' : 'Items';
			result.push({ kind, label: labelOf(kind), cls: uikitName(kind), group, parent: target.id, container: view ? container?.id : undefined });
		}
		if (container) break;
	}
	return result;
}

function runtimeAttribute({ keyPath, type, value, element }, index) {
	if (type === 'number') value = Number((element && attr(element, 'value')) ?? value);
	else if (type === 'boolean') value = /^(yes|1|true)$/i.test(value);
	else if (type === 'color') value = readColor(element);
	else if (element && Object.hasOwn(RUNTIME_AXES, type)) {
		value = Object.fromEntries(RUNTIME_AXES[type].map(axis => [axis, Number(attr(element, axis))]));
	}
	return { index, type, keyPath, value };
}

function inspect(doc, id, selectedConnection, selectedConstraint, selectedBar) {
	const entry = doc.objects.get(id);
	if (!entry) {
		return undefined;
	}
	const { identity, sections, bar } = fieldsOf(entry.tag, doc, entry, selectedBar);
	const el = entry.el;
	const out = {
		id,
		tag: entry.tag,
		kind: entry.kind,
		name: nameOf(entry),
		cls: uikitName(entry.tag),
		title: labelOf(entry.tag),
		library: libraryFor(doc, entry),
		table: entry.tag === 'tableView' ? tableModes(doc, id) : undefined,
		generic: sections.length === 0,
		identity: identity.map(field => describeField(doc, entry, field)),
		bar,
		sections: sections.map(section => ({ name: section.section, bar: section.bar, fields: section.fields.map(field => describeField(doc, entry, field)) })),
		initial: doc.kind === 'storyboard' && entry.scene?.controller === entry && !doc.duplicates?.includes(id) &&
			(!entry.reference || editableReference(doc, entry)) ? doc.initialViewController === id : undefined,
	};
	if (!entry.reference && (entry.kind === 'view' || entry.kind === 'controller' || entry.kind === 'guide')) {
		const frame = frameOf(el);
		const parent = entry.kind === 'view' && entry.el.parent.name === 'subviews' && entry.parent?.kind === 'view' ? entry.parent : undefined;
		out.size = {
			parent: parent?.id,
			safeArea: parent?.children.some(kid => kid.kind === 'guide' && attr(kid.el, 'key') === 'safeArea'),
			guides: pinGuides(doc, parent),
			frame: frame && { x: frame.x, y: frame.y, width: frame.width, height: frame.height },
			fixedFrame: attr(el, 'fixedFrame') === 'YES',
			autoresizing: autoresizing(entry),
			fields: entry.kind === 'view' ? SIZE_FIELDS.map(field => ({ id: field.id, label: field.label, type: field.type, min: field.min, max: field.max, value: readField(doc, entry, field), def: field.def })) : [],
			constraints: entry.constraints.map(c => describeConstraint(doc, c, selectedConstraint)),
			referencing: referencingConstraints(doc, entry, selectedConstraint),
		};
		for (const field of layoutFields(doc, entry, out.size.referencing)) out.size.fields.push(describeField(doc, entry, field));
	}
	const owner = entry.scene?.controller ?? (doc.kind === 'xib' && doc.topLevel.find(item => attr(item.el, 'placeholderIdentifier') === 'IBFilesOwner'));
	const events = actionEvents(entry);
	const command = entry.tag === 'command' && !systemItem(entry) && !entry.connections.some(c => c.kind === 'action');
	const action = Boolean(events.length || command || GESTURE_KINDS.includes(entry.tag) || entry.tag === 'barButtonItem');
	out.connections = {
		responder: action && !doc.launchScreen ? responderId(doc, entry) : undefined,
		relationships: relationships(doc, entry),
		unwind: unwindContext(doc, entry)?.actions,
		owner: owner?.reference ? undefined : owner?.id, events, action,
		popover: doc.platform !== 'tvos' && Boolean(popoverAnchor(entry)),
		outgoing: entry.connections.map(c => connectionRow(doc, c)),
		incoming: [...doc.connections.values()].filter(c => c.destination === id && c.owner !== entry).map(c => ({ ...connectionRow(doc, c), from: nameOf(c.owner), fromId: c.owner.id })),
	};
	if (selectedConnection && [out.connections.outgoing, out.connections.incoming].some(list => list.some(c => c.id === selectedConnection))) {
		out.connections.selected = selectedConnection;
		out.connections.fields = connectionFields(doc, selectedConnection);
	}
	out.runtime = entry.reference ? [] : userDefinedAttributes(el).map(runtimeAttribute);
	out.variations = variationsOf(el).map(v => v.key);
	out.variationKeys = variationKeys(doc);
	out.variationFields = variationFields(doc, entry);
	out.canHaveRuntime = canHaveRuntime(entry);
	return out;
}

/** Constraints held by other views that mention this one, so that a deleted or edited view shows what depends on it. */
function referencingConstraints(doc, entry, selectedConstraint) {
	const out = [];
	for (const c of doc.constraints.values()) {
		if ((c.first === entry.id || c.second === entry.id) && c.owner !== entry) {
			out.push(describeConstraint(doc, c, selectedConstraint));
		}
	}
	return out;
}

function connectionRow(doc, c) {
	const broken = c.destination !== undefined && !doc.objects.has(c.destination) && !doc.constraints.has(c.destination);
	return { id: c.id, constraint: doc.constraints.has(c.destination), kind: c.kind, label: connectionLabel(doc, c), property: c.property, selector: c.selector, eventType: c.eventType, segueKind: c.segueKind, identifier: c.identifier, relationship: c.relationship, destination: c.destination, collectionClass: c.collectionClass, broken };
}

module.exports = { inspect, describeField };
