'use strict';
// Every change the editor makes to a model, as text edits against the text it was read from. An operation reads the
// parsed model, checks its arguments against the model (names exist, are free, are legal) and returns the edits of one
// undo step, or throws an Error whose message is shown to the person.

const { Changes, render, attrOf } = require('./xml');
const { children, ownerNode, propertyNode, propertyNames, descendants, isName } = require('./model');
const schema = require('./schema');

const changes = parsed => new Changes(parsed.doc, { rank: schema.childRank, order: schema.attributeOrder });
const attrMap = node => Object.fromEntries(node.attrs.map(attr => [attr.name, attr.value]));

function need(value, message) {
	if (!value) {
		throw new Error(message);
	}
	return value;
}

const entityNode = (parsed, name) => need(parsed.entities.get(name), `There is no entity "${name}".`);
const nameFree = (parsed, entity, name) => {
	if (!isName(name)) {
		throw new Error(`"${name}" is not a valid name: use letters, digits and underscores, not starting with a digit.`);
	}
	if (propertyNames(entity).has(name)) {
		throw new Error(`"${attrOf(entity, 'name')}" already has a property called "${name}".`);
	}
};

function applyPairs(edit, node, pairs) {
	for (const [name, value] of pairs) {
		edit.setAttr(node, name, value);
	}
}

/** Edit the `<element>` of an entity in the graph's section, adding the element when the file has none. */
function placeElement(edit, parsed, name, values) {
	const group = children(parsed.root, 'elements')[0];
	const existing = group && children(group, 'element').find(node => attrOf(node, 'name') === name);
	if (existing) {
		for (const [key, value] of Object.entries(values)) {
			edit.setAttr(existing, key, value === undefined ? undefined : String(Math.round(value)));
		}
		return;
	}
	const spec = { name: 'element', attrs: [['name', name], ['positionX', String(Math.round(values.positionX ?? 0))], ['positionY', String(Math.round(values.positionY ?? 0))], ['width', String(values.width ?? 128)], ['height', String(values.height ?? 44)]] };
	if (group) {
		edit.insert(group, 'element', render(spec));
	} else {
		pendingGroup(edit, parsed, spec);
	}
}

function pendingGroup(edit, parsed, spec) {
	// One `<elements>` holds every new element of this change.
	if (!edit.newGroup) {
		edit.newGroup = { name: 'elements', attrs: [], children: [] };
		edit.insert(parsed.root, 'elements', null);
	}
	edit.newGroup.children.push(spec);
}

function finish(edit) {
	if (edit.newGroup) {
		for (const list of edit.inserts.values()) {
			for (const item of list) {
				if (item.xml === null) {
					item.xml = render(edit.newGroup);
				}
			}
		}
	}
	return edit.toEdits();
}

function setField(parsed, { kind, entity, composite, name, key, value }) {
	if (key === 'name') {
		throw new Error('Renaming goes through the rename command, which keeps the references.');
	}
	const edit = changes(parsed);
	if (kind === 'model') {
		const problem = schema.checkField('model', key, value, {});
		if (problem) {
			throw new Error(problem);
		}
		applyPairs(edit, parsed.root, schema.encodeField('model', key, value, attrMap(parsed.root)));
		return finish(edit);
	}
	if (kind === 'entity') {
		return setEntityField(parsed, edit, entityNode(parsed, entity ?? name), key, value);
	}
	if (kind === 'fetchRequest') {
		const node = need(children(parsed.root, 'fetchRequest').find(item => attrOf(item, 'name') === name), `There is no fetch request "${name}".`);
		return setSimple(edit, kind, node, key, value, parsed);
	}
	const element = kind === 'fetchedProperty' ? 'fetchedProperty' : kind;
	const node = need(propertyNode(parsed, { entity, composite, name }, element), `There is no ${kind} "${name}".`);
	if (kind === 'fetchedProperty' && ['entity', 'predicateString'].includes(key)) {
		const request = need(children(node, 'fetchRequest')[0], `"${name}" has no fetch request.`);
		const problem = schema.checkField('fetchedProperty', key, value, {});
		if (problem) {
			throw new Error(problem);
		}
		if (key === 'entity') {
			entityNode(parsed, value);
		}
		edit.setAttr(request, key, value === '' ? undefined : value);
		return finish(edit);
	}
	return setSimple(edit, kind, node, key, value, parsed);
}

function setSimple(edit, kind, node, key, value, parsed) {
	const attrs = attrMap(node);
	const problem = schema.checkField(kind, key, value, attrs);
	if (problem) {
		throw new Error(problem);
	}
	if (kind === 'fetchRequest' && key === 'entity' && value !== '') {
		entityNode(parsed, value);
	}
	if (kind === 'relationship') {
		return finish(relationshipField(parsed, edit, node, key, value));
	}
	applyPairs(edit, node, schema.encodeField(kind, key, value, attrs));
	return finish(edit);
}

function setEntityField(parsed, edit, node, key, value) {
	const attrs = attrMap(node);
	const name = attrs.name;
	const problem = schema.checkField('entity', key, value, attrs);
	if (problem) {
		throw new Error(problem);
	}
	if (key === 'parentEntity') {
		if (value !== '') {
			entityNode(parsed, value);
			if (value === name || descendants(parsed, name).includes(value)) {
				throw new Error(`"${value}" cannot be the parent of "${name}": the inheritance would loop.`);
			}
		}
		edit.setAttr(node, 'parentEntity', value === '' ? undefined : value);
		return finish(edit);
	}
	if (key === 'module' || key === 'representedClassName') {
		const { moduleOf, classOf, join, validClass, validModule } = require('./codegen-names');
		if (typeof value !== 'string' || !(key === 'module' ? validModule(value) : validClass(value))) {
			throw new Error(key === 'module' ? `"${value}" is not a module name.` : `"${value}" is not a class name.`);
		}
		const current = attrs.representedClassName ?? '';
		const module = key === 'module' ? value : moduleOf(current);
		const className = key === 'representedClassName' ? value : classOf(current);
		edit.setAttr(node, 'representedClassName', className === '' ? undefined : join(module, className));
		return finish(edit);
	}
	if (key === 'codeGenerationType') {
		edit.setAttr(node, 'codeGenerationType', value === 'none' ? undefined : value);
		return finish(edit);
	}
	applyPairs(edit, node, schema.encodeField('entity', key, value, attrs));
	return finish(edit);
}

/** Relationship edits that reach the other side: destination and inverse stay a pair. */
function relationshipField(parsed, edit, node, key, value) {
	const attrs = attrMap(node);
	const owner = node.parent;
	if (key === 'destinationEntity') {
		entityNode(parsed, value);
		if (value !== attrs.destinationEntity) {
			detachInverse(parsed, edit, node);
		}
		edit.setAttr(node, 'destinationEntity', value);
		return edit;
	}
	if (key === 'inverse') {
		return setInverse(parsed, edit, owner, node, value);
	}
	if (key === 'toMany' || key === 'minCount' || key === 'maxCount') {
		const checked = { ...attrs };
		if (key === 'toMany') {
			checked.toMany = value === 'toMany' ? 'YES' : undefined;
		} else {
			checked[key] = value === '' ? undefined : value;
		}
		if (checked.toMany !== 'YES' && key !== 'toMany') {
			throw new Error('A to-one relationship has no minimum or maximum.');
		}
		const min = checked.minCount === undefined ? 0 : Number(checked.minCount);
		const max = checked.maxCount === undefined ? Infinity : Number(checked.maxCount);
		if (min > max) {
			throw new Error('The minimum count is above the maximum count.');
		}
	}
	applyPairs(edit, node, schema.encodeField('relationship', key, value, attrs));
	return edit;
}

function detachInverse(parsed, edit, node) {
	const partner = inverseOf(parsed, node);
	edit.setAttr(node, 'inverseName', undefined);
	edit.setAttr(node, 'inverseEntity', undefined);
	if (partner) {
		edit.setAttr(partner, 'inverseName', undefined);
		edit.setAttr(partner, 'inverseEntity', undefined);
	}
}

function inverseOf(parsed, node) {
	const entity = parsed.entities.get(attrOf(node, 'inverseEntity') ?? attrOf(node, 'destinationEntity'));
	const name = attrOf(node, 'inverseName');
	return entity && name !== undefined ? children(entity, 'relationship').find(item => attrOf(item, 'name') === name) : undefined;
}

/** `value` names a relationship of the destination (or "" for none): both sides point at each other afterwards. */
function setInverse(parsed, edit, owner, node, value) {
	const ownerName = attrOf(owner, 'name');
	const destinationName = attrOf(node, 'destinationEntity');
	const destination = entityNode(parsed, need(destinationName, 'Choose the destination first.'));
	const previous = inverseOf(parsed, node);
	if (previous && previous !== node) {
		edit.setAttr(previous, 'inverseName', undefined);
		edit.setAttr(previous, 'inverseEntity', undefined);
	}
	if (value === '') {
		edit.setAttr(node, 'inverseName', undefined);
		edit.setAttr(node, 'inverseEntity', undefined);
		return edit;
	}
	const target = need(children(destination, 'relationship').find(item => attrOf(item, 'name') === value), `"${destinationName}" has no relationship "${value}".`);
	if (attrOf(target, 'destinationEntity') !== ownerName && !descendantsOrSelf(parsed, ownerName).includes(attrOf(target, 'destinationEntity'))) {
		throw new Error(`"${value}" points at "${attrOf(target, 'destinationEntity')}", not at "${ownerName}".`);
	}
	if (target === node) {
		throw new Error('A relationship cannot be its own inverse.');
	}
	const other = inverseOf(parsed, target);
	if (other && other !== node) {
		edit.setAttr(other, 'inverseName', undefined);
		edit.setAttr(other, 'inverseEntity', undefined);
	}
	edit.setAttr(node, 'inverseName', value);
	edit.setAttr(node, 'inverseEntity', destinationName);
	edit.setAttr(target, 'inverseName', attrOf(node, 'name'));
	edit.setAttr(target, 'inverseEntity', ownerName);
	return edit;
}

const descendantsOrSelf = (parsed, name) => [name, ...descendants(parsed, name)];

function addEntity(parsed, { name, x = 0, y = 0 }) {
	if (!isName(name)) {
		throw new Error(`"${name}" is not a valid entity name.`);
	}
	if (parsed.entities.has(name)) {
		throw new Error(`The model already has an entity "${name}".`);
	}
	const edit = changes(parsed);
	edit.insert(parsed.root, 'entity', render({ name: 'entity', attrs: [['name', name], ['representedClassName', name], ['syncable', 'YES'], ['codeGenerationType', 'class']] }));
	placeElement(edit, parsed, name, { positionX: x, positionY: y, width: 128, height: 44 });
	return finish(edit);
}

function removeEntity(parsed, { name }) {
	const node = entityNode(parsed, name);
	const edit = changes(parsed);
	edit.remove(node);
	const group = children(parsed.root, 'elements')[0];
	for (const element of group ? children(group, 'element') : []) {
		if (attrOf(element, 'name') === name) {
			edit.remove(element);
		}
	}
	for (const [otherName, other] of parsed.entities) {
		if (otherName === name) {
			continue;
		}
		if (attrOf(other, 'parentEntity') === name) {
			edit.setAttr(other, 'parentEntity', undefined);
		}
		for (const relationship of children(other, 'relationship')) {
			if (attrOf(relationship, 'destinationEntity') === name) {
				edit.remove(relationship);
			}
		}
	}
	for (const configuration of children(parsed.root, 'configuration')) {
		for (const member of children(configuration, 'memberEntity')) {
			if (attrOf(member, 'name') === name) {
				edit.remove(member);
			}
		}
	}
	return finish(edit);
}

function addProperty(parsed, { kind, entity, composite, name, type, destination, inverse }) {
	const owner = need(ownerNode(parsed, { entity, composite }), composite === undefined ? `There is no entity "${entity}".` : `There is no composite "${composite}".`);
	const edit = changes(parsed);
	if (composite === undefined) {
		nameFree(parsed, owner, name);
	} else if (!isName(name) || children(owner, 'attribute').some(item => attrOf(item, 'name') === name)) {
		throw new Error(`"${name}" is not a free attribute name.`);
	}
	if (kind === 'attribute') {
		const attrType = type ?? 'String';
		if (!schema.ATTRIBUTE_TYPES.includes(attrType)) {
			throw new Error(`"${attrType}" is not an attribute type.`);
		}
		edit.insert(owner, 'attribute', render({ name: 'attribute', attrs: [['name', name], ['optional', 'YES'], ['attributeType', attrType], ['usesScalarValueType', schema.SCALAR.has(attrType) ? 'YES' : undefined]] }));
		return finish(edit);
	}
	if (kind === 'relationship') {
		const target = entityNode(parsed, destination);
		const pairName = inverse === undefined || inverse === '' ? undefined : inverse;
		const attrs = [['name', name], ['optional', 'YES'], ['maxCount', '1'], ['deletionRule', 'Nullify'], ['destinationEntity', destination]];
		if (pairName !== undefined) {
			nameFree(parsed, target, pairName);
			attrs.push(['inverseName', pairName], ['inverseEntity', attrOf(owner, 'name')]);
			const toMany = ['optional', 'YES'];
			const inverseSpec = { name: 'relationship', attrs: [['name', pairName], toMany, ['toMany', 'YES'], ['deletionRule', 'Nullify'], ['destinationEntity', attrOf(owner, 'name')], ['inverseName', name], ['inverseEntity', destination]] };
			if (target === owner && pairName === name) {
				throw new Error('The inverse needs a name of its own.');
			}
			edit.insert(owner, 'relationship', render({ name: 'relationship', attrs }));
			edit.insert(target, 'relationship', render(inverseSpec));
			return finish(edit);
		}
		edit.insert(owner, 'relationship', render({ name: 'relationship', attrs }));
		return finish(edit);
	}
	if (kind === 'fetchedProperty') {
		const target = entityNode(parsed, destination);
		edit.insert(owner, 'fetchedProperty', render({ name: 'fetchedProperty', attrs: [['name', name], ['optional', 'YES']], children: [{ name: 'fetchRequest', attrs: [['name', 'fetchedPropertyFetchRequest'], ['entity', attrOf(target, 'name')], ['predicateString', 'TRUEPREDICATE']] }] }));
		return finish(edit);
	}
	throw new Error(`Cannot add a ${kind}.`);
}

function removeProperty(parsed, { kind, entity, composite, name }) {
	const node = need(propertyNode(parsed, { entity, composite, name }, kind), `There is no ${kind} "${name}".`);
	const edit = changes(parsed);
	edit.remove(node);
	if (composite !== undefined) {
		return finish(edit);
	}
	if (kind === 'relationship') {
		const partner = inverseOf(parsed, node);
		if (partner && partner !== node) {
			edit.setAttr(partner, 'inverseName', undefined);
			edit.setAttr(partner, 'inverseEntity', undefined);
		}
	}
	dropReferences(parsed, edit, entity, name, node);
	return finish(edit);
}

/** A property that goes away leaves no constraint or index entry that names it. */
function dropReferences(parsed, edit, entity, name, goneNode) {
	const scope = [entity, ...descendants(parsed, entity)];
	for (const entityName of scope) {
		const owner = parsed.entities.get(entityName);
		for (const group of children(owner, 'uniquenessConstraints')) {
			const ones = children(group, 'uniquenessConstraint');
			let kept = ones.length;
			for (const one of ones) {
				const items = children(one, 'constraint');
				const hit = items.filter(item => attrOf(item, 'value') === name);
				if (hit.length === 0) {
					continue;
				}
				if (hit.length === items.length) {
					edit.remove(one);
					kept--;
				} else {
					hit.forEach(item => edit.remove(item));
				}
			}
			if (kept === 0) {
				edit.remove(group);
			}
		}
		for (const index of children(owner, 'fetchIndex')) {
			const elements = children(index, 'fetchIndexElement');
			const hit = elements.filter(item => attrOf(item, 'property') === name);
			if (hit.length === elements.length && hit.length > 0) {
				edit.remove(index);
			} else {
				hit.forEach(item => edit.remove(item));
			}
		}
	}
	void goneNode;
}

/** Replace the whole `userInfo` of an element with `entries`. */
function setUserInfo(parsed, { target, entries }) {
	const node = resolveTarget(parsed, target);
	for (const [key] of entries) {
		if (key === '') {
			throw new Error('A user info key cannot be empty.');
		}
	}
	if (new Set(entries.map(([key]) => key)).size !== entries.length) {
		throw new Error('A user info key is used twice.');
	}
	const edit = changes(parsed);
	children(node, 'userInfo').forEach(old => edit.remove(old));
	if (entries.length > 0) {
		edit.insert(node, 'userInfo', render({ name: 'userInfo', attrs: [], children: entries.map(([key, value]) => ({ name: 'entry', attrs: [['key', key], ['value', value]] })) }));
	}
	return finish(edit);
}

/** A target is `{ kind: 'entity'|'attribute'|'relationship'|'fetchedProperty', entity, name }`. */
function resolveTarget(parsed, target) {
	if (target.kind === 'entity') {
		return entityNode(parsed, target.entity ?? target.name);
	}
	return need(propertyNode(parsed, target, target.kind), `There is no ${target.kind} "${target.name}".`);
}

function setConstraints(parsed, { entity, groups }) {
	const node = entityNode(parsed, entity);
	const known = new Set([...propertyNames(node), ...descendantsProperties(parsed, entity)]);
	const inherited = ancestorsProperties(parsed, entity);
	for (const group of groups) {
		for (const item of group) {
			if (!known.has(item) && !inherited.has(item)) {
				throw new Error(`"${item}" is not a property of "${entity}".`);
			}
		}
	}
	const edit = changes(parsed);
	children(node, 'uniquenessConstraints').forEach(old => edit.remove(old));
	const real = groups.filter(group => group.length > 0);
	if (real.length > 0) {
		edit.insert(node, 'uniquenessConstraints', render({ name: 'uniquenessConstraints', attrs: [], children: real.map(group => ({ name: 'uniquenessConstraint', attrs: [], children: group.map(item => ({ name: 'constraint', attrs: [['value', item]] })) })) }));
	}
	return finish(edit);
}

function descendantsProperties(parsed, entity) {
	return new Set(descendants(parsed, entity).flatMap(name => [...propertyNames(parsed.entities.get(name))]));
}

function ancestorsProperties(parsed, entity) {
	const out = new Set();
	for (let parent = attrOf(parsed.entities.get(entity), 'parentEntity'), guard = 0; parent && parsed.entities.has(parent) && guard < 100; guard++) {
		propertyNames(parsed.entities.get(parent)).forEach(name => out.add(name));
		parent = attrOf(parsed.entities.get(parent), 'parentEntity');
	}
	return out;
}

function setIndexes(parsed, { entity, indexes }) {
	const node = entityNode(parsed, entity);
	const names = new Set([...propertyNames(node), ...ancestorsProperties(parsed, entity)]);
	const seen = new Set();
	for (const index of indexes) {
		if (!isName(index.name) || seen.has(index.name)) {
			throw new Error(`"${index.name}" is not a free index name.`);
		}
		seen.add(index.name);
		for (const element of index.elements) {
			if (!names.has(element.property) && element.property !== 'self') {
				throw new Error(`"${element.property}" is not a property of "${entity}".`);
			}
		}
	}
	const edit = changes(parsed);
	children(node, 'fetchIndex').forEach(old => edit.remove(old));
	for (const index of indexes) {
		if (index.elements.length === 0) {
			continue;
		}
		edit.insert(node, 'fetchIndex', render({ name: 'fetchIndex', attrs: [['name', index.name]], children: index.elements.map(element => ({ name: 'fetchIndexElement', attrs: [['property', element.property], ['type', element.type], ['order', element.order]] })) }));
	}
	return finish(edit);
}

function addFetchRequest(parsed, { name, entity }) {
	if (!isName(name) || children(parsed.root, 'fetchRequest').some(item => attrOf(item, 'name') === name)) {
		throw new Error(`"${name}" is not a free fetch request name.`);
	}
	entityNode(parsed, entity);
	const edit = changes(parsed);
	edit.insert(parsed.root, 'fetchRequest', render({ name: 'fetchRequest', attrs: [['name', name], ['entity', entity]] }));
	return finish(edit);
}

function removeFetchRequest(parsed, { name }) {
	const node = need(children(parsed.root, 'fetchRequest').find(item => attrOf(item, 'name') === name), `There is no fetch request "${name}".`);
	const edit = changes(parsed);
	edit.remove(node);
	return finish(edit);
}

/** Configurations as a whole: `[{ name, members }]` replaces what the file has. */
function setConfigurations(parsed, { configurations }) {
	const seen = new Set();
	for (const configuration of configurations) {
		if (!isName(configuration.name) || seen.has(configuration.name) || configuration.name === 'Default') {
			throw new Error(`"${configuration.name}" is not a free configuration name.`);
		}
		seen.add(configuration.name);
		for (const member of configuration.members) {
			entityNode(parsed, member);
		}
	}
	const edit = changes(parsed);
	children(parsed.root, 'configuration').forEach(old => edit.remove(old));
	for (const configuration of configurations) {
		edit.insert(parsed.root, 'configuration', render({ name: 'configuration', attrs: [['name', configuration.name]], children: configuration.members.map(member => ({ name: 'memberEntity', attrs: [['name', member]] })) }));
	}
	return finish(edit);
}

function addComposite(parsed, { name }) {
	if (!isName(name) || children(parsed.root, 'composite').some(item => attrOf(item, 'name') === name)) {
		throw new Error(`"${name}" is not a free composite name.`);
	}
	const edit = changes(parsed);
	edit.insert(parsed.root, 'composite', render({ name: 'composite', attrs: [['name', name]], children: [{ name: 'attribute', attrs: [['name', 'value'], ['optional', 'YES'], ['attributeType', 'String']] }] }));
	return finish(edit);
}

function removeComposite(parsed, { name }) {
	const node = need(children(parsed.root, 'composite').find(item => attrOf(item, 'name') === name), `There is no composite "${name}".`);
	const edit = changes(parsed);
	edit.remove(node);
	for (const entity of parsed.entities.values()) {
		for (const attribute of children(entity, 'attribute')) {
			if (attrOf(attribute, 'composite') === name) {
				edit.setAttr(attribute, 'composite', undefined);
			}
		}
	}
	return finish(edit);
}

function move(parsed, { name, x, y }) {
	entityNode(parsed, name);
	if (![x, y].every(value => Number.isFinite(value) && Math.abs(value) < 1e7)) {
		throw new Error('The position is not a number.');
	}
	const edit = changes(parsed);
	placeElement(edit, parsed, name, { positionX: x, positionY: y });
	return finish(edit);
}

/** Positions of several entities at once (a drag of a selection, or the first layout of a model without any). */
function moveMany(parsed, { items }) {
	const edit = changes(parsed);
	for (const { name, x, y, width, height } of items) {
		entityNode(parsed, name);
		if (![x, y].every(value => Number.isFinite(value) && Math.abs(value) < 1e7)) {
			throw new Error('The position is not a number.');
		}
		placeElement(edit, parsed, name, { positionX: x, positionY: y, ...(width ? { width } : {}), ...(height ? { height } : {}) });
	}
	return finish(edit);
}

module.exports = { setField, addEntity, removeEntity, addProperty, removeProperty, setUserInfo, setConstraints, setIndexes, addFetchRequest, removeFetchRequest, setConfigurations, addComposite, removeComposite, move, moveMany, inverseOf, resolveTarget, entityNode, changes, finish, applyPairs, placeElement };
