'use strict';
// What the page may ask the extension to do. The page shows untrusted file content, so every message is checked and
// rebuilt from its known fields before anything reads it (test/messages.test.ts).

const schema = require('./schema');
const { moduleOf } = require('./codegen-names');

const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const MAX_TEXT = 4096;
const MAX_ITEMS = 5000;

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = (value, max = MAX_TEXT) => typeof value === 'string' && value.length <= max && !value.includes('\0');
const name = value => typeof value === 'string' && value.length <= 128 && NAME.test(value);
const optional = check => value => value === undefined || check(value);
const oneOf = (...values) => value => values.includes(value);
const number = value => typeof value === 'number' && Number.isFinite(value) && Math.abs(value) < 1e7;
const list = (check, max = MAX_ITEMS) => value => Array.isArray(value) && value.length <= max && value.every(check);

const PROPERTY_KINDS = oneOf('attribute', 'relationship', 'fetchedProperty');
const ALL_KINDS = oneOf('model', 'entity', 'attribute', 'relationship', 'fetchedProperty', 'fetchRequest');
const KEYS = new Set(Object.values(schema.KINDS).flatMap(({ fields }) => fields.map(field => field.key)));

const target = value => isObject(value) && ['entity', 'attribute', 'relationship', 'fetchedProperty'].includes(value.kind) && optional(name)(value.entity) && optional(name)(value.name) && optional(name)(value.composite)
	&& (value.kind === 'entity' ? name(value.entity ?? value.name) : name(value.name) && (value.composite !== undefined || name(value.entity)));

const entry = value => Array.isArray(value) && value.length === 2 && text(value[0], 512) && text(value[1], MAX_TEXT);
const indexElement = value => isObject(value) && name(value.property === 'self' ? 'self' : value.property) && oneOf('Binary', 'RTree')(value.type) && oneOf('ascending', 'descending')(value.order);
const index = value => isObject(value) && name(value.name) && list(indexElement, 200)(value.elements);
const configuration = value => isObject(value) && name(value.name) && list(name)(value.members);

const SHAPES = {
	ready: {},
	openText: {},
	set: { kind: ALL_KINDS, entity: optional(name), composite: optional(name), name: optional(name), key: value => typeof value === 'string' && (KEYS.has(value) || value === 'inverse' || value === 'module'), value: value => typeof value === 'boolean' || text(value) },
	rename: { kind: oneOf('entity', 'attribute', 'relationship', 'fetchedProperty'), entity: optional(name), name, to: value => text(value) },
	add: { kind: oneOf('entity', 'attribute', 'relationship', 'fetchedProperty'), entity: optional(name), composite: optional(name), name, attrType: optional(value => schema.ATTRIBUTE_TYPES.includes(value)), destination: optional(name), inverse: optional(value => value === '' || name(value)), x: optional(number), y: optional(number) },
	remove: { kind: oneOf('entity', 'attribute', 'relationship', 'fetchedProperty'), entity: optional(name), composite: optional(name), name },
	setUserInfo: { target, entries: list(entry, 500) },
	setConstraints: { entity: name, groups: list(list(name, 100), 200) },
	setIndexes: { entity: name, indexes: list(index, 200) },
	addFetchRequest: { name, entity: name },
	removeFetchRequest: { name },
	setConfigurations: { configurations: list(configuration, 200) },
	addComposite: { name },
	removeComposite: { name },
	move: { items: list(item => isObject(item) && name(item.name) && number(item.x) && number(item.y) && optional(number)(item.width) && optional(number)(item.height), 20000) },
	command: { command: oneOf('validate', 'addVersion', 'setCurrentVersion', 'compareVersions', 'generateSubclasses', 'switchVersion'), version: optional(text) },
	reveal: { entity: name, property: optional(name) },
};

function validate(message) {
	if (!isObject(message) || typeof message.type !== 'string' || !Object.hasOwn(SHAPES, message.type)) {
		return undefined;
	}
	const clean = { type: message.type };
	for (const [field, check] of Object.entries(SHAPES[message.type])) {
		const value = message[field];
		if (!check(value, message)) {
			return undefined;
		}
		if (value !== undefined) {
			clean[field] = value;
		}
	}
	if (message.type === 'set' && clean.kind !== 'model' && clean.kind !== 'fetchRequest' && clean.name === undefined && clean.kind !== 'entity') {
		return undefined;
	}
	return clean;
}

void moduleOf;
module.exports = { validate, PROPERTY_KINDS };
