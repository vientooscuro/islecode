'use strict';
// Model versions: the `.xccurrentversion` file, the versions of one `.xcdatamodeld`, what changed between two of them, and
// whether Core Data can infer a lightweight migration from the first to the second by rules (the exact answer comes from
// Core Data itself, lib/migrate-check.swift; these rules are the fast answer, and the one when Xcode's tools are missing).

const { classOf } = require('./codegen-names');
const schema = require('./schema');

const VERSION_SUFFIX = '.xcdatamodel';
const KEY = '_XCCurrentVersionName';

const PLIST_HEAD = '<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0">\n<dict>\n';
const escapeText = text => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const unescapeText = text => text.replace(/&(amp|lt|gt|quot|apos);/g, (whole, name) => ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" })[name]);

/** Version folder names of a model folder's listing, in the order a person reads them (numbers by value). */
const versionNames = names => names.filter(name => name.endsWith(VERSION_SUFFIX) && name.length > VERSION_SUFFIX.length).sort((a, b) => a.slice(0, -VERSION_SUFFIX.length).localeCompare(b.slice(0, -VERSION_SUFFIX.length), 'en', { numeric: true }));

const isVersionName = name => typeof name === 'string' && name.endsWith(VERSION_SUFFIX) && name.length > VERSION_SUFFIX.length && !/[\\/\0]/.test(name) && !name.startsWith('.') && name.length < 200;

/** The version `.xccurrentversion` names, or undefined when the file does not say. */
function currentVersion(plistText) {
	const found = new RegExp(`<key>${KEY}</key>\\s*<string>([^<]*)</string>`).exec(plistText ?? '');
	return found ? unescapeText(found[1]) : undefined;
}

/** The new text of `.xccurrentversion`: the old file with the one string replaced, or a whole file in Xcode's layout. */
function withCurrentVersion(plistText, name) {
	if (!isVersionName(name)) {
		throw new Error(`"${name}" is not a model version.`);
	}
	const pattern = new RegExp(`(<key>${KEY}</key>\\s*<string>)[^<]*(</string>)`);
	if (plistText && pattern.test(plistText)) {
		return plistText.replace(pattern, (whole, head, tail) => `${head}${escapeText(name)}${tail}`);
	}
	return `${PLIST_HEAD}\t<key>${KEY}</key>\n\t<string>${escapeText(name)}</string>\n</dict>\n</plist>\n`;
}

/** A free name for a copy: "Shop 2" after "Shop", "Shop 3" after "Shop 2.xcdatamodel". */
function nextVersionName(names, from) {
	const base = from.replace(/\.xcdatamodel$/, '').replace(/\s+\d+$/, '');
	const taken = new Set(names);
	for (let number = 2; number < 10000; number++) {
		const candidate = `${base} ${number}${VERSION_SUFFIX}`;
		if (!taken.has(candidate)) {
			return candidate;
		}
	}
	throw new Error('Too many versions.');
}

const keyOf = (item, name) => item.attrs.elementID ?? name;

/** Pairs old and new things by renaming identifier (the name when none): what Core Data's inferred mapping does. */
function match(olds, news, nameOf, attrsOf = item => item.attrs) {
	const byKey = new Map(olds.map(item => [attrsOf(item).elementID ?? nameOf(item), item]));
	const used = new Set();
	const pairs = [];
	const added = [];
	for (const item of news) {
		const key = attrsOf(item).elementID ?? nameOf(item);
		const old = byKey.get(key);
		if (old && !used.has(key)) {
			used.add(key);
			pairs.push([old, item]);
		} else {
			added.push(item);
		}
	}
	const removed = olds.filter(item => !used.has(attrsOf(item).elementID ?? nameOf(item)));
	return { pairs, added, removed };
}

const NUMERIC_GROUP = new Set(['Integer 16', 'Integer 32', 'Integer 64', 'Double', 'Float', 'Decimal', 'Boolean']);
const typesCompatible = (from, to) => from === to || (NUMERIC_GROUP.has(from) && NUMERIC_GROUP.has(to));

const yes = value => value === 'YES';
const label = (kind, key) => schema.field(kind, key)?.label ?? key;
const show = value => (value === undefined ? '(none)' : value === '' ? '""' : value);

function attributeChanges(kind, path, from, to) {
	const changes = [];
	const keys = new Set([...Object.keys(from.attrs), ...Object.keys(to.attrs)]);
	keys.delete('name');
	for (const key of keys) {
		const before = from.attrs[key];
		const after = to.attrs[key];
		if (before !== after) {
			changes.push({ path, text: `${label(kind, key)}: ${show(before)} -> ${show(after)}`, key });
		}
	}
	return changes;
}

/** Everything that differs between two plain models, as { path, text } lines, with the renames paired. */
function compareModels(a, b) {
	const out = [];
	const entities = match(a.entities, b.entities, item => item.name);
	for (const entity of entities.removed) {
		out.push({ path: entity.name, change: 'removed', text: 'entity removed' });
	}
	for (const entity of entities.added) {
		out.push({ path: entity.name, change: 'added', text: 'entity added' });
	}
	for (const [from, to] of entities.pairs) {
		const path = to.name;
		if (from.name !== to.name) {
			out.push({ path, change: 'renamed', text: `entity renamed from ${from.name}` });
		}
		for (const key of ['representedClassName', 'parentEntity', 'isAbstract', 'codeGenerationType']) {
			if (from.attrs[key] !== to.attrs[key]) {
				out.push({ path, change: 'changed', key, text: `${label('entity', key === 'representedClassName' ? 'representedClassName' : key)}: ${show(from.attrs[key])} -> ${show(to.attrs[key])}` });
			}
		}
		for (const kind of ['attributes', 'relationships']) {
			const noun = kind === 'attributes' ? 'attribute' : 'relationship';
			const properties = match(from[kind], to[kind], item => item.name);
			for (const item of properties.removed) {
				out.push({ path: `${path}.${item.name}`, change: 'removed', text: `${noun} removed` });
			}
			for (const item of properties.added) {
				out.push({ path: `${path}.${item.name}`, change: 'added', text: `${noun} added` });
			}
			for (const [before, after] of properties.pairs) {
				const where = `${path}.${after.name}`;
				if (before.name !== after.name) {
					out.push({ path: where, change: 'renamed', text: `${noun} renamed from ${before.name}` });
				}
				for (const change of attributeChanges(noun, where, before, after)) {
					out.push({ ...change, change: 'changed' });
				}
			}
		}
	}
	return out;
}

/**
 * Can Core Data infer the mapping from `a` to `b`? The rules were set against Core Data's own answer (test/versions.test.ts):
 * a type change inside numbers is fine and any other is not; a to-many relationship cannot become to-one; a changed
 * parent entity cannot be mapped; a required attribute without a default fails when the store has rows.
 * Returns { verdict: 'yes' | 'no', reasons: [{ severity: 'error' | 'warning', path, text }] }.
 */
function lightweightMigration(a, b) {
	const reasons = [];
	const entities = match(a.entities, b.entities, item => item.name);
	for (const [from, to] of entities.pairs) {
		const path = to.name;
		if ((from.attrs.parentEntity ?? '') !== (to.attrs.parentEntity ?? '')) {
			reasons.push({ severity: 'error', path, text: 'The parent entity changed; Core Data cannot map a store across an inheritance change.' });
		}
		const attributes = match(from.attributes, to.attributes, item => item.name);
		for (const [before, after] of attributes.pairs) {
			const where = `${path}.${after.name}`;
			if (!typesCompatible(before.attrs.attributeType, after.attrs.attributeType)) {
				reasons.push({ severity: 'error', path: where, text: `The type changed from ${before.attrs.attributeType} to ${after.attrs.attributeType}; the source and destination attribute types are incompatible.` });
			}
			if (yes(before.attrs.optional) && !yes(after.attrs.optional) && !hasDefault(after)) {
				reasons.push({ severity: 'warning', path: where, text: 'The attribute became required without a default value; rows without a value fail to migrate.' });
			}
		}
		for (const item of attributes.added) {
			if (!yes(item.attrs.optional) && !hasDefault(item) && !yes(item.attrs.transient) && !yes(item.attrs.derived)) {
				reasons.push({ severity: 'error', path: `${path}.${item.name}`, text: 'A new required attribute needs a default value, or existing rows have nothing to fill it with.' });
			}
		}
		const relationships = match(from.relationships, to.relationships, item => item.name);
		for (const [before, after] of relationships.pairs) {
			if (yes(before.attrs.toMany) && !yes(after.attrs.toMany)) {
				reasons.push({ severity: 'error', path: `${path}.${after.name}`, text: 'A to-many relationship cannot be mapped to a to-one relationship.' });
			}
		}
		for (const item of attributes.removed) {
			const twin = attributes.added.find(other => other.attrs.attributeType === item.attrs.attributeType && !other.attrs.elementID);
			if (twin) {
				reasons.push({ severity: 'warning', path: `${path}.${twin.name}`, text: `Looks like a rename of ${item.name}: without a Renaming ID the values are dropped and the new attribute starts empty.` });
			}
		}
	}
	for (const removed of entities.removed) {
		const twin = entities.added.find(other => classOf(other.attrs.representedClassName ?? '') !== '' && other.attributes.length === removed.attributes.length && other.attributes.every(item => removed.attributes.some(old => old.name === item.name)));
		if (twin) {
			reasons.push({ severity: 'warning', path: twin.name, text: `Looks like a rename of ${removed.name}: without a Renaming ID the rows are dropped.` });
		}
	}
	return { verdict: reasons.some(reason => reason.severity === 'error') ? 'no' : 'yes', reasons };
}

const hasDefault = property => property.attrs.defaultValueString !== undefined || property.attrs.defaultDateTimeInterval !== undefined;

/** The comparison as plain text for a person: what changed, then the migration verdict. */
function report(nameA, nameB, a, b, exact) {
	const changes = compareModels(a, b);
	const rules = lightweightMigration(a, b);
	const lines = [`Compare ${nameA} with ${nameB}`, ''];
	if (changes.length === 0) {
		lines.push('The two versions have the same entities, attributes and relationships.');
	}
	for (const change of changes) {
		lines.push(`${change.path}: ${change.text}`);
	}
	lines.push('', 'Lightweight migration');
	if (exact) {
		lines.push(exact.result === 'yes' ? `Core Data can infer the mapping and open a store${exact.data === 'yes' ? ' with sample rows' : ''} (checked by Core Data on this Mac).` : `Core Data cannot migrate automatically (checked by Core Data on this Mac): ${exact.message || 'no mapping can be inferred'}.`);
	} else {
		lines.push(rules.verdict === 'yes' ? 'The rules say an inferred mapping works (Core Data itself was not asked).' : 'The rules say an inferred mapping does not work (Core Data itself was not asked).');
	}
	for (const reason of rules.reasons) {
		lines.push(`  ${reason.severity === 'error' ? 'Problem' : 'Note'} ${reason.path}: ${reason.text}`);
	}
	return lines.join('\n');
}

module.exports = { versionNames, isVersionName, currentVersion, withCurrentVersion, nextVersionName, compareModels, lightweightMigration, report, VERSION_SUFFIX };
