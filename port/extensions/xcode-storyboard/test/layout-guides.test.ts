import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { inspect } from '../lib/inspect.js';
import { openDocument } from '../lib/model.js';
import { nameOf } from '../lib/outline.js';
import { setField } from '../lib/props.js';
import { addConstraint, deleteObject, removeConstraint } from '../lib/structure.js';
import { setVariation } from '../lib/variations.js';
import { applyEdits, attr } from '../lib/xml.js';

const main = readFileSync(join(import.meta.dir, 'fixtures/Main.storyboard'), 'utf8');
const base = '<document targetRuntime="iOS.CocoaTouch" useAutolayout="YES" useSafeAreas="YES"><objects>' +
	'<scrollView id="scroll"><rect key="frame" width="320" height="600"/><subviews>' +
	'<view id="child"><rect key="frame" width="40" height="30"/></view></subviews><!-- retain --></scrollView>' +
	'</objects></document>';

function change(source: string, id: string, field: string, value: unknown) {
	const doc = openDocument(source);
	return applyEdits(source, setField(doc, doc.objects.get(id), field, value));
}
const size = (source: string, id: string) => inspect(openDocument(source), id).size;
const value = (source: string, id: string, field: string) => size(source, id).fields.find((item: any) => item.id === field)?.value;

test('only supported views offer guides and Auto Layout design-time fields', () => {
	expect(value(main, 'Hvw-01-abc', 'useSafeAreaLayoutGuide')).toBe(true);
	expect(value(main, 'Hvw-01-abc', 'useKeyboardLayoutGuide')).toBe(false);
	expect(value(main, 'Hvw-01-abc', 'intrinsicSize')).toBeUndefined();
	expect(value(main, 'Btn-01-xyz', 'useSafeAreaLayoutGuide')).toBeUndefined();
	expect(value(main, 'Lb1-01-pqr', 'intrinsicSize')).toBe('default');
	expect(value(base, 'child', 'verifyAmbiguity')).toBeUndefined();
	expect(value(base.replace('useSafeAreas="YES"', ''), 'scroll', 'useSafeAreaLayoutGuide')).toBeUndefined();
	expect(() => change(base.replace('useAutolayout="YES"', ''), 'scroll', 'useKeyboardLayoutGuide', true)).toThrow();
	expect(() => change(base.replace('iOS.', 'tvOS.'), 'scroll', 'useKeyboardLayoutGuide', true)).toThrow();
	for (const tag of ['textView', 'tableView', 'collectionView']) {
		const source = base.replaceAll('scrollView', tag);
		expect(value(source, 'scroll', 'useScrollViewLayoutGuides')).toBe(false);
		expect(value(source, 'scroll', 'useKeyboardLayoutGuide')).toBeUndefined();
	}
});

test('keyboard guide has its own identity, movement setting and a bottom-to-top pin', () => {
	const added = change(base, 'scroll', 'useKeyboardLayoutGuide', true);
	const [{ id, key }] = size(added, 'child').guides;
	expect(key).toBe('keyboard');
	expect(inspect(openDocument(added), id)).toMatchObject({ kind: 'guide', name: 'Keyboard Layout Guide' });
	const on = change(added, id, 'followsUndockedKeyboard', true);
	expect(on).toContain('followsUndockedKeyboard="YES"');
	expect(() => change(on, 'scroll', 'useKeyboardLayoutGuide', false)).toThrow(/Undocked/);
	expect(() => deleteObject(openDocument(on), id)).toThrow();
	const pin = { kind: 'pin', view: 'child', edge: 'bottom', to: id, constant: 8 };
	const result = addConstraint(openDocument(on), pin);
	const pinned = applyEdits(on, result.edits);
	const doc = openDocument(pinned);
	expect(doc.constraints.get(result.id)).toMatchObject({ first: id, firstAttribute: 'top', second: 'child', secondAttribute: 'bottom', constant: 8 });
	expect(() => addConstraint(doc, { ...pin, edge: 'leading' })).toThrow();
	expect(() => change(pinned, 'scroll', 'useKeyboardLayoutGuide', false)).toThrow(/referenced|in use/i);
	const unpinned = applyEdits(pinned, removeConstraint(doc, result.id));
	expect(value(unpinned, id, 'followsUndockedKeyboard')).toBe(true);
	const off = change(unpinned, id, 'followsUndockedKeyboard', false);
	expect(change(off, 'scroll', 'useKeyboardLayoutGuide', false)).not.toContain(id);
});

test('content and frame guides are a pair, scoped to one scroll view and removable only together', () => {
	const added = change(base, 'scroll', 'useScrollViewLayoutGuides', true);
	const guides = size(added, 'child').guides;
	expect(guides.map((g: any) => g.key)).toEqual(['contentLayoutGuide', 'frameLayoutGuide']);
	expect(guides[0].id).not.toBe(guides[1].id);
	const doc = openDocument(added);
	for (const guide of guides) {
		expect(nameOf(doc.objects.get(guide.id))).toMatch(/^(Content|Frame) Layout Guide$/);
		const pin = { kind: 'pin', view: 'child', edge: 'trailing', to: guide.id, constant: 16 };
		const result = addConstraint(doc, pin);
		const pinned = applyEdits(added, result.edits);
		expect(openDocument(pinned).constraints.get(result.id)).toMatchObject({ first: guide.id, firstAttribute: 'trailing', second: 'child', secondAttribute: 'trailing' });
		expect(() => change(pinned, 'scroll', 'useScrollViewLayoutGuides', false)).toThrow(/referenced|in use/i);
		const nested = added.replace('</view>', '<subviews><view id="nested"><rect key="frame"/></view></subviews></view>');
		expect(() => addConstraint(openDocument(nested), { ...pin, view: 'nested' })).toThrow();
	}
	const removed = change(added, 'scroll', 'useScrollViewLayoutGuides', false);
	expect(removed).not.toContain('LayoutGuide');
	expect(removed).toContain('<!-- retain -->');
});

test('guide toggles reject references in variations, archives, outlets and nonstandard guide data', () => {
	expect(() => change(main, 'Hvw-01-abc', 'useSafeAreaLayoutGuide', false)).toThrow(/referenced|in use/i);
	expect(size(main, 'Hvw-01-abc').fields.find((f: any) => f.id === 'useSafeAreaLayoutGuide')).toMatchObject({
		disabled: true, reason: expect.stringContaining('in use'),
	});
	const added = change(base, 'scroll', 'useSafeAreaLayoutGuide', true);
	const guide = openDocument(added).objects.get('scroll').children.find((item: any) => item.kind === 'guide');
	for (const ref of [
		'<variation key="default"><mask key="constraints"><exclude reference="GUIDE"/></mask></variation>',
		'<constraints><constraint id="c"><variation key="widthClass=compact" secondItem="GUIDE"/></constraint></constraints>',
		'<connections><outlet property="safe" destination="GUIDE" id="out"/></connections>',
		'<unknown id="GUIDE"/>',
	]) {
		const source = added.replace('</scrollView>', ref.replace('GUIDE', guide.id) + '</scrollView>');
		expect(() => change(source, 'scroll', 'useSafeAreaLayoutGuide', false)).toThrow();
	}
	expect(() => change(added.replace('key="safeArea"', 'key="safeArea" userLabel="keep"'), 'scroll', 'useSafeAreaLayoutGuide', false)).toThrow();
	expect(() => change(added.replace('key="safeArea"', 'key="contentLayoutGuide"'), 'scroll', 'useScrollViewLayoutGuides', true)).toThrow();
	expect(() => change(added.replace(guide.id, 'child'), 'scroll', 'useSafeAreaLayoutGuide', false)).toThrow();
	expect(() => change(added.replace('key="safeArea"', 'key="keyboard"'), 'scroll', 'useKeyboardLayoutGuide', true)).toThrow();
	expect(change(added, 'scroll', 'useSafeAreaLayoutGuide', false)).not.toContain(guide.id);
});

test('a constraint installed only for regular width protects its guide until explicitly removed', () => {
	const withGuide = change(base, 'scroll', 'useKeyboardLayoutGuide', true);
	const [{ id }] = size(withGuide, 'child').guides;
	const pin = addConstraint(openDocument(withGuide), { kind: 'pin', view: 'child', edge: 'bottom', to: id });
	let text = applyEdits(withGuide, pin.edits);
	text = applyEdits(text, setVariation(openDocument(text), pin.id, 'default', 'installed', false));
	text = applyEdits(text, setVariation(openDocument(text), pin.id, 'widthClass=regular', 'installed', true));
	expect(() => change(text, 'scroll', 'useKeyboardLayoutGuide', false)).toThrow(/in use/i);
	const removed = applyEdits(text, removeConstraint(openDocument(text), pin.id));
	const clean = change(removed, 'scroll', 'useKeyboardLayoutGuide', false);
	expect(clean).not.toContain(pin.id);
	expect(clean).not.toContain(id);
});

test('an unused safe area can be removed except on a controller root where IB restores it', () => {
	const root = '<view key="view" id="root"><viewLayoutGuide key="safeArea" id="area"/></view>';
	const vc = '<viewController id="vc">' + root + '</viewController>';
	const text = base.replace('<objects>', '<objects>' + vc);
	expect(() => change(text, 'root', 'useSafeAreaLayoutGuide', false)).toThrow(/restores/);
	expect(change(text.replace(vc, root), 'root', 'useSafeAreaLayoutGuide', false)).not.toContain('id="area"');
});

test('intrinsic dimensions are optional and independent of frame and ambiguity verification', () => {
	const id = 'Ttl-lb-001';
	const placeholder = change(main, id, 'intrinsicSize', 'placeholder');
	expect(value(placeholder, id, 'placeholderIntrinsicWidth')).toBe(361);
	expect(value(placeholder, id, 'placeholderIntrinsicHeight')).toBe(29);
	const width = change(placeholder, id, 'placeholderIntrinsicWidth', 28.5);
	const single = change(width, id, 'hasIntrinsicHeight', false);
	expect(single).toContain('placeholderIntrinsicHeight="infinite"');
	expect(value(single, id, 'intrinsicSize')).toBe('placeholder');
	expect(value(single, id, 'hasIntrinsicHeight')).toBe(false);
	const empty = change(single, id, 'hasIntrinsicWidth', false);
	expect(value(empty, id, 'intrinsicSize')).toBe('placeholder');
	expect(value(empty, id, 'placeholderIntrinsicWidth')).toBeUndefined();
	expect(value(change(empty, id, 'hasIntrinsicWidth', true), id, 'placeholderIntrinsicWidth')).toBe(361);
	expect(() => change(single, id, 'placeholderIntrinsicWidth', -1)).toThrow();
	expect(() => change(single, id, 'verifyAmbiguity', 'invalid')).toThrow();
	const both = change(single, id, 'hasIntrinsicHeight', true);
	const position = change(both, id, 'verifyAmbiguity', 'ignoreSizes');
	expect(attr(openDocument(position).objects.get(id).el, 'verifyAmbiguity')).toBe('ignoreSizes');
	const off = change(position, id, 'verifyAmbiguity', 'off');
	expect(value(off, id, 'verifyAmbiguity')).toBe('off');
	expect(size(off, id).frame).toEqual(size(main, id).frame);
	expect(size(off, id).referencing).toEqual(size(main, id).referencing);
	const reset = change(change(off, id, 'verifyAmbiguity', 'always'), id, 'intrinsicSize', 'default');
	expect(reset).toBe(main);
});
