import { expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import * as ops from '../lib/ops.js';
import { open, plain } from '../lib/model.js';
import { renameEntity, renameProperty } from '../lib/rename.js';
import { compareModels, currentVersion, isVersionName, lightweightMigration, nextVersionName, report, versionNames, withCurrentVersion } from '../lib/versions.js';
import { applyEdits } from '../lib/xml.js';
import { compileContents, haveXcode, migrationCheck } from './support/momc';

const fixtures = join(import.meta.dir, 'fixtures');
const readVersion = (name: string) => readFileSync(join(fixtures, 'versioned.xcdatamodeld', `${name}.xcdatamodel`, 'contents'), 'utf8');
const base = readFileSync(join(fixtures, 'simple.xcdatamodeld/Simple.xcdatamodel/contents'), 'utf8');

test('the current version is read from and written to .xccurrentversion', () => {
	const text = readFileSync(join(fixtures, 'versioned.xcdatamodeld/.xccurrentversion'), 'utf8');
	expect(currentVersion(text)).toBe('Shop 2.xcdatamodel');
	const next = withCurrentVersion(text, 'Shop 3.xcdatamodel');
	expect(next).toBe(text.replace('Shop 2.xcdatamodel', 'Shop 3.xcdatamodel'));
	expect(currentVersion(withCurrentVersion('', 'A.xcdatamodel'))).toBe('A.xcdatamodel');
	expect(withCurrentVersion('', 'A.xcdatamodel')).toBe(text.replace('Shop 2.xcdatamodel', 'A.xcdatamodel'));
	expect(() => withCurrentVersion(text, '../x')).toThrow();
	expect(isVersionName('A B.xcdatamodel')).toBe(true);
	expect(isVersionName('.xcdatamodel')).toBe(false);
	expect(isVersionName('a/b.xcdatamodel')).toBe(false);
});

test('versions sort by number and a copy gets the next free name', () => {
	expect(versionNames(['M 10.xcdatamodel', 'M 2.xcdatamodel', 'M.xcdatamodel', '.xccurrentversion', 'x.txt'])).toEqual(['M.xcdatamodel', 'M 2.xcdatamodel', 'M 10.xcdatamodel']);
	expect(nextVersionName(['M.xcdatamodel'], 'M.xcdatamodel')).toBe('M 2.xcdatamodel');
	expect(nextVersionName(['M.xcdatamodel', 'M 2.xcdatamodel'], 'M 2.xcdatamodel')).toBe('M 3.xcdatamodel');
});

test('a comparison pairs renames by renaming identifier', () => {
	const changes = compareModels(plain(open(readVersion('Shop'))), plain(open(readVersion('Shop 2'))));
	const lines = changes.map(change => `${change.path}: ${change.text}`);
	expect(lines).toContain('Client: entity renamed from Customer');
	expect(lines).toContain('Client.displayName: attribute renamed from fullName');
	expect(lines).toContain('Client.email: attribute added');
	expect(lines).toContain('Client.note: attribute removed');
	expect(lines).toContain('Order.placed: attribute added');
	expect(lines.some(line => line.startsWith('Client.orders: Ordered:'))).toBe(true);
});

test('the rules answer for the versioned fixture', () => {
	const v1 = plain(open(readVersion('Shop')));
	const v2 = plain(open(readVersion('Shop 2')));
	const v3 = plain(open(readVersion('Shop 3')));
	expect(lightweightMigration(v1, v2).verdict).toBe('yes');
	const bad = lightweightMigration(v2, v3);
	expect(bad.verdict).toBe('no');
	expect(bad.reasons.map(reason => reason.path)).toContain('Client.age');
	expect(report('Shop', 'Shop 2', v1, v2)).toContain('The rules say an inferred mapping works');
	expect(report('Shop 2', 'Shop 3', v2, v3, { result: 'no', data: 'yes', message: 'entity: Client' })).toContain('Core Data cannot migrate automatically');
});

const run = (text: string, f: (parsed: any) => any) => {
	const result = f(open(text));
	return applyEdits(text, Array.isArray(result) ? result : result.edits);
};
const set = (kind: string, entity: string, name: string, key: string, value: any) => (parsed: any) => ops.setField(parsed, { kind, entity, name, key, value });
const attributeAdded = (text: string) => run(text, parsed => ops.addProperty(parsed, { kind: 'attribute', entity: 'Book', name: 'x', type: 'String' }));
const required = (text: string) => run(attributeAdded(text), set('attribute', 'Book', 'x', 'optional', false));

const pairs: [string, (text: string) => string][] = [
	['an optional attribute is added', attributeAdded],
	['a required attribute without a default is added', required],
	['a required attribute with a default is added', text => run(required(text), set('attribute', 'Book', 'x', 'defaultValueString', 'd'))],
	['an attribute is removed', text => run(text, parsed => ops.removeProperty(parsed, { kind: 'attribute', entity: 'Book', name: 'published' }))],
	['an optional attribute becomes required with a default', text => run(text, set('attribute', 'Author', 'born', 'optional', false))],
	['a required attribute becomes optional', text => run(text, set('attribute', 'Author', 'name', 'optional', true))],
	['Integer 32 becomes Integer 64', text => run(text, set('attribute', 'Author', 'born', 'attributeType', 'Integer 64'))],
	['Integer 32 becomes Double', text => run(text, set('attribute', 'Author', 'born', 'attributeType', 'Double'))],
	['Integer 32 becomes Boolean', text => run(text, set('attribute', 'Author', 'born', 'attributeType', 'Boolean'))],
	['Integer 32 becomes String', text => run(text, set('attribute', 'Author', 'born', 'attributeType', 'String'))],
	['Integer 32 becomes Date', text => run(text, set('attribute', 'Author', 'born', 'attributeType', 'Date'))],
	['String becomes Binary', text => run(text, set('attribute', 'Author', 'name', 'attributeType', 'Binary'))],
	['Date becomes String', text => run(text, set('attribute', 'Book', 'published', 'attributeType', 'String'))],
	['an attribute is renamed with a Renaming ID', text => run(text, parsed => renameProperty(parsed, { kind: 'attribute', entity: 'Book', name: 'title', to: 'heading', renamingId: true }))],
	['an entity is renamed with a Renaming ID', text => run(text, parsed => renameEntity(parsed, { name: 'Author', to: 'Writer', renamingId: true }))],
	['a relationship becomes to-many', text => run(text, set('relationship', 'Book', 'author', 'toMany', 'toMany'))],
	['a relationship becomes to-one', text => run(text, set('relationship', 'Author', 'books', 'toMany', 'toOne'))],
	['a relationship becomes ordered', text => run(text, set('relationship', 'Author', 'books', 'ordered', true))],
	['a delete rule changes', text => run(text, set('relationship', 'Author', 'books', 'deletionRule', 'Deny'))],
	['an entity is added', text => run(text, parsed => ops.addEntity(parsed, { name: 'Shelf' }))],
	['an entity is removed', text => run(text, parsed => ops.removeEntity(parsed, { name: 'Book' }))],
	['an entity gets a parent', text => run(text, parsed => ops.setField(parsed, { kind: 'entity', entity: 'Book', key: 'parentEntity', value: 'Author' }))],
	['an attribute becomes transient', text => run(text, set('attribute', 'Book', 'title', 'transient', true))],
];

test.skipIf(!haveXcode)('the rules agree with Core Data on a list of single changes', () => {
	const dir = mkdtempSync(join(process.env.TMPDIR ?? '/tmp', 'coredata-migrate-'));
	try {
		const from = compileContents(dir, 'a', base);
		const source = plain(open(base));
		for (const [label, change] of pairs) {
			const text = change(base);
			const answer = migrationCheck(from, compileContents(dir, 'b', text));
			expect(answer.result, label).not.toBe('error');
			expect(lightweightMigration(source, plain(open(text))).verdict, `${label}: ${answer.message}`).toBe(answer.result);
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}, 300000);

test.skipIf(!haveXcode)('Core Data agrees on the versioned fixture', () => {
	const dir = mkdtempSync(join(process.env.TMPDIR ?? '/tmp', 'coredata-versions-'));
	try {
		const [one, two, three] = ['Shop', 'Shop 2', 'Shop 3'].map((name, index) => compileContents(dir, `v${index}`, readVersion(name)));
		expect(migrationCheck(one, two).result).toBe('yes');
		const refused = migrationCheck(two, three);
		expect(refused.result).toBe('no');
		expect(refused.message).toContain('Client');
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}, 120000);
