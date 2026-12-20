'use strict';
// The Core Data model of one `contents` file: the XML tree with its offsets, and the plain description the editor
// shows. Names are the identity of everything (entities of a model, properties of an entity), as in Core Data itself.

const { parse, attrOf } = require('./xml');

const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const MAX_ENTITIES = 20000;

const attrsOf = node => Object.fromEntries(node.attrs.map(attr => [attr.name, attr.value]));
const children = (node, name) => node.children.filter(child => child.name === name);

function open(text) {
	const doc = parse(text);
	const { root } = doc;
	if (root.name !== 'model' || attrOf(root, 'type') !== 'com.apple.IDECoreDataModeler.DataModel') {
		throw new Error('This is not a Core Data model file.');
	}
	if (root.mixed) {
		throw new Error('The model has text where only elements belong.');
	}
	const entities = children(root, 'entity');
	if (entities.length > MAX_ENTITIES) {
		throw new Error('The model has too many entities.');
	}
	const byName = new Map();
	for (const entity of entities) {
		const name = attrOf(entity, 'name');
		if (name === undefined || byName.has(name)) {
			throw new Error(name === undefined ? 'An entity has no name.' : `The entity "${name}" is declared twice.`);
		}
		byName.set(name, entity);
	}
	return { doc, root, entities: byName };
}

const KNOWN_CHILDREN = {
	model: new Set(['entity', 'fetchRequest', 'configuration', 'composite', 'elements']),
	entity: new Set(['attribute', 'relationship', 'fetchedProperty', 'fetchIndex', 'uniquenessConstraints', 'userInfo']),
	attribute: new Set(['userInfo']),
	relationship: new Set(['userInfo']),
	fetchedProperty: new Set(['fetchRequest', 'userInfo']),
};

function userInfoOf(node) {
	const info = children(node, 'userInfo')[0];
	return info ? children(info, 'entry').map(entry => [attrOf(entry, 'key') ?? '', attrOf(entry, 'value') ?? '']) : [];
}

const unknownOf = (node, kind) => node.children.filter(child => !KNOWN_CHILDREN[kind].has(child.name)).map(child => ({ name: child.name, attrs: attrsOf(child) }));

function propertyOf(node) {
	return { name: attrOf(node, 'name') ?? '', attrs: attrsOf(node), userInfo: userInfoOf(node), unknown: unknownOf(node, 'attribute') };
}

function entityOf(node) {
	const fetched = children(node, 'fetchedProperty').map(item => {
		const request = children(item, 'fetchRequest')[0];
		return { name: attrOf(item, 'name') ?? '', attrs: attrsOf(item), request: request ? attrsOf(request) : {}, userInfo: userInfoOf(item) };
	});
	const indexes = children(node, 'fetchIndex').map(item => ({
		name: attrOf(item, 'name') ?? '',
		elements: children(item, 'fetchIndexElement').map(element => ({ property: attrOf(element, 'property') ?? '', type: attrOf(element, 'type') ?? 'Binary', order: attrOf(element, 'order') ?? 'ascending' })),
	}));
	const constraints = children(node, 'uniquenessConstraints').flatMap(group => children(group, 'uniquenessConstraint').map(one => children(one, 'constraint').map(item => attrOf(item, 'value') ?? '')));
	return {
		name: attrOf(node, 'name'),
		attrs: attrsOf(node),
		attributes: children(node, 'attribute').map(propertyOf),
		relationships: children(node, 'relationship').map(propertyOf),
		fetchedProperties: fetched,
		indexes,
		constraints,
		userInfo: userInfoOf(node),
		unknown: unknownOf(node, 'entity'),
	};
}

/** What the editor shows: plain data with no offsets, so it can be sent to the page and compared. */
function plain(parsed) {
	const { root } = parsed;
	const elements = {};
	for (const group of children(root, 'elements')) {
		for (const element of children(group, 'element')) {
			const name = attrOf(element, 'name');
			if (name !== undefined) {
				elements[name] = { x: Number(attrOf(element, 'positionX')), y: Number(attrOf(element, 'positionY')), width: Number(attrOf(element, 'width')), height: Number(attrOf(element, 'height')) };
			}
		}
	}
	return {
		attrs: attrsOf(root),
		entities: [...parsed.entities.values()].map(entityOf),
		fetchRequests: children(root, 'fetchRequest').map(node => ({ name: attrOf(node, 'name') ?? '', attrs: attrsOf(node) })),
		configurations: children(root, 'configuration').map(node => ({ name: attrOf(node, 'name') ?? '', members: children(node, 'memberEntity').map(member => attrOf(member, 'name') ?? '') })),
		composites: children(root, 'composite').map(node => ({ name: attrOf(node, 'name') ?? '', attributes: children(node, 'attribute').map(propertyOf) })),
		elements,
		unknown: unknownOf(root, 'model'),
	};
}

const isName = value => typeof value === 'string' && NAME.test(value) && value.length <= 128;

/** The node a reference names: `{ entity }`, `{ entity, property }`, `{ composite, property }`, or `{ entity, fetchedProperty }`. */
function ownerNode(parsed, ref) {
	if (ref.composite !== undefined) {
		return children(parsed.root, 'composite').find(node => attrOf(node, 'name') === ref.composite);
	}
	return parsed.entities.get(ref.entity);
}

function propertyNode(parsed, ref, element) {
	const owner = ownerNode(parsed, ref);
	return owner && children(owner, element).find(node => attrOf(node, 'name') === ref.name);
}

/** Every property name of an entity: attributes, relationships and fetched properties share one namespace. */
function propertyNames(entityNode) {
	return new Set(entityNode.children.filter(node => ['attribute', 'relationship', 'fetchedProperty'].includes(node.name)).map(node => attrOf(node, 'name')));
}

function descendants(parsed, name) {
	const out = [];
	const walk = parent => {
		for (const [childName, node] of parsed.entities) {
			if (attrOf(node, 'parentEntity') === parent && !out.includes(childName)) {
				out.push(childName);
				walk(childName);
			}
		}
	};
	walk(name);
	return out;
}

module.exports = { open, plain, children, attrsOf, ownerNode, propertyNode, propertyNames, descendants, isName, NAME };
