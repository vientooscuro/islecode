'use strict';
// The model as plain lines, in the form test/support/dump.swift prints a compiled model: the editor's view and Core
// Data's own reading of the same file can be compared line by line.

const TYPES = { 'Undefined': 'undefined', 'Integer 16': 'integer16', 'Integer 32': 'integer32', 'Integer 64': 'integer64', 'Decimal': 'decimal', 'Double': 'double', 'Float': 'float', 'String': 'string', 'Boolean': 'boolean', 'Date': 'date', 'Binary': 'binary', 'UUID': 'uuid', 'URI': 'uri', 'Transformable': 'transformable', 'Object ID': 'objectID', 'Composite': 'composite' };
const RULES = { 'Nullify': 'nullify', 'Cascade': 'cascade', 'Deny': 'deny', 'No Action': 'noAction' };
const NUMBERISH = new Set(['integer16', 'integer32', 'integer64', 'double', 'float', 'decimal']);

const flag = value => (value ? '1' : '0');
const yes = value => value === 'YES';
const byName = (a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

function defaultText(type, raw) {
	if (raw === undefined) {
		return undefined;
	}
	if (type === 'string') {
		return raw;
	}
	if (type === 'boolean') {
		return raw === 'YES' ? '1' : '0';
	}
	if (NUMBERISH.has(type)) {
		const number = Number(raw);
		return Number.isFinite(number) ? String(number) : undefined;
	}
	return undefined;
}

function chainOf(entity, all) {
	const chain = [entity];
	for (let parent = all.get(entity.attrs.parentEntity); parent && chain.length < 100; parent = all.get(parent.attrs.parentEntity)) {
		chain.push(parent);
	}
	return chain;
}

function describeEntity(entity, all, composites) {
	const attrs = entity.attrs;
	const lines = [`entity ${entity.name} class=${attrs.representedClassName === undefined ? 'NSManagedObject' : attrs.representedClassName} parent=${attrs.parentEntity ?? '-'} abstract=${flag(yes(attrs.isAbstract))} rid=${attrs.elementID ?? entity.name}`];
	const chain = chainOf(entity, all);
	const unique = new Set(chain.flatMap(item => item.constraints.map(group => `  unique ${[...group].sort().join(',')}`)));
	lines.push(...[...unique].sort());
	const props = [];
	for (const attribute of chain.flatMap(item => item.attributes)) {
		const a = attribute.attrs;
		const type = TYPES[a.attributeType] ?? '?';
		let line = `  attr ${attribute.name} type=${type} optional=${flag(yes(a.optional))} transient=${flag(yes(a.transient))} rid=${a.elementID ?? attribute.name}`;
		if (type === 'composite') {
			line += ` elements=${(composites.get(a.composite) ?? []).map(item => `${item.name}:${TYPES[item.attrs.attributeType] ?? '?'}`).join(',')}`;
		}
		const value = defaultText(type, a.defaultValueString);
		if (value !== undefined) {
			line += ` default=${value}`;
		}
		props.push({ name: attribute.name, line });
	}
	for (const relationship of chain.flatMap(item => item.relationships)) {
		const a = relationship.attrs;
		const toMany = yes(a.toMany);
		const min = a.minCount ?? '0';
		const max = a.maxCount ?? (toMany ? '0' : '1');
		props.push({ name: relationship.name, line: `  rel ${relationship.name} -> ${a.destinationEntity ?? '?'} inverse=${a.inverseName ?? '-'} toMany=${flag(toMany)} min=${min} max=${max} ordered=${flag(yes(a.ordered))} delete=${RULES[a.deletionRule ?? 'Nullify'] ?? '?'} optional=${flag(yes(a.optional))} rid=${a.elementID ?? relationship.name}` });
	}
	for (const fetched of chain.flatMap(item => item.fetchedProperties)) {
		props.push({ name: fetched.name, line: `  fetched ${fetched.name} entity=${fetched.request.entity ?? '-'}` });
	}
	props.sort(byName);
	return [...lines, ...props.map(item => item.line)];
}

function describe(model) {
	const out = [];
	const composites = new Map(model.composites.map(item => [item.name, item.attributes]));
	const all = new Map(model.entities.map(entity => [entity.name, entity]));
	for (const entity of [...model.entities].sort(byName)) {
		out.push(...describeEntity(entity, all, composites));
	}
	for (const request of [...model.fetchRequests].sort(byName)) {
		out.push(`fetchRequest ${request.name} entity=${request.attrs.entity ?? '-'}`);
	}
	for (const configuration of [...model.configurations].sort(byName)) {
		out.push(`configuration ${configuration.name}: ${[...configuration.members].sort().join(',')}`);
	}
	return out.join('\n');
}

module.exports = { describe };
