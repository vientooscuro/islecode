import { afterAll, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setConstraint } from '../lib/edit.js';
import { capture } from '../lib/exec.js';
import { readReport } from '../lib/ibtool.js';
import { inspect } from '../lib/inspect.js';
import { openDocument } from '../lib/model.js';
import { setField } from '../lib/props.js';
import { addConstraint, addObject } from '../lib/structure.js';
import { newStoryboard, newXib } from '../lib/templates.js';
import { applyEdits, attr } from '../lib/xml.js';
import { hasIbtool, scratch, warmUp } from './helpers';

warmUp();
const work = scratch();
afterAll(() => work.remove());

function edit(text: string, id: string, values: Record<string, unknown>) {
	for (const [field, value] of Object.entries(values)) {
		const doc = openDocument(text);
		text = applyEdits(text, setField(doc, doc.objects.get(id), field, value));
	}
	return text;
}

async function reopen(ext: 'storyboard' | 'xib', text: string) {
	const file = work.write('Layout.' + ext, text);
	const written = join(work.dir, 'Saved.' + ext);
	const compiled = join(work.dir, ext === 'storyboard' ? 'Layout.storyboardc' : 'Layout.nib');
	const result = await capture('xcrun', ['ibtool', '--errors', '--warnings', '--notices', '--write', written, '--compile', compiled, file]);
	expect(result.code, result.stdout + result.stderr).toBe(0);
	expect(existsSync(compiled)).toBeTrue();
	expect(readReport(result.stdout)).toEqual({ issues: [] });
	return openDocument(readFileSync(written, 'utf8'));
}

test.skipIf(!hasIbtool)('ibtool retains a Safe Area and Keyboard pin, undocked tracking and one intrinsic dimension', async () => {
	const original = openDocument(newStoryboard());
	const root = original.scenes[0].controller.children.find((kid: any) => kid.tag === 'view').id;
	const label = addObject(original, root, 'label');
	let text = applyEdits(original.text, label.edits).replace(/<viewLayoutGuide key="safeArea" id="[^"]+"\/>/, '');
	text = edit(text, root, { useSafeAreaLayoutGuide: true, useKeyboardLayoutGuide: true });
	const keyboard = inspect(openDocument(text), label.id).size.guides[0].id;
	text = edit(text, keyboard, { followsUndockedKeyboard: true });
	const leading = addConstraint(openDocument(text), { kind: 'pin', view: label.id, to: 'safeArea', edge: 'leading', constant: 8 });
	text = applyEdits(text, leading.edits);
	const bottom = addConstraint(openDocument(text), { kind: 'pin', view: label.id, to: keyboard, edge: 'bottom', constant: 12 });
	text = edit(applyEdits(text, bottom.edits), label.id, {
		intrinsicSize: 'placeholder', placeholderIntrinsicWidth: 142.5, hasIntrinsicHeight: false, verifyAmbiguity: 'ignoreSizes',
	});
	const doc = await reopen('storyboard', text);
	expect(attr(doc.objects.get(doc.constraints.get(leading.id).second).el, 'key')).toBe('safeArea');
	expect(doc.constraints.get(bottom.id)).toMatchObject({ first: keyboard, firstAttribute: 'top', second: label.id, secondAttribute: 'bottom', constant: 12 });
	expect(attr(doc.objects.get(keyboard).el, 'followsUndockedKeyboard')).toBe('YES');
	const el = doc.objects.get(label.id).el;
	expect(attr(el, 'placeholderIntrinsicWidth')).toBe('142.5');
	expect(attr(el, 'placeholderIntrinsicHeight')).toBe('infinite');
	expect(attr(el, 'verifyAmbiguity')).toBe('ignoreSizes');
}, 30000);

test.skipIf(!hasIbtool)('ibtool reopens a XIB with content pinned on four sides and width tied to the frame guide', async () => {
	const original = openDocument(newXib().replace('<view ', '<scrollView ').replace('</view>', '</scrollView>'));
	const scroll = original.topLevel.find((entry: any) => entry.tag === 'scrollView').id;
	const item = addObject(original, scroll, 'view');
	let text = edit(applyEdits(original.text, item.edits), scroll, { useSafeAreaLayoutGuide: false, useScrollViewLayoutGuides: true });
	const [content, frame] = inspect(openDocument(text), item.id).size.guides;
	for (const edge of ['top', 'leading', 'bottom', 'trailing']) {
		text = applyEdits(text, addConstraint(openDocument(text), { kind: 'pin', view: item.id, to: content.id, edge }).edits);
	}
	text = applyEdits(text, addConstraint(openDocument(text), { kind: 'size', view: item.id, attribute: 'height', constant: 280 }).edits);
	const width = addConstraint(openDocument(text), { kind: 'equal', views: [item.id, scroll], attribute: 'width' });
	text = applyEdits(text, width.edits);
	text = applyEdits(text, setConstraint(openDocument(text), width.id, 'secondItem', frame.id));
	const doc = await reopen('xib', edit(text, item.id, { verifyAmbiguity: 'off' }));
	expect(inspect(doc, item.id).size.safeArea).toBeFalse();
	expect(attr(doc.objects.get(item.id).el, 'verifyAmbiguity')).toBe('off');
	expect(doc.constraints.get(width.id)).toMatchObject({ first: item.id, second: frame.id, secondAttribute: 'width' });
	expect(inspect(doc, content.id).size.referencing).toHaveLength(4);
	expect(inspect(doc, item.id).size.guides).toEqual([content, frame]);
}, 30000);
