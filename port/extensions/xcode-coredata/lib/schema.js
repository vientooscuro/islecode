'use strict';
// What each element of a Core Data model file may carry: the fields the editor shows, how a field is stored, when it
// applies, and the order the writer puts attributes and child elements in. The webview gets a copy of the field lists
// (`publicSchema`), so a column exists in one place.

const ATTRIBUTE_TYPES = ['Undefined', 'Integer 16', 'Integer 32', 'Integer 64', 'Decimal', 'Double', 'Float', 'String', 'Boolean', 'Date', 'Binary', 'UUID', 'URI', 'Transformable', 'Object ID', 'Composite'];
const INTEGER = new Set(['Integer 16', 'Integer 32', 'Integer 64']);
const NUMERIC = new Set([...INTEGER, 'Decimal', 'Double', 'Float']);
const SCALAR = new Set([...INTEGER, 'Double', 'Float', 'Boolean']);
const DELETE_RULES = ['Nullify', 'Cascade', 'Deny', 'No Action'];
const CODEGEN = [['class', 'Class Definition'], ['category', 'Category/Extension'], ['none', 'Manual/None']];
const LANGUAGES = ['Swift', 'Objective-C'];

const yes = value => value === 'YES';
const NUMERIC_TYPES = ['Integer 16', 'Integer 32', 'Integer 64', 'Decimal', 'Double', 'Float'];

// Field kinds: text, bool (YES/NO, `explicit` writes NO too), enum, int, tri (default, YES, NO).
const ATTRIBUTE_FIELDS = [
	{ key: 'name', label: 'Name', type: 'name' },
	{ key: 'attributeType', label: 'Type', type: 'enum', values: ATTRIBUTE_TYPES, def: 'Undefined' },
	{ key: 'optional', label: 'Optional', type: 'bool' },
	{ key: 'transient', label: 'Transient', type: 'bool' },
	{ key: 'defaultValueString', label: 'Default', type: 'text', onTypes: ['Undefined', ...NUMERIC_TYPES, 'String', 'Boolean', 'Date'] },
	{ key: 'minValueString', label: 'Min', type: 'text', onTypes: [...NUMERIC_TYPES, 'String', 'Date'] },
	{ key: 'maxValueString', label: 'Max', type: 'text', onTypes: [...NUMERIC_TYPES, 'String', 'Date'] },
	{ key: 'regularExpressionString', label: 'Regular Expression', type: 'text', onTypes: ['String'] },
	{ key: 'usesScalarValueType', label: 'Use Scalar Type', type: 'bool', def: 'YES', explicit: true, onTypes: [...SCALAR, 'Date', 'UUID'] },
	{ key: 'allowsExternalBinaryDataStorage', label: 'External Storage', type: 'bool', onTypes: ['Binary'] },
	{ key: 'spotlightIndexingEnabled', label: 'Spotlight', type: 'bool' },
	{ key: 'preserveAfterDeletion', label: 'Store in History', type: 'bool' },
	{ key: 'derived', label: 'Derived', type: 'bool' },
	{ key: 'derivationExpression', label: 'Derivation', type: 'text', when: ['derived', 'YES'] },
	{ key: 'valueTransformerName', label: 'Transformer', type: 'text', onTypes: ['Transformable'] },
	{ key: 'customClassName', label: 'Custom Class', type: 'text', onTypes: ['Transformable', 'Composite'] },
	{ key: 'composite', label: 'Composite', type: 'text', onTypes: ['Composite'] },
	{ key: 'allowsCloudEncryption', label: 'Allows Encryption', type: 'bool' },
	{ key: 'elementID', label: 'Renaming ID', type: 'text' },
	{ key: 'versionHashModifier', label: 'Hash Modifier', type: 'text' },
];

const ATTRIBUTE_ORDER = ['name', 'optional', 'transient', 'derived', 'derivationExpression', 'attributeType', 'valueTransformerName', 'customClassName', 'composite', 'minValueString', 'maxValueString', 'minDateTimeInterval', 'maxDateTimeInterval', 'regularExpressionString', 'defaultValueString', 'defaultDateTimeInterval', 'usesScalarValueType', 'allowsExternalBinaryDataStorage', 'allowsCloudEncryption', 'preserveAfterDeletion', 'indexed', 'spotlightIndexingEnabled', 'storedInTruthFile', 'syncable', 'elementID', 'versionHashModifier'];

// A date's range and default live under other keys.
const DATE_KEYS = { defaultValueString: 'defaultDateTimeInterval', minValueString: 'minDateTimeInterval', maxValueString: 'maxDateTimeInterval' };

const RELATIONSHIP_FIELDS = [
	{ key: 'name', label: 'Name', type: 'name' },
	{ key: 'destinationEntity', label: 'Destination', type: 'entity' },
	{ key: 'inverse', label: 'Inverse', type: 'inverse' },
	{ key: 'toMany', label: 'Type', type: 'cardinality' },
	{ key: 'minCount', label: 'Min', type: 'int', when: ['toMany', 'YES'] },
	{ key: 'maxCount', label: 'Max', type: 'int', when: ['toMany', 'YES'] },
	{ key: 'optional', label: 'Optional', type: 'bool' },
	{ key: 'ordered', label: 'Ordered', type: 'bool', when: ['toMany', 'YES'] },
	{ key: 'deletionRule', label: 'Delete Rule', type: 'enum', values: DELETE_RULES, def: 'Nullify', explicit: true },
	{ key: 'transient', label: 'Transient', type: 'bool' },
	{ key: 'elementID', label: 'Renaming ID', type: 'text' },
	{ key: 'versionHashModifier', label: 'Hash Modifier', type: 'text' },
];

const RELATIONSHIP_ORDER = ['name', 'optional', 'transient', 'toMany', 'minCount', 'maxCount', 'deletionRule', 'destinationEntity', 'inverseName', 'inverseEntity', 'ordered', 'spotlightIndexingEnabled', 'syncable', 'elementID', 'versionHashModifier'];

const ENTITY_FIELDS = [
	{ key: 'name', label: 'Name', type: 'name' },
	{ key: 'representedClassName', label: 'Class', type: 'class' },
	{ key: 'module', label: 'Module', type: 'module' },
	{ key: 'codeGenerationType', label: 'Codegen', type: 'enum', values: CODEGEN.map(([value]) => value), labels: Object.fromEntries(CODEGEN), def: 'none' },
	{ key: 'isAbstract', label: 'Abstract', type: 'bool' },
	{ key: 'parentEntity', label: 'Parent Entity', type: 'entity' },
	{ key: 'elementID', label: 'Renaming ID', type: 'text' },
	{ key: 'versionHashModifier', label: 'Hash Modifier', type: 'text' },
	{ key: 'coreSpotlightDisplayNameExpression', label: 'Spotlight Display Name', type: 'text' },
];

const ENTITY_ORDER = ['name', 'representedClassName', 'parentEntity', 'syncable', 'codeGenerationType', 'isAbstract', 'coreSpotlightDisplayNameExpression', 'elementID', 'versionHashModifier'];

const FETCHED_FIELDS = [
	{ key: 'name', label: 'Name', type: 'name' },
	{ key: 'entity', label: 'Destination', type: 'entity' },
	{ key: 'predicateString', label: 'Predicate', type: 'text' },
	{ key: 'optional', label: 'Optional', type: 'bool' },
];
const FETCHED_ORDER = ['name', 'optional', 'syncable', 'elementID', 'versionHashModifier'];

const REQUEST_FIELDS = [
	{ key: 'name', label: 'Name', type: 'name' },
	{ key: 'entity', label: 'Entity', type: 'entity' },
	{ key: 'predicateString', label: 'Predicate', type: 'text' },
	{ key: 'fetchLimit', label: 'Limit', type: 'int' },
	{ key: 'fetchOffset', label: 'Offset', type: 'int' },
	{ key: 'fetchBatchSize', label: 'Batch Size', type: 'int' },
	{ key: 'resultType', label: 'Result Type', type: 'text' },
	{ key: 'includeSubentities', label: 'Subentities', type: 'tri' },
	{ key: 'includePropertyValues', label: 'Property Values', type: 'tri' },
	{ key: 'includesPendingChanges', label: 'Pending Changes', type: 'tri' },
	{ key: 'returnObjectsAsFaults', label: 'Faults', type: 'tri' },
	{ key: 'returnDistinctResults', label: 'Distinct', type: 'tri' },
];
const REQUEST_ORDER = ['name', 'entity', 'predicateString', 'fetchLimit', 'fetchOffset', 'fetchBatchSize', 'includeSubentities', 'includePropertyValues', 'includesPendingChanges', 'returnObjectsAsFaults', 'returnDistinctResults', 'resultType'];

const MODEL_FIELDS = [
	{ key: 'sourceLanguage', label: 'Language', type: 'enum', values: LANGUAGES, def: 'Swift' },
	{ key: 'userDefinedModelVersionIdentifier', label: 'Version Identifier', type: 'text' },
	{ key: 'usedWithCloudKit', label: 'Used with CloudKit', type: 'bool' },
	{ key: 'usedWithSwiftData', label: 'Used with SwiftData', type: 'bool' },
	{ key: 'minimumToolsVersion', label: 'Minimum Tools Version', type: 'text' },
	{ key: 'lastSavedToolsVersion', label: 'Last Saved Tools Version', type: 'text', readOnly: true },
	{ key: 'systemVersion', label: 'System Version', type: 'text', readOnly: true },
];
const MODEL_ORDER = ['type', 'documentVersion', 'lastSavedToolsVersion', 'systemVersion', 'minimumToolsVersion', 'sourceLanguage', 'usedWithCloudKit', 'usedWithSwiftData', 'userDefinedModelVersionIdentifier'];

// A field applies by the attribute's type (`onTypes`) or by another field's value (`when`); the page repeats the rule from the data.
for (const list of [ATTRIBUTE_FIELDS, RELATIONSHIP_FIELDS]) {
	for (const entry of list) {
		if (entry.onTypes) {
			const types = new Set(entry.onTypes);
			entry.applies = attrs => types.has(attrs.attributeType);
		} else if (entry.when) {
			entry.applies = attrs => attrs[entry.when[0]] === entry.when[1];
		}
	}
}

const KINDS = {
	model: { element: 'model', fields: MODEL_FIELDS, order: MODEL_ORDER },
	entity: { element: 'entity', fields: ENTITY_FIELDS, order: ENTITY_ORDER },
	attribute: { element: 'attribute', fields: ATTRIBUTE_FIELDS, order: ATTRIBUTE_ORDER },
	relationship: { element: 'relationship', fields: RELATIONSHIP_FIELDS, order: RELATIONSHIP_ORDER },
	fetchedProperty: { element: 'fetchedProperty', fields: FETCHED_FIELDS, order: FETCHED_ORDER },
	fetchRequest: { element: 'fetchRequest', fields: REQUEST_FIELDS, order: REQUEST_ORDER },
};

const ELEMENT_ORDERS = {
	model: MODEL_ORDER,
	entity: ENTITY_ORDER,
	attribute: ATTRIBUTE_ORDER,
	relationship: RELATIONSHIP_ORDER,
	fetchedProperty: FETCHED_ORDER,
	fetchRequest: REQUEST_ORDER,
	configuration: ['name'],
	element: ['name', 'positionX', 'positionY', 'width', 'height'],
	fetchIndex: ['name'],
	fetchIndexElement: ['property', 'type', 'order'],
	composite: ['name'],
};

const CHILD_RANKS = {
	model: { entity: 0, fetchRequest: 1, configuration: 2, composite: 3, elements: 9 },
	entity: { attribute: 0, relationship: 1, fetchedProperty: 2, fetchIndex: 3, compoundIndexes: 4, uniquenessConstraints: 5, userInfo: 6 },
	attribute: { userInfo: 0 },
	relationship: { userInfo: 0 },
};
const childRank = (parent, child) => CHILD_RANKS[parent]?.[child] ?? 7;
const attributeOrder = element => ELEMENT_ORDERS[element] ?? [];

/** Property attributes (the XML attribute map of an element as plain strings) of the model the field keys name. */
const field = (kind, key) => KINDS[kind].fields.find(entry => entry.key === key);

function appliesTo(kind, entry, attrs) {
	return entry.applies ? entry.applies(attrs) : true;
}

/** The XML attribute that stores `key` of an attribute of this type. */
const storageKey = (kind, key, attrs) => (kind === 'attribute' && attrs.attributeType === 'Date' && DATE_KEYS[key]) || key;

/** The value of a field as the editor shows it: booleans as true or false, the rest as text. */
function readField(kind, key, attrs) {
	const entry = field(kind, key);
	const raw = attrs[storageKey(kind, key, attrs)];
	switch (entry?.type) {
		case 'bool':
			return raw === undefined ? entry.def === 'YES' : raw === 'YES';
		case 'tri':
			return raw ?? '';
		case 'cardinality':
			return yes(attrs.toMany) ? 'toMany' : 'toOne';
		case 'enum':
			return raw ?? entry.def;
		default:
			return raw ?? '';
	}
}

const NUMBER = /^-?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?$/;
const WHOLE = /^-?\d+$/;

/** Is `value` a legal default, minimum or maximum for this attribute type? An empty value clears the field. */
function validValue(attrs, key, value) {
	if (value === '') {
		return true;
	}
	const type = attrs.attributeType;
	if (INTEGER.has(type)) {
		return WHOLE.test(value);
	}
	if (type === 'String' && key !== 'defaultValueString') {
		return WHOLE.test(value) && Number(value) >= 0;
	}
	if (NUMERIC.has(type) || type === 'Date') {
		return NUMBER.test(value);
	}
	if (type === 'Boolean') {
		return value === 'YES' || value === 'NO';
	}
	return true;
}

function checkField(kind, key, value, attrs) {
	const entry = field(kind, key);
	if (!entry || entry.readOnly) {
		return `"${key}" is not an editable field of ${kind}.`;
	}
	if (typeof value !== 'string' && typeof value !== 'boolean') {
		return 'The value must be text or a switch.';
	}
	if (typeof value === 'string' && (value.length > 4096 || value.includes('\0'))) {
		return 'The value is too long.';
	}
	switch (entry.type) {
		case 'bool':
			return typeof value === 'boolean' ? undefined : `"${entry.label}" is a switch.`;
		case 'tri':
			return value === '' || value === 'YES' || value === 'NO' ? undefined : `"${entry.label}" is Default, YES or NO.`;
		case 'enum':
			return entry.values.includes(value) ? undefined : `"${value}" is not a ${entry.label.toLowerCase()}.`;
		case 'cardinality':
			return value === 'toOne' || value === 'toMany' ? undefined : 'A relationship is to one or to many.';
		case 'int':
			return value === '' || (typeof value === 'string' && /^\d{1,9}$/.test(value)) ? undefined : `"${entry.label}" is a whole number.`;
		case 'text':
			if (typeof value !== 'string') {
				return `"${entry.label}" is text.`;
			}
			if (kind === 'attribute' && ['defaultValueString', 'minValueString', 'maxValueString'].includes(key) && !validValue(attrs, key, value)) {
				return `"${value}" is not a valid ${entry.label.toLowerCase()} value for ${attrs.attributeType}.`;
			}
			return undefined;
		default:
			return typeof value === 'string' ? undefined : 'The value must be text.';
	}
}

/** The attribute changes a field edit makes: a list of [XML attribute, value or undefined]. */
function encodeField(kind, key, value, attrs) {
	const entry = field(kind, key);
	const stored = storageKey(kind, key, attrs);
	const out = [];
	if (entry.type !== 'text' && entry.type !== 'name' && readField(kind, key, attrs) === value && attrs[stored] !== undefined) {
		return out;
	}
	switch (entry.type) {
		case 'bool': {
			const text = value ? 'YES' : 'NO';
			out.push([stored, entry.explicit || text !== (entry.def ?? 'NO') ? text : undefined]);
			break;
		}
		case 'enum':
			out.push([stored, value === entry.def && !entry.explicit ? undefined : value]);
			break;
		case 'cardinality':
			if (value === 'toMany') {
				out.push(['toMany', 'YES'], ['maxCount', attrs.maxCount === '1' ? undefined : attrs.maxCount]);
			} else {
				out.push(['toMany', undefined], ['minCount', undefined], ['maxCount', '1'], ['ordered', undefined]);
			}
			break;
		default:
			out.push([stored, value === '' ? undefined : value]);
	}
	if (kind === 'attribute' && key === 'attributeType') {
		const next = { ...attrs, attributeType: value };
		for (const other of ATTRIBUTE_FIELDS) {
			if (other.applies && !other.applies(next) && attrs[other.key] !== undefined) {
				out.push([other.key, undefined]);
			}
		}
		for (const [plain, date] of Object.entries(DATE_KEYS)) {
			// the range and default of a date are another key than a number's
			const from = attrs.attributeType === 'Date' ? date : plain;
			const to = value === 'Date' ? date : plain;
			if (from !== to && attrs[from] !== undefined) {
				out.push([from, undefined]);
			}
		}
		if (value === 'Date' || SCALAR.has(value)) {
			if (attrs.usesScalarValueType === undefined && SCALAR.has(value)) {
				out.push(['usesScalarValueType', 'YES']);
			}
		}
	}
	return out;
}

const publicSchema = () => ({
	attributeTypes: ATTRIBUTE_TYPES,
	dateKeys: DATE_KEYS,
	deleteRules: DELETE_RULES,
	codegen: CODEGEN,
	kinds: Object.fromEntries(Object.entries(KINDS).map(([kind, { fields }]) => [kind, fields.map(({ applies, ...rest }) => rest)])),
});

module.exports = { ATTRIBUTE_TYPES, DELETE_RULES, CODEGEN, LANGUAGES, KINDS, SCALAR, NUMERIC, INTEGER, field, appliesTo, storageKey, readField, checkField, encodeField, validValue, childRank, attributeOrder, publicSchema };
