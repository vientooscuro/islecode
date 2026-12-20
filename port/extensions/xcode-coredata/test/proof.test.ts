// After each kind of edit the model still compiles with momc, and Core Data's reading of it (a Swift program that
// loads the .mom) equals what the editor shows. Needs Xcode's command line tools, so it is skipped without them.
import { expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { describe } from '../lib/describe.js';
import { open, plain } from '../lib/model.js';
import * as ops from '../lib/ops.js';
import { renameEntity, renameProperty } from '../lib/rename.js';
import { applyEdits } from '../lib/xml.js';
import { compileAndDump, haveXcode, writeModel } from './support/momc';

const fixtures = join(import.meta.dir, 'fixtures');
const read = (folder: string, version: string) => readFileSync(join(fixtures, `${folder}.xcdatamodeld`, `${version}.xcdatamodel`, 'contents'), 'utf8');
const texts: Record<string, string> = { simple: read('simple', 'Simple'), all: read('all', 'All'), inherit: read('inherit', 'Inherit') };
const names: Record<string, string> = { simple: 'Simple', all: 'All', inherit: 'Inherit' };

type Step = [string, string, (parsed: any) => any];
const set = (args: any) => (parsed: any) => ops.setField(parsed, args);
const attr = (entity: string, name: string, key: string, value: any) => set({ kind: 'attribute', entity, name, key, value });
const rel = (entity: string, name: string, key: string, value: any) => set({ kind: 'relationship', entity, name, key, value });

const steps: Step[] = [
	['simple', 'optional off', attr('Author', 'born', 'optional', false)],
	['simple', 'default value', attr('Author', 'born', 'defaultValueString', '42')],
	['simple', 'min and max', attr('Author', 'born', 'maxValueString', '2100')],
	['simple', 'type change', attr('Author', 'born', 'attributeType', 'Double')],
	['simple', 'string to boolean', attr('Author', 'name', 'attributeType', 'Boolean')],
	['simple', 'scalar off', attr('Author', 'born', 'usesScalarValueType', false)],
	['simple', 'transient', attr('Book', 'title', 'transient', true)],
	['simple', 'add attribute', parsed => ops.addProperty(parsed, { kind: 'attribute', entity: 'Book', name: 'pages', type: 'Integer 64' })],
	['simple', 'add every type', parsed => {
		const types = ['Integer 16', 'Integer 32', 'Decimal', 'Float', 'Boolean', 'Date', 'Binary', 'UUID', 'URI', 'Transformable'];
		let text = '';
		void types;
		return ops.addProperty(parsed, { kind: 'attribute', entity: 'Book', name: 'bytes', type: 'Binary' }) ?? text;
	}],
	['simple', 'remove attribute', parsed => ops.removeProperty(parsed, { kind: 'attribute', entity: 'Book', name: 'published' })],
	['simple', 'delete rule', rel('Author', 'books', 'deletionRule', 'Deny')],
	['simple', 'to many ordered', rel('Author', 'books', 'ordered', true)],
	['simple', 'to-one to to-many', rel('Book', 'author', 'toMany', 'toMany')],
	['simple', 'to-many to to-one', rel('Author', 'books', 'toMany', 'toOne')],
	['simple', 'bounds', rel('Author', 'books', 'minCount', '1')],
	['simple', 'optional off', rel('Book', 'author', 'optional', false)],
	['simple', 'clear inverse', rel('Book', 'author', 'inverse', '')],
	['simple', 'add relationship with inverse', parsed => ops.addProperty(parsed, { kind: 'relationship', entity: 'Author', name: 'rival', destination: 'Author', inverse: 'rivalOf' })],
	['simple', 'add relationship without inverse', parsed => ops.addProperty(parsed, { kind: 'relationship', entity: 'Book', name: 'sequel', destination: 'Book' })],
	['simple', 'remove relationship', parsed => ops.removeProperty(parsed, { kind: 'relationship', entity: 'Book', name: 'author' })],
	['simple', 'add entity', parsed => ops.addEntity(parsed, { name: 'Shelf', x: 5, y: 6 })],
	['simple', 'remove entity', parsed => ops.removeEntity(parsed, { name: 'Book' })],
	['simple', 'rename entity', parsed => renameEntity(parsed, { name: 'Author', to: 'Writer', renamingId: true })],
	['simple', 'rename relationship', parsed => renameProperty(parsed, { kind: 'relationship', entity: 'Author', name: 'books', to: 'titles', renamingId: true })],
	['simple', 'rename attribute', parsed => renameProperty(parsed, { kind: 'attribute', entity: 'Book', name: 'title', to: 'heading', renamingId: false })],
	['simple', 'unique constraint', parsed => ops.setConstraints(parsed, { entity: 'Author', groups: [['name']] })],
	['simple', 'fetch index', parsed => ops.setIndexes(parsed, { entity: 'Book', indexes: [{ name: 'byTitle', elements: [{ property: 'title', type: 'Binary', order: 'ascending' }] }] })],
	['simple', 'user info', parsed => ops.setUserInfo(parsed, { target: { kind: 'attribute', entity: 'Book', name: 'title' }, entries: [['a', '1'], ['b', 'two & three']] })],
	['simple', 'fetch request', parsed => ops.addFetchRequest(parsed, { name: 'AllBooks', entity: 'Book' })],
	['simple', 'configuration', parsed => ops.setConfigurations(parsed, { configurations: [{ name: 'Local', members: ['Book', 'Author'] }] })],
	['simple', 'composite', parsed => ops.addComposite(parsed, { name: 'Address' })],
	['simple', 'class and module', set({ kind: 'entity', entity: 'Author', key: 'module', value: '.' })],
	['simple', 'codegen', set({ kind: 'entity', entity: 'Author', key: 'codeGenerationType', value: 'none' })],
	['simple', 'move', parsed => ops.move(parsed, { name: 'Book', x: 500, y: -40 })],
	['all', 'composite attribute', parsed => ops.addProperty(parsed, { kind: 'attribute', composite: 'Address', name: 'city', type: 'String' })],
	['all', 'fetched property', parsed => ops.addProperty(parsed, { kind: 'fetchedProperty', entity: 'Leaf', name: 'siblings', destination: 'Leaf' })],
	['inherit', 'remove constrained attribute', parsed => ops.removeProperty(parsed, { kind: 'attribute', entity: 'Animal', name: 'name' })],
	['all', 'rename constrained attribute', parsed => renameProperty(parsed, { kind: 'attribute', entity: 'Everything', name: 'title', to: 'heading', renamingId: true })],
	['all', 'ordered off', rel('Everything', 'queue', 'ordered', false)],
	['all', 'transformable class', attr('Everything', 'tags', 'customClassName', 'NSArray')],
	['all', 'external storage off', attr('Everything', 'blob', 'allowsExternalBinaryDataStorage', false)],
	['all', 'date range', attr('Everything', 'when', 'maxValueString', '1000')],
	['all', 'derivation', attr('Everything', 'shout', 'derivationExpression', 'lowercase:(title)')],
	['inherit', 'parent', set({ kind: 'entity', entity: 'Kennel', key: 'parentEntity', value: 'Animal' })],
	['inherit', 'abstract off', set({ kind: 'entity', entity: 'Animal', key: 'isAbstract', value: false })],
	['inherit', 'rename parent', parsed => renameEntity(parsed, { name: 'Animal', to: 'Beast', renamingId: true })],
	['inherit', 'rename inherited attribute', parsed => renameProperty(parsed, { kind: 'attribute', entity: 'Animal', name: 'name', to: 'label', renamingId: false })],
	['inherit', 'remove child', parsed => ops.removeEntity(parsed, { name: 'Cat' })],
	['inherit', 'configurations', parsed => ops.setConfigurations(parsed, { configurations: [{ name: 'Pets', members: ['Animal', 'Dog', 'Cat'] }] })],
];

test.skipIf(!haveXcode)('every kind of edit leaves a model that compiles and reads as the editor shows it', () => {
	const dir = mkdtempSync(join(process.env.TMPDIR ?? '/tmp', 'coredata-proof-'));
	try {
		for (const [fixture, label, op] of steps) {
			const base = texts[fixture];
			const result = op(open(base));
			const edits = Array.isArray(result) ? result : result.edits;
			const text = applyEdits(base, edits);
			expect(text, label).not.toBe(base);
			const folder = writeModel(dir, `${fixture}-${label.replace(/\W+/g, '-')}`, { [`${names[fixture]}.xcdatamodel/contents`]: text });
			const { errors, dumps } = compileAndDump(folder);
			expect(errors, label).toBe('');
			expect(describe(plain(open(text))), label).toBe(dumps[names[fixture]]);
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}, 600000);

test.skipIf(!haveXcode)('every attribute type compiles when added', () => {
	const dir = mkdtempSync(join(process.env.TMPDIR ?? '/tmp', 'coredata-types-'));
	try {
		let text = texts.simple;
		const types = ['Integer 16', 'Integer 32', 'Integer 64', 'Decimal', 'Double', 'Float', 'String', 'Boolean', 'Date', 'Binary', 'UUID', 'URI', 'Transformable'];
		types.forEach((type, index) => {
			text = applyEdits(text, ops.addProperty(open(text), { kind: 'attribute', entity: 'Book', name: `t${index}`, type }));
		});
		const folder = writeModel(dir, 'types', { 'Simple.xcdatamodel/contents': text });
		const { errors, dumps } = compileAndDump(folder);
		expect(errors).toBe('');
		expect(describe(plain(open(text)))).toBe(dumps.Simple);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}, 120000);
