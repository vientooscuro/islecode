'use strict';
// What the editor page may ask the extension to do. The page renders untrusted file content, so every message is checked
// and rebuilt from its known fields before anything reads it (test/messages.test.ts). Ids are the document's own, matched
// as one token; a value is a string, a number, a boolean or a flat object of those, and its meaning is checked by the edit.

const ID = /^[A-Za-z0-9-]{1,40}$/;
const FIELD = /^[A-Za-z][A-Za-z0-9]{0,63}$/;
const MAX_TEXT = 100000;

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const isId = value => typeof value === 'string' && ID.test(value);
const isIndex = value => Number.isInteger(value) && value >= 0 && value < 100000;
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

const SHAPES = {
	ready: {},
	openText: {},
	select: { id: optional(isId) },
	reveal: { id: isId },
	setField: { id: isId, field: value => typeof value === 'string' && FIELD.test(value), value: isValue },
	setFrame: { id: isId, x: optional(isNumber), y: optional(isNumber), width: optional(isNumber), height: optional(isNumber) },
	setConstraint: { id: isId, field: value => ['constant', 'multiplier', 'priority', 'relation', 'isActive'].includes(value), value: isValue },
	removeConstraint: { id: isId },
	removeConnection: { id: isId },
	addRuntime: { id: isId, spec: value => isObject(value) },
	setRuntime: { id: isId, index: isIndex, spec: value => isObject(value) },
	removeRuntime: { id: isId, index: isIndex },
	setInitial: { id: isId },
	render: { dark: optional(value => typeof value === 'boolean'), device: optional(value => typeof value === 'string' && /^[a-z0-9_]{1,16}$/.test(value)), landscape: optional(value => typeof value === 'boolean') },
	updateFrames: {},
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
	if (clean.spec !== undefined) {
		clean.spec = runtimeSpec(clean.spec);
		if (!clean.spec) {
			return undefined;
		}
	}
	return clean;
}

module.exports = { validate, isId, ID };
