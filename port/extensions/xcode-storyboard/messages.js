'use strict';
// What the editor page may ask the extension to do. The page renders untrusted file content, so every message is checked
// and rebuilt from its known fields before anything reads it (test/messages.test.ts). Ids are the document's own, matched
// as one token; a value is a string, a number, a boolean or a flat object of those, and its meaning is checked by the edit.

const ID = /^[A-Za-z0-9-]{1,40}$/;
const FIELD = /^[A-Za-z][A-Za-z0-9]{0,63}$/;
const MAX_TEXT = 100000;

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const isLibraryKind = value => typeof value === 'string' && /^[A-Za-z]{1,40}$/.test(value);
const isId = value => typeof value === 'string' && ID.test(value);
const isIndex = value => Number.isInteger(value) && value >= 0 && value < 100000;
function isBarSelection(value, clean) {
	if (!isObject(value) || !['mode', 'part', 'state'].every(k => typeof value[k] === 'string' && /^[A-Z][A-Za-z ]{0,30}$/.test(value[k]))) return false;
	clean.bar = { mode: value.mode, part: value.part, state: value.state };
	return true;
}
const isRevision = value => Number.isSafeInteger(value) && value >= 0;
const isNumber = value => typeof value === 'number' && Number.isFinite(value);
const optional = check => value => value === undefined || check(value);

/** A scalar or a flat object of scalars: what a field value can be. Rebuilt, so no prototype or extra depth gets through. */
function plainValue(value) {
	if (typeof value === 'string') {
		return value.length <= MAX_TEXT ? { ok: true, value } : { ok: false };
	}
	if (typeof value === 'boolean' || isNumber(value)) {
		return { ok: true, value };
	}
	if (isObject(value)) {
		const keys = Object.keys(value);
		if (keys.length > 8) {
			return { ok: false };
		}
		const out = {};
		for (const key of keys) {
			const inner = value[key];
			if (!FIELD.test(key) || !(typeof inner === 'boolean' || isNumber(inner) || (typeof inner === 'string' && inner.length <= 200))) {
				return { ok: false };
			}
			out[key] = inner;
		}
		return { ok: true, value: out };
	}
	return { ok: false };
}

const isValue = (value, message) => {
	const checked = plainValue(value);
	if (checked.ok) {
		message.value = checked.value;
	}
	return checked.ok;
};

const { isVariationKey } = require('./lib/variations');
const { SCENE_KINDS } = require('./lib/scenes');
const isField = value => typeof value === 'string' && FIELD.test(value);
const isSize = value => value === 'any' || value === 'compact' || value === 'regular';
const rendering = { dark: optional(value => typeof value === 'boolean'), device: optional(value => typeof value === 'string' && Object.hasOwn(require('./lib/devices').DEVICES, value)), landscape: optional(value => typeof value === 'boolean') };
const SHAPES = {
	ready: {},
	openText: {},
	select: { id: optional(isId), bar: (value, clean) => value === undefined || isBarSelection(value, clean), connection: optional(isId), constraint: optional(isId) },
	reveal: { id: isId },
	setField: { id: isId, revision: optional(isRevision), field: isField, value: isValue },
	traits: { widthClass: isSize, heightClass: isSize },
	setVariation: { id: isId, revision: optional(isRevision), key: isVariationKey, field: isField, value: isValue },
	removeVariation: { id: isId, revision: optional(isRevision), key: isVariationKey, field: isField },
	setFrame: { id: isId, revision: optional(isRevision), x: optional(isNumber), y: optional(isNumber), width: optional(isNumber), height: optional(isNumber) },
	setConstraint: {
		id: isId, revision: optional(isRevision), value: isValue,
		field: value => ['constant', 'multiplier', 'priority', 'relation', 'isActive', 'identifier', 'firstItem', 'firstAttribute', 'secondItem', 'secondAttribute', 'placeholder', 'swapItems'].includes(value),
	},
	removeConstraint: { id: isId, revision: optional(isRevision) },
	removeConnection: { id: isId, revision: optional(isRevision) },
	setConnection: { id: isId, revision: optional(isRevision), field: isField, value: isValue },
	addRuntime: { id: isId, revision: optional(isRevision), spec: value => isObject(value) },
	setRuntime: { id: isId, revision: optional(isRevision), index: isIndex, spec: value => isObject(value) },
	removeRuntime: { id: isId, revision: optional(isRevision), index: isIndex },
	setInitial: { id: isId, initial: optional(value => typeof value === 'boolean') },
	changeTableMode: { id: isId, mode: value => value === 'static' || value === 'prototypes' },
	addScene: { kind: value => SCENE_KINDS.includes(value) },
	addTopLevel: { kind: isLibraryKind },
	addMenuCommand: { id: isId, field: isField, revision: isRevision },
	addObject: { parent: isId, kind: isLibraryKind, x: optional(isNumber), y: optional(isNumber) },
	deleteObject: { id: isId },
	duplicate: { id: isId },
	reorder: { id: isId, direction: value => ['forward', 'backward', 'front', 'back'].includes(value) },
	embed: { ids: value => Array.isArray(value) && value.length >= 1 && value.length <= 200 && value.every(isId), kind: value => value === 'stackView' || value === 'view' },
	embedInNavigation: { id: isId },
	moveTo: { id: isId, parent: isId, index: optional(isIndex) },
	addConstraint: { revision: optional(isRevision), spec: value => isObject(value) },
	connect: { kind: value => value === 'outlet' || value === 'action', source: isId, controller: isId, name: value => typeof value === 'string' && value.length <= 700, existing: optional(value => typeof value === 'boolean'), event: optional(value => typeof value === 'string' && /^[A-Za-z]{1,32}$/.test(value)), collection: optional(value => typeof value === 'boolean') },
	addSegue: { revision: optional(isRevision), from: isId, to: optional(isId), kind: isLibraryKind,
		unwindAction: optional(value => typeof value === 'string'), customClass: optional(value => typeof value === 'string'),
		customModule: optional(value => typeof value === 'string'), relationship: optional(value => require('./lib/connection-fields').isRelationship(value)), identifier: optional(value => typeof value === 'string' && /^[\w .-]{1,80}$/.test(value)) },
	gotoCode: { id: isId, member: optional(value => typeof value === 'string' && /^[A-Za-z_][A-Za-z0-9_:]{0,80}$/.test(value)) },
	validate: {},
	render: rendering,
	updateFrames: rendering,
	cancelRender: {},
};

/** Fields of a runtime attribute spec, rebuilt. */
function runtimeSpec(spec) {
	const value = spec.value;
	const checked = value === undefined ? { ok: true, value: undefined } : plainValue(value);
	if (!checked.ok || typeof spec.type !== 'string' || typeof spec.keyPath !== 'string' || spec.keyPath.length > 200 || spec.type.length > 16) {
		return undefined;
	}
	return { type: spec.type, keyPath: spec.keyPath, value: checked.value };
}

/** A constraint request rebuilt from its known fields: ids, names and numbers only. */
function constraintSpec(spec) {
	const word = value => value === undefined || (typeof value === 'string' && /^[A-Za-z]{1,24}$/.test(value));
	const ok = word(spec.kind) && spec.kind !== undefined && word(spec.edge) && word(spec.attribute) && word(spec.axis) && (spec.to === undefined || spec.to === 'superview' || spec.to === 'safeArea' || isId(spec.to)) && (spec.view === undefined || isId(spec.view)) && (spec.views === undefined || (Array.isArray(spec.views) && spec.views.length === 2 && spec.views.every(isId))) && (spec.constant === undefined || isNumber(spec.constant)) && (spec.margin === undefined || typeof spec.margin === 'boolean') && (spec.ratio === undefined || (typeof spec.ratio === 'string' && spec.ratio.length <= 24));
	if (!ok) {
		return undefined;
	}
	const out = {};
	for (const key of ['kind', 'edge', 'attribute', 'axis', 'to', 'view', 'views', 'constant', 'margin', 'ratio']) {
		if (spec[key] !== undefined) {
			out[key] = spec[key];
		}
	}
	return out;
}

function validate(message) {
	if (!isObject(message) || typeof message.type !== 'string' || !Object.hasOwn(SHAPES, message.type)) {
		return undefined;
	}
	const clean = { type: message.type };
	for (const [field, check] of Object.entries(SHAPES[message.type])) {
		const value = message[field];
		if (!check(value, clean)) {
			return undefined;
		}
		if (value !== undefined && !Object.hasOwn(clean, field)) {
			clean[field] = value;
		}
	}
	if (clean.type === 'addSegue' && !require('./lib/codeconn').validSegueOptions(clean)) return;
	if (clean.type === 'connect') {
		const { validIdent, validSelector } = require('./lib/codeconn');
		if (!(clean.existing && clean.kind === 'action' ? validSelector : validIdent)(clean.name)) return;
	}
	if (clean.type === 'addConstraint') {
		clean.spec = constraintSpec(clean.spec);
		return clean.spec ? clean : undefined;
	}
	if (clean.spec !== undefined) {
		clean.spec = runtimeSpec(clean.spec);
		if (!clean.spec) {
			return undefined;
		}
	}
	return clean;
}

module.exports = { validate, isId, ID };
