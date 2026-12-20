import { expect, test } from 'bun:test';
import { inspect } from '../lib/inspect.js';
import { openDocument } from '../lib/model.js';
import { setField } from '../lib/props.js';
import { addObject } from '../lib/structure.js';
import { newStoryboard } from '../lib/templates.js';
import { applyEdits, attr } from '../lib/xml.js';

function sample(tag: 'tableView' | 'collectionView') {
	const source = newStoryboard();
	const doc = openDocument(source);
	const { edits, id } = addObject(doc, doc.initialViewController!, tag);
	const text = applyEdits(source, edits);
	const list = openDocument(text).objects.get(id)!;
	return { text, id, layout: list.children.find(k => k.tag === 'collectionViewFlowLayout')?.id };
}

function edit(text: string, id: string, field: string, value: unknown) {
	const doc = openDocument(text);
	return applyEdits(text, setField(doc, doc.objects.get(id)!, field, value));
}
const field = (text: string, id: string, key: string) => inspect(openDocument(text), id)!.sections.flatMap(s => s.fields).find(f => f.id === key);
const find = (text: string, id: string) => openDocument(text).objects.get(id)!;

test('the safe area switch belongs to the table, independently of view layout margins', () => {
	const { text, id } = sample('tableView');
	expect(field(text, id, 'contentViewInsetsToSafeArea')).toMatchObject({ type: 'bool', value: true });
	const changed = edit(text, id, 'contentViewInsetsToSafeArea', false);
	expect(field(changed, id, 'contentViewInsetsToSafeArea')?.value).toBe(false);
	expect(attr(find(changed, id).el, 'contentViewInsetsToSafeArea')).toBe('NO');
	expect(attr(find(changed, id).el, 'insetsLayoutMarginsFromSafeArea')).toBeUndefined();
	expect(field(edit(changed, id, 'contentViewInsetsToSafeArea', true), id, 'contentViewInsetsToSafeArea')?.value).toBe(true);
	expect(() => edit(changed, id, 'contentViewInsetsToSafeArea', 'YES')).toThrow();
});

test('section inset reference is an enum and leaves the flow geometry and reusable items intact', () => {
	const { text, layout } = sample('collectionView');
	const source = edit(text, layout, 'sectionInset', { top: 3, leading: 5, bottom: 7, trailing: 9 });
	const initial = field(source, layout, 'sectionInsetReference');
	expect(initial?.values).toEqual(['contentInset', 'safeArea', 'layoutMargins']);
	expect(initial?.value).toBe('contentInset');
	const next = edit(source, layout, 'sectionInsetReference', 'safeArea');
	expect(field(next, layout, 'sectionInset')?.value).toEqual(field(source, layout, 'sectionInset')?.value);
	expect(field(next, layout, 'sectionInsetReference')?.value).toBe('safeArea');
	expect(next).toBe(source.replace(`id="${layout}"`, `sectionInsetReference="safeArea" id="${layout}"`));
	expect(() => edit(next, layout, 'sectionInsetReference', 'unknown')).toThrow();
});
