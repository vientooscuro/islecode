'use strict';
// Renaming an entity or a property: the new name goes everywhere the file refers to the old one, and the renaming
// identifier (what a lightweight migration reads to map old to new) is offered in the same undo step.

const { attrOf } = require('./xml');
const { children, propertyNode, propertyNames, descendants, isName } = require('./model');
const { changes, finish, entityNode } = require('./ops');
const { classOf, moduleOf, join } = require('./codegen-names');

const escapeRegex = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** `name` as a whole identifier, not after a dot (a key path of another entity) and not inside a longer word. */
const wordPattern = name => new RegExp(`(?<![A-Za-z0-9_.])${escapeRegex(name)}(?![A-Za-z0-9_])`, 'g');
const replaceWord = (text, from, to) => text.replace(wordPattern(from), to);

function renameEntity(parsed, { name, to, renamingId }) {
	const node = entityNode(parsed, name);
	if (!isName(to)) {
		throw new Error(`"${to}" is not a valid entity name.`);
	}
	if (to === name) {
		return { edits: [], notes: [] };
	}
	if (parsed.entities.has(to)) {
		throw new Error(`The model already has an entity "${to}".`);
	}
	const edit = changes(parsed);
	edit.setAttr(node, 'name', to);
	const represented = attrOf(node, 'representedClassName');
	if (represented !== undefined && classOf(represented) === name) {
		edit.setAttr(node, 'representedClassName', join(moduleOf(represented), to));
	}
	if (renamingId && attrOf(node, 'renamingIdentifier') === undefined) {
		edit.setAttr(node, 'renamingIdentifier', name);
	}
	for (const other of parsed.entities.values()) {
		if (attrOf(other, 'parentEntity') === name) {
			edit.setAttr(other, 'parentEntity', to);
		}
		for (const relationship of children(other, 'relationship')) {
			if (attrOf(relationship, 'destinationEntity') === name) {
				edit.setAttr(relationship, 'destinationEntity', to);
			}
			if (attrOf(relationship, 'inverseEntity') === name) {
				edit.setAttr(relationship, 'inverseEntity', to);
			}
		}
		for (const fetched of children(other, 'fetchedProperty')) {
			for (const request of children(fetched, 'fetchRequest')) {
				if (attrOf(request, 'entity') === name) {
					edit.setAttr(request, 'entity', to);
				}
			}
		}
	}
	for (const request of children(parsed.root, 'fetchRequest')) {
		if (attrOf(request, 'entity') === name) {
			edit.setAttr(request, 'entity', to);
		}
	}
	for (const configuration of children(parsed.root, 'configuration')) {
		for (const member of children(configuration, 'memberEntity')) {
			if (attrOf(member, 'name') === name) {
				edit.setAttr(member, 'name', to);
			}
		}
	}
	for (const group of children(parsed.root, 'elements')) {
		for (const element of children(group, 'element')) {
			if (attrOf(element, 'name') === name) {
				edit.setAttr(element, 'name', to);
			}
		}
	}
	return { edits: finish(edit), notes: predicateNotes(parsed, name) };
}

function renameProperty(parsed, { kind, entity, name, to, renamingId }) {
	const owner = entityNode(parsed, entity);
	const node = propertyNode(parsed, { entity, name }, kind);
	if (!node) {
		throw new Error(`There is no ${kind} "${name}".`);
	}
	if (!isName(to)) {
		throw new Error(`"${to}" is not a valid name.`);
	}
	if (to === name) {
		return { edits: [], notes: [] };
	}
	const scope = [entity, ...descendants(parsed, entity)];
	for (const entityName of scope) {
		if (propertyNames(parsed.entities.get(entityName)).has(to)) {
			throw new Error(`"${entityName}" already has a property called "${to}".`);
		}
	}
	const edit = changes(parsed);
	edit.setAttr(node, 'name', to);
	if (renamingId && attrOf(node, 'renamingIdentifier') === undefined) {
		edit.setAttr(node, 'renamingIdentifier', name);
	}
	if (kind === 'relationship') {
		const destination = parsed.entities.get(attrOf(node, 'inverseEntity') ?? attrOf(node, 'destinationEntity'));
		const inverseName = attrOf(node, 'inverseName');
		for (const partner of destination && inverseName ? children(destination, 'relationship') : []) {
			if (attrOf(partner, 'name') === inverseName && attrOf(partner, 'inverseName') === name && attrOf(partner, 'inverseEntity') === entity) {
				edit.setAttr(partner, 'inverseName', to);
			}
		}
	}
	for (const entityName of scope) {
		const holder = parsed.entities.get(entityName);
		for (const group of children(holder, 'uniquenessConstraints')) {
			for (const one of children(group, 'uniquenessConstraint')) {
				for (const item of children(one, 'constraint')) {
					if (attrOf(item, 'value') === name) {
						edit.setAttr(item, 'value', to);
					}
				}
			}
		}
		for (const index of children(holder, 'fetchIndex')) {
			for (const item of children(index, 'fetchIndexElement')) {
				if (attrOf(item, 'property') === name) {
					edit.setAttr(item, 'property', to);
				}
			}
		}
		for (const attribute of children(holder, 'attribute')) {
			const expression = attrOf(attribute, 'derivationExpression');
			if (expression !== undefined && replaceWord(expression, name, to) !== expression) {
				edit.setAttr(attribute, 'derivationExpression', replaceWord(expression, name, to));
			}
		}
		const display = attrOf(holder, 'coreSpotlightDisplayNameExpression');
		if (display !== undefined && replaceWord(display, name, to) !== display) {
			edit.setAttr(holder, 'coreSpotlightDisplayNameExpression', replaceWord(display, name, to));
		}
	}
	void owner;
	return { edits: finish(edit), notes: predicateNotes(parsed, name) };
}

/** Predicates are text we do not rewrite: the ones that mention the old name are listed for the person. */
function predicateNotes(parsed, name) {
	const pattern = wordPattern(name);
	const notes = [];
	const check = (where, text) => {
		pattern.lastIndex = 0;
		if (text && pattern.test(text)) {
			notes.push(`${where}: ${text}`);
		}
	};
	for (const request of children(parsed.root, 'fetchRequest')) {
		check(`Fetch request ${attrOf(request, 'name')}`, attrOf(request, 'predicateString'));
	}
	for (const entity of parsed.entities.values()) {
		for (const fetched of children(entity, 'fetchedProperty')) {
			for (const request of children(fetched, 'fetchRequest')) {
				check(`Fetched property ${attrOf(entity, 'name')}.${attrOf(fetched, 'name')}`, attrOf(request, 'predicateString'));
			}
		}
	}
	return notes;
}

module.exports = { renameEntity, renameProperty, wordPattern, replaceWord };
