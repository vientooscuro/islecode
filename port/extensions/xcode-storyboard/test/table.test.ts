import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { inspect } from '../lib/inspect.js';
import { openDocument, brokenConnections } from '../lib/model.js';
import { setField } from '../lib/props.js';
import { addObject, changeTableMode, deleteObject, kindsFor, reorder, tableModes } from '../lib/structure.js';
import { applyEdits, attr, child } from '../lib/xml.js';

const story = readFileSync(join(import.meta.dir, 'fixtures/Main.storyboard'), 'utf8');
const table = 'Tbl-01-jkl';
const controller = 'Det-a1-vc2';
const first = 'Cel-01-pqr';
const mode = (text: string, next: string) => applyEdits(text, changeTableMode(openDocument(text), table, next).edits);
const add = (text: string, id: string, kind: string) => {
	const result = addObject(openDocument(text), id, kind);
	return { id: result.id, text: applyEdits(text, result.edits) };
};
const edit = (text: string, id: string, field: string, value: string) => {
	const doc = openDocument(text);
	return applyEdits(text, setField(doc, doc.objects.get(id), field, value));
};

test('changing table content keeps row ids, unknown XML, string whitespace and references', () => {
	const metadata = '<future xml:space="preserve">\n                                <key value="original"/>\n                            </future>';
	const source = story.replace('<prototypes>', '<prototypes>\n                            <!--First-->')
		.replace('</tableViewCell>', metadata + '</tableViewCell>')
		.replace('text="Title"', 'private="kept"')
		.replace('id="Cl1-01-mno">', 'id="Cl1-01-mno"><string key="text">First\n  second\nthird</string>')
		.replaceAll('\n', '\r\n');
	const text = mode(source, 'static');
	const doc = openDocument(text);
	expect(tableModes(doc, table)).toEqual({ current: 'static', modes: ['prototypes', 'static'] });
	expect(kindsFor(doc, controller)).toContain('tableViewSection');
	expect(kindsFor(doc, table)).not.toContain('tableViewCell');
	const section = doc.objects.get(first).parent;
	expect(section.tag).toBe('tableViewSection');
	expect(section.kind).toBe('object');
	expect(section.parent.id).toBe(table);
	expect(kindsFor(doc, section.id)).toEqual(['tableViewCell']);
	expect(doc.objects.get('Cl1-01-mno').parent.parent.id).toBe(first);
	expect(text).toContain('private="kept"');
	expect(text).toContain(metadata.replaceAll('\n', '\r\n'));
	expect(text).toContain('<!--First-->');
	expect(text).toContain('First\r\n  second\r\nthird');
	expect(text.replaceAll('\r\n', '')).not.toContain('\n');
	expect(brokenConnections(doc)).toEqual([]);
	expect(changeTableMode(doc, table, 'static')).toEqual({ edits: [], id: table });
	expect(mode(text, 'prototypes')).toBe(source);
});

test('new table sections and static rows are editable and can be reordered and removed', () => {
	const base = mode(story, 'static');
	const added = add(base, table, 'tableViewSection');
	const row = add(added.text, added.id, 'tableViewCell');
	const next = add(row.text, added.id, 'tableViewCell');
	const label = add(next.text, row.id, 'label');
	const header = edit(label.text, added.id, 'headerTitle', 'A & B');
	const footer = edit(header, added.id, 'footerTitle', 'Last');
	let doc = openDocument(footer);
	expect(Object.fromEntries(inspect(doc, added.id)!.sections[0].fields.map(field => [field.id, field.value]))).toEqual({
		rowCount: 2, headerTitle: 'A & B', footerTitle: 'Last',
	});
	expect(doc.objects.get(label.id).parent.parent.id).toBe(row.id);
	expect(attr(doc.objects.get(row.id).el, 'reuseIdentifier')).toBeUndefined();
	expect(attr(child(doc.objects.get(row.id).el, 'rect'), 'width')).toBe('393');
	const reversed = applyEdits(footer, reorder(doc, next.id, 'backward'));
	doc = openDocument(reversed);
	expect(doc.objects.get(added.id).children.map(entry => entry.id)).toEqual([next.id, row.id]);
	const moved = applyEdits(reversed, reorder(doc, added.id, 'back'));
	doc = openDocument(moved);
	expect(doc.objects.get(table).children[0].id).toBe(added.id);
	const outlet = `<connections><outlet property="detail" destination="${label.id}" id="Sec-05-xyz"/></connections>`;
	const connected = moved.replace('</tableViewController>', outlet + '</tableViewController>');
	const removed = applyEdits(connected, deleteObject(openDocument(connected), added.id));
	doc = openDocument(removed);
	expect(doc.objects.has(label.id)).toBe(false);
	expect(doc.objects.has(first)).toBe(true);
	expect(doc.connections.has('Sec-05-xyz')).toBe(false);
	expect(brokenConnections(doc)).toEqual([]);
});

test('prototype conversion preserves row order and assigns only missing reuse identifiers', () => {
	const base = mode(story, 'static');
	const section = add(base, controller, 'tableViewSection');
	const row = add(section.text, section.id, 'tableViewCell');
	const last = add(row.text, section.id, 'tableViewCell');
	const named = edit(last.text, last.id, 'reuseIdentifier', 'Cell2');
	const prototype = mode(named, 'prototypes');
	const doc = openDocument(prototype);
	const cells = doc.objects.get(table).children;
	expect(cells.map(entry => entry.id)).toEqual([first, row.id, last.id]);
	expect(cells.map(entry => attr(entry.el, 'reuseIdentifier'))).toEqual(['Cell', 'Cell3', 'Cell2']);
	const moved = applyEdits(prototype, reorder(doc, last.id, 'back'));
	expect(openDocument(moved).objects.get(table).children.map(entry => entry.id)).toEqual([last.id, first, row.id]);
	expect(doc.objects.has(section.id)).toBe(false);
	expect(brokenConnections(doc)).toEqual([]);
	expect(edit(named, last.id, 'reuseIdentifier', '')).not.toContain('reuseIdentifier="Cell2"');
});

test('the host never discards section metadata or leaves an outlet to repeating content', () => {
	const base = mode(story, 'static');
	const section = openDocument(base).objects.get(first).parent.id;
	const row = add(base, section, 'tableViewCell');
	const blocked = [
		edit(base, section, 'headerTitle', 'Heading'),
		edit(base, section, 'userLabel', 'Label'),
		edit(row.text, row.id, 'reuseIdentifier', 'Cell'),
		base.replace('<sections>', '<sections future="keep">'),
		base.replace('<cells>', '<future/><cells>'),
		base.replace('reuseIdentifier="Cell"', '').replace('</tableViewCell>', '<string key="reuseIdentifier">Saved</string></tableViewCell>'),
		base.replace('</tableViewController>', '<connections><outlet property="title" destination="Cl1-01-mno" id="Ref-01-xyz"/></connections></tableViewController>'),
		base.replace('</tableViewController>', `<connections><outlet property="section" destination="${section}" id="Ref-02-xyz"/></connections></tableViewController>`),
	];
	for (const text of blocked) {
		const state = tableModes(openDocument(text), table);
		expect(state?.modes).toEqual(['static']);
		expect(state?.reason).toBeTruthy();
		expect(() => mode(text, 'prototypes')).toThrow();
	}
	const unknown = base.replace('</tableViewController>', `<future externalReference="${section}"/></tableViewController>`);
	expect(() => mode(unknown, 'prototypes')).toThrow();
});

test('static rows are limited to the root table of a storyboard table controller', () => {
	const embedded = add(story, 'Hvw-01-abc', 'tableView');
	const collection = add(story, 'Hvw-01-abc', 'collectionView');
	for (const { text, id } of [embedded, collection, { text: story, id: controller }, { text: story, id: 'missing' },
		{ text: story.replace('.Storyboard.XIB', '.XIB'), id: table }, { text: story.replace('<document ', '<document launchScreen="YES" '), id: table }]) {
		const doc = openDocument(text);
		expect(tableModes(doc, id)).toBeUndefined();
		expect(() => changeTableMode(doc, id, 'static')).toThrow();
		expect(() => addObject(doc, id, 'tableViewSection')).toThrow();
	}
	for (const text of [story.replace('<prototypes>', '<prototypes/><prototypes>'), story.replace('<prototypes>', '<sections/><prototypes>'),
		story.replace('<prototypes>', '<prototypes><future/>'), story.replace('dataMode="prototypes"', 'dataMode="dynamic"')]) {
		expect(() => mode(text, 'static')).toThrow();
		expect(() => add(text, table, 'tableViewCell')).toThrow();
	}
	expect(() => mode(story, 'dynamic')).toThrow();
	const empty = story.replace(/<prototypes>[\s\S]*?<\/prototypes>/, '');
	const section = openDocument(mode(empty, 'static')).objects.get(table).children[0];
	expect(section.tag).toBe('tableViewSection');
	expect(section.children).toEqual([]);
	const firstRow = add(empty.replace('dataMode="prototypes"', ''), table, 'tableViewCell');
	expect(attr(openDocument(firstRow.text).objects.get(table).el, 'dataMode')).toBe('prototypes');
});
