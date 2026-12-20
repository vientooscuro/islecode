import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe } from '../lib/describe.js';
import { open, plain } from '../lib/model.js';
import * as ops from '../lib/ops.js';
import { renameEntity, renameProperty } from '../lib/rename.js';
import { applyEdits } from '../lib/xml.js';

const fixtures = join(import.meta.dir, 'fixtures');
const read = (folder: string, version: string) => readFileSync(join(fixtures, `${folder}.xcdatamodeld`, `${version}.xcdatamodel`, 'contents'), 'utf8');
const simple = read('simple', 'Simple');
const everything = read('all', 'All');
const inherit = read('inherit', 'Inherit');

const run = (text: string, op: (parsed: any) => any) => {
	const result = op(open(text));
	const edits = Array.isArray(result) ? result : result.edits;
	return applyEdits(text, edits);
};
const set = (text: string, args: any) => run(text, parsed => ops.setField(parsed, args));

test('a model that is not touched is not changed: no edits for no change', () => {
	for (const text of [simple, everything, inherit]) {
		expect(open(text).root.end).toBe(text.length);
		expect(ops.setField(open(text), { kind: 'model', key: 'sourceLanguage', value: open(text).root.attrMap.get('sourceLanguage').value })).toEqual([]);
	}
	expect(ops.setField(open(simple), { kind: 'attribute', entity: 'Author', name: 'name', key: 'optional', value: false })).toEqual([]);
});

test('a boolean goes to YES and back with a one-attribute diff, and the text returns', () => {
	const once = set(simple, { kind: 'attribute', entity: 'Author', name: 'name', key: 'optional', value: true });
	expect(once).toBe(simple.replace('<attribute name="name" attributeType="String"/>', '<attribute name="name" optional="YES" attributeType="String"/>'));
	expect(set(once, { kind: 'attribute', entity: 'Author', name: 'name', key: 'optional', value: false })).toBe(simple);
});

test('every attribute field goes out and back to the same text', () => {
	const parsed = open(everything);
	const attribute = plain(parsed).entities[0].attributes.find((item: any) => item.name === 'title');
	expect(attribute).toBeTruthy();
	const cases: [string, any][] = [['optional', false], ['transient', true], ['defaultValueString', 'y'], ['minValueString', '2'], ['maxValueString', '50'], ['regularExpressionString', '[a-z0-9]+'], ['spotlightIndexingEnabled', false], ['preserveAfterDeletion', true], ['allowsCloudEncryption', true], ['renamingIdentifier', 'zzz'], ['versionHashModifier', 'v2']];
	for (const [key, value] of cases) {
		const original = attribute.attrs[key];
		const changed = set(everything, { kind: 'attribute', entity: 'Everything', name: 'title', key, value });
		expect(changed).not.toBe(everything);
		const back = original === undefined ? (typeof value === 'boolean' ? !value : '') : original === 'YES' ? true : original;
		expect(set(changed, { kind: 'attribute', entity: 'Everything', name: 'title', key, value: back })).toBe(everything);
	}
});

test('changing the type drops what no longer applies', () => {
	const text = set(everything, { kind: 'attribute', entity: 'Everything', name: 'tags', key: 'attributeType', value: 'String' });
	expect(text).toContain('<attribute name="tags" optional="YES" attributeType="String"/>');
	const dated = set(everything, { kind: 'attribute', entity: 'Everything', name: 'when', key: 'attributeType', value: 'Integer 32' });
	expect(dated).toContain('<attribute name="when" optional="YES" attributeType="Integer 32" usesScalarValueType="NO"/>');
	expect(dated).not.toContain('minDateTimeInterval');
});

test('a date keeps its range in the date keys', () => {
	const text = set(everything, { kind: 'attribute', entity: 'Everything', name: 'when', key: 'maxValueString', value: '100' });
	expect(text).toContain('minDateTimeInterval="0" maxDateTimeInterval="100" usesScalarValueType="NO"');
});

test('values are checked against the type', () => {
	expect(() => set(everything, { kind: 'attribute', entity: 'Everything', name: 'small', key: 'defaultValueString', value: 'abc' })).toThrow();
	expect(() => set(everything, { kind: 'attribute', entity: 'Everything', name: 'nope', key: 'optional', value: true })).toThrow();
	expect(() => set(everything, { kind: 'attribute', entity: 'Everything', name: 'title', key: 'optional', value: 'yes' })).toThrow();
	expect(() => set(everything, { kind: 'attribute', entity: 'Everything', name: 'title', key: 'bogus', value: 'x' })).toThrow();
	expect(() => set(everything, { kind: 'attribute', entity: 'Everything', name: 'title', key: 'name', value: 'x' })).toThrow();
});

test('values are escaped as the writer does', () => {
	const text = set(everything, { kind: 'attribute', entity: 'Everything', name: 'title', key: 'defaultValueString', value: 'a"b<c&d\ne' });
	expect(text).toContain('defaultValueString="a&quot;b&lt;c&amp;d&#10;e"');
	expect(plain(open(text)).entities[0].attributes[0].attrs.defaultValueString).toBe('a"b<c&d\ne');
});

test('entity codegen, module and class', () => {
	const none = set(simple, { kind: 'entity', entity: 'Author', key: 'codeGenerationType', value: 'none' });
	expect(none).toContain('<entity name="Author" representedClassName="Author" syncable="YES">');
	expect(set(none, { kind: 'entity', entity: 'Author', key: 'codeGenerationType', value: 'class' })).toBe(simple);
	expect(set(simple, { kind: 'entity', entity: 'Author', key: 'module', value: '.' })).toContain('representedClassName=".Author"');
	expect(set(simple, { kind: 'entity', entity: 'Author', key: 'module', value: 'Core' })).toContain('representedClassName="Core.Author"');
	expect(set(simple, { kind: 'entity', entity: 'Author', key: 'representedClassName', value: 'Writer' })).toContain('representedClassName="Writer"');
	expect(() => set(simple, { kind: 'entity', entity: 'Author', key: 'representedClassName', value: 'a b' })).toThrow();
});

test('a parent cannot loop', () => {
	expect(() => set(inherit, { kind: 'entity', entity: 'Animal', key: 'parentEntity', value: 'Dog' })).toThrow(/loop/);
	expect(set(inherit, { kind: 'entity', entity: 'Cat', key: 'parentEntity', value: '' })).not.toContain('<entity name="Cat" representedClassName="Cat" parentEntity');
});

test('a relationship type is to-one or to-many with its bounds', () => {
	const many = set(simple, { kind: 'relationship', entity: 'Book', name: 'author', key: 'toMany', value: 'toMany' });
	expect(many).toContain('<relationship name="author" optional="YES" toMany="YES" deletionRule="Nullify"');
	expect(many).not.toContain('name="author" optional="YES" maxCount');
	const one = set(simple, { kind: 'relationship', entity: 'Author', name: 'books', key: 'toMany', value: 'toOne' });
	expect(one).toContain('<relationship name="books" optional="YES" maxCount="1" deletionRule="Cascade"');
	expect(() => set(everything, { kind: 'relationship', entity: 'Everything', name: 'children', key: 'minCount', value: '9' })).toThrow(/above/);
	expect(() => set(simple, { kind: 'relationship', entity: 'Book', name: 'author', key: 'minCount', value: '1' })).toThrow();
});

test('the destination drops the inverse on both sides, a new inverse is set on both', () => {
	const moved = set(simple, { kind: 'relationship', entity: 'Book', name: 'author', key: 'destinationEntity', value: 'Book' });
	const model = plain(open(moved));
	const author = model.entities.find((item: any) => item.name === 'Author').relationships[0];
	expect(author.attrs.inverseName).toBeUndefined();
	expect(model.entities.find((item: any) => item.name === 'Book').relationships[0].attrs.inverseName).toBeUndefined();
	const text = run(simple, parsed => ops.setField(parsed, { kind: 'relationship', entity: 'Book', name: 'author', key: 'inverse', value: '' }));
	expect(text).not.toContain('inverseName');
	const again = set(text, { kind: 'relationship', entity: 'Book', name: 'author', key: 'inverse', value: 'books' });
	expect(again).toBe(simple);
});

test('adding a relationship with an inverse writes both sides', () => {
	const text = run(simple, parsed => ops.addProperty(parsed, { kind: 'relationship', entity: 'Author', name: 'rival', destination: 'Author', inverse: 'rivalOf' }));
	const model = plain(open(text));
	const author = model.entities[0];
	expect(author.relationships.map((item: any) => item.name)).toEqual(['books', 'rival', 'rivalOf']);
});

test('adding and removing properties and entities', () => {
	const added = run(simple, parsed => ops.addProperty(parsed, { kind: 'attribute', entity: 'Author', name: 'age2', type: 'Double' }));
	expect(added).toContain('        <attribute name="age2" optional="YES" attributeType="Double" usesScalarValueType="YES"/>\n        <relationship name="books"');
	expect(run(added, parsed => ops.removeProperty(parsed, { kind: 'attribute', entity: 'Author', name: 'age2' }))).toBe(simple);
	expect(() => run(simple, parsed => ops.addProperty(parsed, { kind: 'attribute', entity: 'Author', name: 'books' }))).toThrow(/already/);
	const entity = run(simple, parsed => ops.addEntity(parsed, { name: 'Shelf', x: 10, y: 20 }));
	expect(entity).toContain('<entity name="Shelf" representedClassName="Shelf" syncable="YES" codeGenerationType="class"/>');
	expect(entity).toContain('<element name="Shelf" positionX="10" positionY="20" width="128" height="44"/>');
	expect(run(entity, parsed => ops.removeEntity(parsed, { name: 'Shelf' }))).toBe(simple);
	const gone = run(simple, parsed => ops.removeEntity(parsed, { name: 'Book' }));
	expect(plain(open(gone)).entities.length).toBe(1);
	expect(plain(open(gone)).entities[0].relationships).toEqual([]);
});

test('an entity added to a model without an elements section gets one', () => {
	const bare = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<model type="com.apple.IDECoreDataModeler.DataModel" documentVersion="1.0" lastSavedToolsVersion="1" systemVersion="1" minimumToolsVersion="Automatic" sourceLanguage="Swift" userDefinedModelVersionIdentifier="">\n</model>';
	const text = run(bare, parsed => ops.addEntity(parsed, { name: 'A', x: 1, y: 2 }));
	expect(text).toBe('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<model type="com.apple.IDECoreDataModeler.DataModel" documentVersion="1.0" lastSavedToolsVersion="1" systemVersion="1" minimumToolsVersion="Automatic" sourceLanguage="Swift" userDefinedModelVersionIdentifier="">\n    <entity name="A" representedClassName="A" syncable="YES" codeGenerationType="class"/>\n    <elements>\n        <element name="A" positionX="1" positionY="2" width="128" height="44"/>\n    </elements>\n</model>');
});

test('removing a property takes its constraint and index entries with it', () => {
	const text = run(everything, parsed => ops.removeProperty(parsed, { kind: 'attribute', entity: 'Everything', name: 'title' }));
	expect(text).not.toContain('uniquenessConstraint');
	expect(text).not.toContain('fetchIndex');
	const removed = run(inherit, parsed => ops.removeProperty(parsed, { kind: 'attribute', entity: 'Animal', name: 'name' }));
	expect(removed).not.toContain('uniquenessConstraint');
});

test('user info, constraints, indexes, requests and configurations', () => {
	const info = run(simple, parsed => ops.setUserInfo(parsed, { target: { kind: 'entity', entity: 'Author' }, entries: [['k', 'v&']] }));
	expect(info).toContain('<userInfo>\n            <entry key="k" value="v&amp;"/>\n        </userInfo>\n    </entity>');
	expect(run(info, parsed => ops.setUserInfo(parsed, { target: { kind: 'entity', entity: 'Author' }, entries: [] }))).toBe(simple);
	const constraint = run(simple, parsed => ops.setConstraints(parsed, { entity: 'Author', groups: [['name']] }));
	expect(constraint).toContain('<uniquenessConstraints>\n            <uniquenessConstraint>\n                <constraint value="name"/>');
	expect(() => run(simple, parsed => ops.setConstraints(parsed, { entity: 'Author', groups: [['nope']] }))).toThrow();
	expect(run(constraint, parsed => ops.setConstraints(parsed, { entity: 'Author', groups: [] }))).toBe(simple);
	const index = run(simple, parsed => ops.setIndexes(parsed, { entity: 'Book', indexes: [{ name: 'byTitle', elements: [{ property: 'title', type: 'Binary', order: 'ascending' }] }] }));
	expect(plain(open(index)).entities[1].indexes[0].name).toBe('byTitle');
	const request = run(simple, parsed => ops.addFetchRequest(parsed, { name: 'All', entity: 'Book' }));
	expect(request).toContain('    <fetchRequest name="All" entity="Book"/>\n    <elements>');
	expect(run(request, parsed => ops.removeFetchRequest(parsed, { name: 'All' }))).toBe(simple);
	const configured = run(simple, parsed => ops.setConfigurations(parsed, { configurations: [{ name: 'Local', members: ['Book'] }] }));
	expect(configured).toContain('<configuration name="Local">\n        <memberEntity name="Book"/>\n    </configuration>\n    <elements>');
	expect(run(configured, parsed => ops.setConfigurations(parsed, { configurations: [] }))).toBe(simple);
	const edited = run(inherit, parsed => ops.setConfigurations(parsed, { configurations: [{ name: 'Pets', members: ['Animal'] }] }));
	expect(plain(open(edited)).configurations).toEqual([{ name: 'Pets', members: ['Animal'] }]);
});

test('moving an entity writes only its element', () => {
	const text = run(simple, parsed => ops.move(parsed, { name: 'Book', x: 300.6, y: -4 }));
	expect(text).toBe(simple.replace('positionX="135" positionY="-18"', 'positionX="301" positionY="-4"'));
	expect(() => run(simple, parsed => ops.move(parsed, { name: 'Book', x: NaN, y: 0 }))).toThrow();
});

test('renaming an entity updates every reference and offers the renaming identifier', () => {
	const renamed = run(simple, parsed => renameEntity(parsed, { name: 'Author', to: 'Writer', renamingId: true }));
	expect(renamed).toContain('<entity name="Writer" representedClassName="Writer" syncable="YES" codeGenerationType="class" renamingIdentifier="Author">');
	expect(renamed).toContain('destinationEntity="Writer" inverseName="books" inverseEntity="Writer"');
	expect(renamed).toContain('<element name="Writer"');
	expect(renamed).not.toContain('Entity="Author"');
	const plainRename = run(inherit, parsed => renameEntity(parsed, { name: 'Animal', to: 'Beast', renamingId: false }));
	expect(plainRename).toContain('parentEntity="Beast"');
	expect(plainRename).toContain('<memberEntity name="Beast"/>');
	expect(() => run(simple, parsed => renameEntity(parsed, { name: 'Author', to: 'Book', renamingId: false }))).toThrow(/already/);
});

test('renaming a property updates inverses, constraints, indexes and expressions', () => {
	const renamed = run(simple, parsed => renameProperty(parsed, { kind: 'relationship', entity: 'Author', name: 'books', to: 'titles', renamingId: true }));
	expect(renamed).toContain('<relationship name="titles" optional="YES" toMany="YES" deletionRule="Cascade" destinationEntity="Book" inverseName="author" inverseEntity="Book" renamingIdentifier="books"/>');
	expect(renamed).toContain('inverseName="titles" inverseEntity="Author"');
	const attribute = run(everything, parsed => renameProperty(parsed, { kind: 'attribute', entity: 'Everything', name: 'title', to: 'heading', renamingId: false }));
	expect(attribute).toContain('<constraint value="heading"/>');
	expect(attribute).toContain('property="heading"');
	expect(attribute).toContain('derivationExpression="uppercase:(heading)"');
	expect(attribute).toContain('coreSpotlightDisplayNameExpression="heading"');
	const inherited = run(inherit, parsed => renameProperty(parsed, { kind: 'attribute', entity: 'Animal', name: 'name', to: 'label', renamingId: false }));
	expect(inherited).toContain('<constraint value="label"/>');
	const notes = renameProperty(open(everything), { kind: 'attribute', entity: 'Leaf', name: 'name', to: 'label', renamingId: false }).notes;
	expect(notes.length).toBe(2);
});

test('composites and the fetched property request', () => {
	const added = run(simple, parsed => ops.addComposite(parsed, { name: 'Address' }));
	expect(added).toContain('<composite name="Address">\n        <attribute name="value" optional="YES" attributeType="String"/>\n    </composite>');
	const entity = set(everything, { kind: 'fetchedProperty', entity: 'Everything', name: 'nearby', key: 'predicateString', value: 'x == 1' });
	expect(entity).toContain('predicateString="x == 1"');
	const attr = run(added, parsed => ops.addProperty(parsed, { kind: 'attribute', composite: 'Address', name: 'city', type: 'String' }));
	expect(attr).toContain('<attribute name="city" optional="YES" attributeType="String"/>');
});

test('describe lines survive edits', () => {
	const text = run(simple, parsed => ops.addEntity(parsed, { name: 'Shelf' }));
	expect(describe(plain(open(text)))).toContain('entity Shelf class=Shelf');
});
