import { expect, test } from 'bun:test';
import { inspect } from '../lib/inspect.js';
import { brokenConnections, openDocument } from '../lib/model.js';
import { setField } from '../lib/props.js';
import { addObject, addScene, deleteObject, kindsFor, moveTo } from '../lib/structure.js';
import { applyEdits, attr, child } from '../lib/xml.js';
import { newStoryboard } from '../lib/templates.js';

const initial = openDocument(newStoryboard());
const scene = addScene(initial, 'collectionViewController');
const source = applyEdits(initial.text, scene.edits);
const grid = openDocument(source).objects.get(scene.id)!.children.find(item => item.tag === 'collectionView')!;
const cell = grid.children.find(item => item.tag === 'collectionViewCell')!.id;
const content = 'collectionViewCellContentView';
const item = (text: string, id = cell) => openDocument(text).objects.get(id)!;
const modern = (text: string) => child(item(text).el, content);
const field = (text: string, key: string, id = cell) => inspect(openDocument(text), id)!.sections.flatMap(s => s.fields).find(f => f.id === key);
function edit(text: string, key: string, value: unknown, id = cell) {
	const doc = openDocument(text);
	return applyEdits(text, setField(doc, doc.objects.get(id)!, key, value));
}

test('an automatic collection cell uses its identified content view and cannot delete it', () => {
	const old = child(item(source).el, 'view')!;
	const raw = source.slice(old.s, old.e);
	const original = source.replace(raw, raw.replace('<view ', '<collectionViewCellContentView id="Ccv-01-abc" ')
		.replace('</view>', '</collectionViewCellContentView>'));
	const id = 'Ccv-01-abc';
	const doc = openDocument(original);
	expect(field(original, 'customSizeMode')?.value).toBe('automatic');
	expect(inspect(doc, id)).toMatchObject({ cls: 'UIView', kind: 'view', title: 'Content View' });
	expect(field(original, 'usesContentView')).toBeUndefined();
	expect(kindsFor(doc, cell)).toContain('label');
	expect(kindsFor(doc, id)).toContain('label');
	expect(kindsFor(doc, id)).not.toContain('containerView');
	expect(() => deleteObject(doc, id)).toThrow(/content view/i);
	const first = addObject(doc, cell, 'label');
	const next = openDocument(applyEdits(original, first.edits));
	expect(next.objects.get(first.id)?.parent.id).toBe(id);
	const second = addObject(next, id, 'button');
	const text = applyEdits(next.text, second.edits);
	expect(item(text, second.id).parent.id).toBe(id);
	expect(field(edit(text, 'alpha', 0.7, id), 'alpha', id)?.value).toBe(0.7);
	expect(brokenConnections(openDocument(text))).toEqual([]);
});

test('automatic, custom and default map to three different archives and preserve existing subviews', () => {
	const view = addObject(openDocument(source), cell, 'label');
	const legacy = applyEdits(source, view.edits);
	const automatic = edit(legacy, 'customSizeMode', 'automatic');
	const id = attr(modern(automatic), 'id')!;
	expect(id).toBeTruthy();
	expect(item(automatic, view.id).parent.id).toBe(id);
	expect(edit(automatic, 'customSizeMode', 'automatic')).toBe(automatic);
	expect(() => edit(automatic, 'usesContentView', false)).toThrow();
	expect(() => edit(automatic, 'customSizeMode', '')).toThrow();
	const custom = edit(automatic, 'customSizeMode', 'custom');
	expect(field(custom, 'customSizeWidth')?.value).toBe(80);
	expect(field(custom, 'usesContentView')?.value).toBe(true);
	expect(attr(modern(custom), 'id')).toBe(id);
	const sized = edit(custom, 'customSizeWidth', 145);
	const anonymous = edit(sized, 'usesContentView', false);
	expect(field(anonymous, 'customSizeWidth')?.value).toBe(145);
	expect(field(anonymous, 'customSizeMode')?.value).toBe('custom');
	expect(field(anonymous, 'usesContentView')?.value).toBe(false);
	expect(item(anonymous, view.id).parent.id).toBe(cell);
	expect(openDocument(anonymous).objects.has(id)).toBe(false);
	const back = edit(anonymous, 'usesContentView', true);
	expect(field(back, 'customSizeWidth')?.value).toBe(145);
	expect(item(back, view.id).parent.id).toBe(attr(modern(back), 'id'));
	const reset = edit(back, 'customSizeMode', 'default');
	expect(reset).toBe(legacy);
	const resized = edit(anonymous, 'customSizeMode', 'automatic');
	expect(child(item(resized).el, 'size')).toBeUndefined();
	expect(field(resized, 'customSizeMode')?.value).toBe('automatic');
	expect(openDocument(resized).duplicates).toBeUndefined();
});

test('the content view ID cannot disappear while referenced or carrying metadata that legacy cells cannot store', () => {
	const automatic = edit(source, 'customSizeMode', 'automatic');
	const id = attr(modern(automatic), 'id')!;
	const outlet = `<connections><outlet property="itemContent" destination="${id}" id="Out-11-xyz"/></connections>`;
	const linked = automatic.replace('</collectionViewController>', outlet + '</collectionViewController>');
	expect(() => edit(linked, 'customSizeMode', 'default')).toThrow(/referenced/i);
	const custom = edit(linked, 'customSizeMode', 'custom');
	expect(attr(modern(custom), 'id')).toBe(id);
	expect(brokenConnections(openDocument(custom))).toEqual([]);
	expect(() => edit(custom, 'usesContentView', false)).toThrow(/referenced/i);
	for (const text of [
		edit(automatic, 'userLabel', 'Card', id),
		edit(automatic, 'customClass', 'CardView', id),
		edit(automatic, 'backgroundColor', { kind: 'system', name: 'systemBlueColor' }, id),
		edit(automatic, 'useSafeAreaLayoutGuide', true, id),
		automatic.replace('</collectionViewCellContentView>', '<constraints><constraint firstAttribute="height" constant="100" id="Cst-44-xyz"/></constraints></collectionViewCellContentView>'),
	]) {
		expect(() => edit(text, 'customSizeMode', 'default')).toThrow(/content view/i);
		expect(edit(edit(text, 'customSizeMode', 'custom'), 'customSizeMode', 'automatic')).toBe(text);
	}
});

test('mixed and referenced collection cell archives cannot silently redirect edits or insertions', () => {
	const old = child(item(source).el, 'view')!;
	const raw = source.slice(old.s, old.e);
	const auto = edit(source, 'customSizeMode', 'automatic');
	const id = attr(modern(auto), 'id')!;
	for (const text of [
		source.replace(raw, ''), source.replace(raw, raw + raw), source.replace(raw, raw.replace('key=', 'ref="other" key=')),
		source.replace(raw, '<reference key="contentView" ref="other"/>'),
		auto.replace(` id="${id}"`, ''), auto.replace(` id="${id}"`, ` id="${cell}"`),
		auto.replace('</collectionViewController>', `<connections><outlet property="item" id="${id}" destination="${grid.id}"/></connections></collectionViewController>`),
	]) {
		expect(field(text, 'customSizeMode')).toBeUndefined();
		expect(() => edit(text, 'customSizeMode', 'custom')).toThrow();
		expect(() => addObject(openDocument(text), cell, 'label')).toThrow();
	}
	const aliased = source.replace(raw, raw.replace('key="contentView"', 'key="contentView" id="Bad-22-Cvw"'));
	expect(() => addObject(openDocument(aliased), 'Bad-22-Cvw', 'label')).toThrow();
	expect(() => deleteObject(openDocument(aliased), 'Bad-22-Cvw')).toThrow();
	const duplicate = auto.replace('</collectionViewCell>', '<size key="customSize" height="12" width="14"/><size key="customSize" height="20" width="22"/></collectionViewCell>');
	expect(() => edit(duplicate, 'customSizeWidth', 50)).toThrow();
	expect(() => edit(duplicate, 'customSizeMode', 'automatic')).toThrow();
	const tagged = edit(auto, 'customSizeMode', 'custom').replace('key="customSize"', 'key="customSize" future="yes"');
	expect(() => edit(tagged, 'customSizeMode', 'automatic')).toThrow();
});

test('moving between legacy and identified cells keeps subview IDs and appearance', () => {
	const other = addObject(openDocument(source), grid.id, 'collectionViewCell');
	const text = edit(applyEdits(source, other.edits), 'customSizeMode', 'automatic');
	const view = addObject(openDocument(text), other.id, 'imageView');
	const doc = openDocument(edit(applyEdits(text, view.edits), 'alpha', 0.4, view.id));
	const moved = openDocument(applyEdits(doc.text, moveTo(doc, view.id, cell)));
	expect(moved.objects.get(view.id)?.parent.id).toBe(attr(modern(text), 'id'));
	const back = openDocument(applyEdits(moved.text, moveTo(moved, view.id, other.id)));
	expect(back.objects.get(view.id)?.parent.id).toBe(other.id);
	expect(attr(back.objects.get(view.id)!.el, 'alpha')).toBe('0.4');
	expect(back.duplicates).toBeUndefined();
});
