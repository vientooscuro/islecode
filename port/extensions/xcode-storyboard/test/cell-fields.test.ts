import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { inspect } from '../lib/inspect.js';
import { openDocument } from '../lib/model.js';
import { setField } from '../lib/props.js';
import { addObject, deleteObject, duplicate, embed, moveTo } from '../lib/structure.js';
import { applyEdits, attr } from '../lib/xml.js';

const story = readFileSync(join(import.meta.dir, 'fixtures/Main.storyboard'), 'utf8');
const cell = 'Cel-01-pqr';
const edit = (text: string, key: string, value: unknown, id = cell) => {
	const doc = openDocument(text);
	return applyEdits(text, setField(doc, doc.objects.get(id), key, value));
};
const field = (text: string, key: string, id = cell) => inspect(openDocument(text), id)!.sections.flatMap(s => s.fields).find(f => f.id === key);
const add = (text: string, owner: string, kind: string) => {
	const { edits, id } = addObject(openDocument(text), owner, kind);
	return { text: applyEdits(text, edits), id };
};

test('a built-in style offers only its own missing cell slots and creates them on a nonempty edit', () => {
	expect(field(story, 'cellDetailText')).toBeUndefined();
	expect(field(story, 'cellImageSystemName')?.type).toBe('string');
	const source = story.replace('<subviews>\n                                        <label', '<subviews><!-- keep -->\n                                        <label');
	let text = edit(source, 'style', 'IBUITableViewCellStyleSubtitle');
	expect(field(text, 'cellDetailText')?.type).toBe('text');
	expect(edit(text, 'cellDetailText', '')).toBe(text);
	expect(() => edit(text, 'cellImageSystemName', 'Bad Symbol')).toThrow();
	text = edit(text, 'cellDetailText', 'A & B');
	text = edit(text, 'cellImageSystemName', 'heart.fill');
	expect(text).toContain('<!-- keep -->');
	expect(text).toContain('text="A &amp; B"');
	expect(field(text, 'cellImageSource')?.value).toBe('system');
	expect(field(text, 'cellImage')?.value).toBe('heart.fill');
	expect(field(text, 'cellText')?.value).toBe('Title');
	expect(field(text, 'cellDetailText')?.value).toBe('A & B');
	const result = openDocument(text);
	const row = result.objects.get(cell);
	expect(result.duplicates).toBeUndefined();
	for (const key of ['textLabel', 'detailTextLabel', 'imageView']) {
		const target = result.objects.get(attr(row.el, key));
		expect(target.parent.id).toBe('Ctv-01-stu');
		expect(target.tag).toBe(key === 'imageView' ? 'imageView' : 'label');
	}
	const color = { kind: 'system', name: 'systemRedColor' };
	text = edit(text, 'cellDetailTextColor', color);
	expect(field(text, 'cellDetailTextColor')?.value).toEqual(color);
	expect(edit(text, 'cellDetailText', 'A & B')).toBe(text);
});

test('custom, malformed and ambiguous cells never acquire references through a missing slot', () => {
	const added = add(story, 'Tbl-01-jkl', 'tableViewCell');
	expect(field(added.text, 'cellText', added.id)).toBeUndefined();
	const primary = edit(added.text, 'style', 'IBUITableViewCellStyleDefault', added.id);
	const text = edit(primary, 'cellText', 'Primary', added.id);
	expect(field(text, 'cellText', added.id)?.value).toBe('Primary');
	const value2 = edit(text, 'style', 'IBUITableViewCellStyleValue2', added.id);
	expect(field(value2, 'cellImage', added.id)).toBeUndefined();
	expect(field(value2, 'cellDetailText', added.id)?.type).toBe('text');
	for (const twin of [
		story.replace('textLabel="Cl1-01-mno"', 'textLabel="missing"'),
		story.replace('textLabel="Cl1-01-mno"', 'textLabel="Cl1-01-mno" detailTextLabel="Cl1-01-mno"'),
		story.replace('tableViewCell="Cel-01-pqr"', 'tableViewCell="wrong"'),
		story.replace('</tableViewCell>', '<view key="contentView" id="extra"/></tableViewCell>'),
		story.replace('</tableViewCellContentView>', '<subviews/></tableViewCellContentView>'),
	]) expect(() => edit(twin, 'cellText', 'Changed')).toThrow();
});

test('deleting a built-in subview releases the slot and reparenting cannot leave a dangling cell reference', () => {
	const text = edit(story, 'cellImage', 'Avatar');
	const doc = openDocument(text);
	const id = attr(doc.objects.get(cell).el, 'imageView')!;
	expect(() => moveTo(doc, id, 'Hvw-01-abc')).toThrow(/cell/i);
	expect(() => embed(doc, [id], 'view')).toThrow(/cell/i);
	expect(() => deleteObject(doc, 'Ctv-01-stu')).toThrow(/cell/i);
	const removed = applyEdits(text, deleteObject(doc, id));
	expect(removed).not.toContain(id);
	expect(field(removed, 'cellImage')?.value).toBeUndefined();
	expect(field(removed, 'cellImageSystemName')?.type).toBe('string');
	const next = applyEdits(removed, deleteObject(openDocument(removed), 'Cl1-01-mno'));
	expect(next).not.toContain('Cl1-01-mno');
	expect(field(edit(next, 'cellText', 'Replacement'), 'cellText')?.value).toBe('Replacement');
});

test('a copied table owns a separate pair of cell labels and its image view', () => {
	const table = add(story, 'Hvw-01-abc', 'tableView');
	const added = add(table.text, table.id, 'tableViewCell');
	let text = edit(added.text, 'style', 'IBUITableViewCellStyleValue1', added.id);
	text = edit(text, 'cellText', 'Name', added.id);
	text = edit(text, 'cellDetailText', 'Value', added.id);
	text = edit(text, 'cellImage', 'Logo', added.id);
	const copy = applyEdits(text, duplicate(openDocument(text), table.id));
	const doc = openDocument(copy);
	const original = doc.objects.get(added.id);
	const host = doc.objects.get('Hvw-01-abc').children.find(c => c.tag === 'tableView' && c.id !== table.id);
	const twin = host.children.find(c => c.tag === 'tableViewCell' && attr(c.el, 'reuseIdentifier') === attr(original.el, 'reuseIdentifier'));
	for (const key of ['textLabel', 'detailTextLabel', 'imageView']) {
		const target = attr(twin.el, key);
		expect(target).not.toBe(attr(original.el, key));
		expect(doc.objects.get(target).parent.parent).toBe(twin);
	}
	const edited = edit(copy, 'cellImage', 'Other', twin.id);
	expect(field(edited, 'cellImage', twin.id)?.value).toBe('Other');
	expect(field(edited, 'cellImage', original.id)?.value).toBe('Logo');
});
