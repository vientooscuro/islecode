import { expect, test } from 'bun:test';
import { inspect } from '../lib/inspect.js';
import { brokenConnections, openDocument } from '../lib/model.js';
import { setField } from '../lib/props.js';
import { addObject } from '../lib/structure.js';
import { newStoryboard, newXib } from '../lib/templates.js';
import { applyEdits, attr } from '../lib/xml.js';

const initial = openDocument(newStoryboard());
const grid = addObject(initial, initial.initialViewController!, 'collectionView');
const source = applyEdits(initial.text, grid.edits);
const layout = openDocument(source).objects.get(grid.id)!.children.find(item => item.tag === 'collectionViewFlowLayout')!.id;
function edit(text: string, key: string, value: unknown, id = grid.id) {
	const doc = openDocument(text);
	return applyEdits(text, setField(doc, doc.objects.get(id)!, key, value));
}
const field = (text: string, key: string, id = grid.id) => inspect(openDocument(text), id)!.sections.flatMap(s => s.fields).find(f => f.id === key);
const node = (text: string, id = layout) => openDocument(text).objects.get(id)!;

test('the collection inspector edits its own flow layout and keeps the layout object as an equivalent target', () => {
	expect(field(source, 'layoutMode')).toMatchObject({ value: 'flow', values: ['flow', 'custom'], required: true });
	expect(edit(source, 'layoutMode', 'flow')).toBe(source);
	expect(field(source, 'layoutMode', layout)?.value).toBe('flow');
	for (const [key, value] of [
		['sectionInsetReference', 'safeArea'], ['itemSizeWidth', 108], ['minimumLineSpacing', 13],
		['estimatedItemSizeMode', 'automatic'], ['scrollDirection', 'horizontal'],
		['sectionInset', { top: 5, leading: 8, bottom: 5, trailing: 8 }],
	] as const) {
		const changed = edit(source, key, value);
		expect(changed).toBe(edit(source, key, value, layout));
		expect(field(changed, key)?.value).toEqual(field(changed, key, layout)?.value);
	}
});

test('changing layout type preserves the object ID, consumer outlets, label, prototypes and comments', () => {
	const link = `<connections><outlet property="cardsLayout" destination="${layout}" id="Out-82-kft"/></connections>`;
	const linked = source.replace('</viewController>', link + '</viewController>')
		.replace(`id="${layout}"`, `id="${layout}" userLabel="Cards"`)
		.replace('</collectionViewFlowLayout>', '<!-- layout note --></collectionViewFlowLayout>');
	const custom = edit(linked, 'layoutMode', 'custom');
	expect(node(custom).tag).toBe('collectionViewLayout');
	expect(node(custom).parent.id).toBe(grid.id);
	expect(attr(node(custom).el, 'userLabel')).toBe('Cards');
	expect(custom).toContain('<!-- layout note -->');
	expect(custom).toContain(link);
	expect(custom.slice(custom.indexOf('<cells>'), custom.indexOf('</cells>'))).toBe(linked.slice(linked.indexOf('<cells>'), linked.indexOf('</cells>')));
	expect(brokenConnections(openDocument(custom))).toEqual([]);
	expect(field(custom, 'layoutMode')!.value).toBe('custom');
	for (const key of ['sectionHeaderView', 'sectionFooterView', 'minimumLineSpacing', 'sectionInsetReference']) {
		expect(field(custom, key)).toBeUndefined();
		expect(() => edit(custom, key, 'stale')).toThrow();
	}
	expect(field(custom, 'backgroundView')).toBeDefined();
	const restored = edit(custom, 'layoutMode', 'flow', layout);
	expect(node(restored).tag).toBe('collectionViewFlowLayout');
	expect(field(restored, 'itemSizeWidth')!.value).toBe(field(source, 'itemSizeWidth')!.value);
	expect(field(restored, 'sectionHeaderView')).toBeDefined();
	expect(restored).toContain('<!-- layout note -->');
	expect(openDocument(restored).duplicates).toBeUndefined();
	expect(brokenConnections(openDocument(restored))).toEqual([]);
});

test('a custom layout can be named from the collection without changing the collection class', () => {
	let text = edit(source, 'layoutMode', 'custom');
	for (const [key, value] of [['layoutClass', 'CardsLayout'], ['layoutModule', 'Shop'], ['layoutModuleProvider', 'target']]) {
		text = edit(text, key, value);
		expect(field(text, key)?.value).toBe(value);
	}
	expect(attr(node(text, grid.id).el, 'customClass')).toBeUndefined();
	expect(attr(node(text).el, 'customClass')).toBe('CardsLayout');
	expect(attr(node(text).el, 'customModule')).toBe('Shop');
	expect(inspect(openDocument(text), layout)!.identity.find(f => f.id === 'customClass')?.value).toBe('CardsLayout');
	expect(() => edit(text, 'layoutMode', 'flow')).toThrow(/clear.*class/i);
	expect(() => edit(text, 'layoutClass', 'not a class')).toThrow();
	expect(() => edit(text, 'customModule', 'invalid name', layout)).toThrow();
	text = edit(text, 'customClass', '', layout);
	text = edit(text, 'layoutModule', '');
	text = edit(text, 'layoutModuleProvider', '');
	expect(edit(text, 'layoutMode', 'flow')).toBe(source);
});

test('every nondefault flow value has a concrete reset in the collection inspector before switching', () => {
	const zero = { top: 0, leading: 0, bottom: 0, trailing: 0 };
	for (const [key, value, reset, reason] of [
		['minimumLineSpacing', 22, 10, /line spacing/i],
		['minimumInteritemSpacing', 11, 10, /item spacing/i],
		['scrollDirection', 'horizontal', 'vertical', /vertical/i],
		['sectionInsetReference', 'layoutMargins', 'contentInset', /inset reference/i],
		['itemSizeHeight', 140, 80, /item height/i],
		['estimatedItemSizeMode', 'automatic', 'none', /estimate size/i],
		['headerReferenceSizeHeight', 48, 0, /header height/i],
		['footerReferenceSizeWidth', 120, 0, /footer width/i],
		['sectionInset', { ...zero, leading: 4 }, zero, /section insets/i],
	] as const) {
		const changed = edit(source, key, value);
		expect(() => edit(changed, 'layoutMode', 'custom')).toThrow(reason);
		const cleared = edit(changed, key, reset);
		expect(node(edit(cleared, 'layoutMode', 'custom')).tag).toBe('collectionViewLayout');
	}
});

test('malformed, externally defined or ambiguous layouts cannot be replaced or targeted through the parent', () => {
	const original = node(source).el;
	const fragment = source.slice(original.s, original.e);
	for (const replacement of ['', fragment + fragment, fragment.replace(' id=', ' ref="other" id='),
		fragment.replaceAll('collectionViewFlowLayout', 'futureLayout'), fragment.replace('collectionViewLayout"', 'other"')]) {
		const text = source.replace(fragment, replacement);
		expect(field(text, 'layoutMode')).toBeUndefined();
		expect(() => edit(text, 'layoutMode', 'custom')).toThrow();
		expect(() => edit(text, 'scrollDirection', 'horizontal')).toThrow();
	}
	expect(() => edit(source, 'layoutMode', '')).toThrow();
	expect(() => edit(source, 'layoutMode', 'unknown')).toThrow();
	const metadata = source.replace('key="itemSize"', 'key="itemSize" future="retain"');
	expect(() => edit(metadata, 'layoutMode', 'custom')).toThrow(/xml/i);
	const duplicate = source.replace('</collectionViewFlowLayout>', '<size key="itemSize" width="80" height="80"/></collectionViewFlowLayout>');
	expect(() => edit(duplicate, 'itemSizeWidth', 90)).toThrow();
	expect(() => edit(duplicate, 'layoutMode', 'custom')).toThrow();
});

test('a self-closing custom layout in a XIB receives a valid flow layout without losing its identity', () => {
	const xib = openDocument(newXib());
	const collection = addObject(xib, xib.topLevel.find(item => item.tag === 'view')!.id, 'collectionView');
	const text = applyEdits(xib.text, collection.edits).replace(/<collectionViewFlowLayout [\s\S]*?<\/collectionViewFlowLayout>/,
		'<collectionViewLayout key="collectionViewLayout" id="Lyt-11-cls" userLabel="Items"/>');
	const flow = edit(text, 'layoutMode', 'flow', collection.id);
	expect(node(flow, 'Lyt-11-cls').tag).toBe('collectionViewFlowLayout');
	expect(attr(node(flow, 'Lyt-11-cls').el, 'userLabel')).toBe('Items');
	expect(field(flow, 'itemSizeWidth', collection.id)!.value).toBeGreaterThan(0);
	expect(field(flow, 'sectionHeaderView', collection.id)).toBeUndefined();
});

test('a prototype supplies its original Xcode item dimensions and layout metadata survives both switches', () => {
	const runtime = '<userDefinedRuntimeAttributes><userDefinedRuntimeAttribute type="string" keyPath="token" value="Items"/></userDefinedRuntimeAttributes>';
	const original = source.replaceAll('width="80" height="80"', 'width="128" height="128"')
		.replace('</collectionViewFlowLayout>', runtime + '</collectionViewFlowLayout>');
	const custom = edit(original, 'layoutMode', 'custom');
	expect(custom).toContain(runtime);
	const restored = edit(custom, 'layoutMode', 'flow');
	expect(restored).toContain(runtime);
	expect(field(restored, 'itemSizeWidth')?.value).toBe(128);
	expect(field(restored, 'itemSizeHeight')?.value).toBe(128);
});

test('a layout reference cannot reappear as a scalar property or shadow a nested class', () => {
	const external = source.replace('<collectionView ', '<collectionView collectionViewLayout="external" ');
	const fields = inspect(openDocument(external), grid.id)!.sections.flatMap(section => section.fields);
	expect(fields.some(f => f.value === 'external')).toBe(false);
	const custom = edit(source, 'layoutMode', 'custom');
	const aliased = custom.replace('</collectionViewLayout>', '<reference key="customClass" ref="other"/></collectionViewLayout>');
	expect(() => edit(aliased, 'layoutClass', 'Cards')).toThrow();
	expect(() => edit(aliased, 'customClass', 'Cards', layout)).toThrow();
	const collision = source.replace('</viewController>', `<connections><outlet id="${grid.id}" property="item" destination="${layout}"/></connections></viewController>`);
	expect(field(collision, 'layoutMode')).toBeUndefined();
	expect(() => edit(collision, 'layoutMode', 'custom')).toThrow();
});

const tv = source.replace('com.apple.InterfaceBuilder3.CocoaTouch.Storyboard.XIB', 'com.apple.InterfaceBuilder.AppleTV.Storyboard')
	.replace('iOS.CocoaTouch', 'AppleTV').replace('identifier="iOS"', 'identifier="tvOS"').replace(/<device [^>]+\/>/, '');

test('tvOS Full Screen keeps prototype IDs, nested views, data sources and frozen layout metadata', () => {
	expect(() => edit(source, 'layoutMode', 'fullScreen')).toThrow();
	const cell = node(tv, grid.id).children.find(n => n.tag === 'collectionViewCell')!.id;
	const label = addObject(openDocument(tv), cell, 'label');
	const nested = applyEdits(tv, label.edits).replace('</collectionViewFlowLayout>',
		'<!--keep--><connections><outlet property="helper" destination="' + cell + '" id="link"/></connections></collectionViewFlowLayout>');
	let text = edit(nested, 'layoutMode', 'fullScreen');
	expect(field(text, 'layoutMode', layout)?.value).toBe('fullScreen');
	expect(node(text, layout).tag).toBe('collectionViewFullScreenLayout');
	expect(node(text, cell).tag).toBe('collectionViewFullScreenCell');
	expect(node(text, label.id).parent?.id).toBe(cell);
	expect(text).toContain('<!--keep-->');
	expect(brokenConnections(openDocument(text))).toEqual([]);
	expect(field(text, 'cornerRadius')?.value).toBe(36);
	expect(field(text, 'maskInset', layout)?.value).toMatchObject({ leading: 120, top: 32, trailing: 120, bottom: 0 });
	expect(() => edit(text, 'maskAmount', 1.1)).toThrow();
	expect(() => edit(text, 'parallaxFactor', -1, layout)).toThrow();
	expect(() => edit(text, 'interitemSpacing', 0)).toThrow();
	const foreign = text.replace('targetRuntime="AppleTV"', 'targetRuntime="iOS.CocoaTouch"');
	expect(field(foreign, 'layoutMode')).toBeUndefined();
	expect(field(foreign, 'maskAmount', layout)).toBeUndefined();
	const changed = edit(text, 'parallaxFactor', 0.5);
	expect(() => edit(changed, 'layoutMode', 'flow')).toThrow(/reset/i);
	const item = addObject(openDocument(text), cell, 'button');
	text = applyEdits(text, item.edits);
	expect(node(text, item.id).parent?.id).toBe(cell);
	text = edit(text, 'prototypeCount', 2);
	expect(node(text, grid.id).children.filter(kid => kid.tag === 'collectionViewFullScreenCell')).toHaveLength(2);
	const restored = edit(text, 'layoutMode', 'flow', layout);
	expect(node(restored, layout).tag).toBe('collectionViewFlowLayout');
	expect(node(restored, label.id).parent?.id).toBe(cell);
	expect(node(restored, cell).tag).toBe('collectionViewCell');
	expect(restored).toContain('<!--keep-->');
	expect(restored).not.toContain('maskInset');
	expect(brokenConnections(openDocument(restored))).toEqual([]);
});

test('tvOS layout switches protect cells with custom behavior and mixed or referenced prototypes', () => {
	for (const text of [tv.replace('<collectionViewCell ', '<collectionViewCell customClass="Card" '),
		tv.replace('<cells>', '<cells ref="items">'), tv.replace('<cells>', '<cells><collectionViewFullScreenCell id="foreign"/>'),
		tv.replace('<collectionViewCell ', '<collectionViewCell ref="cell" '), tv.replace('</collectionViewCell>', '<size key="customSize" width="100" height="80"/></collectionViewCell>')]) {
		expect(() => edit(text, 'layoutMode', 'fullScreen')).toThrow();
	}
	const full = edit(tv, 'layoutMode', 'fullScreen');
	expect(() => edit(full.replace('<edgeInsets key="maskInset"', '<edgeInsets key="maskInset" future="1"'), 'layoutMode', 'flow')).toThrow();
	expect(() => edit(full.replace('key="maskInset"', 'key="maskInset" id="extra"'), 'maskInset', { top: 2, bottom: 0, leading: 12, trailing: 12 })).toThrow();
	const custom = edit(full, 'layoutMode', 'custom');
	expect(node(custom, layout).tag).toBe('collectionViewLayout');
	expect(edit(custom, 'layoutMode', 'fullScreen')).toContain('collectionViewFullScreenLayout');
});
