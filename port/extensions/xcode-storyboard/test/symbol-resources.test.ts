import { expect, test } from 'bun:test';
import { openDocument } from '../lib/model.js';
import { setField } from '../lib/props.js';
import { applyEdits, attr } from '../lib/xml.js';

const source = (resources = '', image = '') =>
	`<document targetRuntime="iOS.CocoaTouch"><objects><tabBarItem id="item">${image}</tabBarItem></objects>${resources}</document>`;
function edit(text: string, key: string, value: string) {
	const doc = openDocument(text);
	return applyEdits(text, setField(doc, doc.objects.get('item'), key, value));
}
const catalog = (text: string) => openDocument(text).resources.images.map(({ el, name }) => [name, attr(el, 'catalog')]);

test('creating a symbol records its catalog once and preserves a namesake asset and resource metadata', () => {
	const asset = '<image name="star" width="12" height="14" vendor="keep"/>';
	const base = source(`<resources>${asset}<!-- untouched --></resources>`);
	const first = edit(base, 'imageSystemName', 'star');
	expect(first).toContain(asset);
	expect(first).toContain('<!-- untouched -->');
	expect(catalog(first)).toEqual([['star', undefined], ['star', 'system']]);
	const selected = edit(first, 'selectedImageSystemName', 'star');
	expect(catalog(selected)).toEqual(catalog(first));
	const renamed = edit(selected, 'image', 'heart.fill');
	expect(catalog(renamed)).toEqual([...catalog(first), ['heart.fill', 'system']]);
	expect(catalog(edit(renamed, 'imageSource', 'asset'))).toEqual(catalog(renamed));
	expect(catalog(edit(renamed, 'image', ''))).toEqual(catalog(renamed));
});

test('conversions and scale changes create missing symbol resources but never replace referenced collections', () => {
	const asset = edit(source(), 'image', 'bookmark');
	expect(catalog(asset)).toEqual([]);
	expect(catalog(edit(asset, 'imageSource', 'system'))).toEqual([['bookmark', 'system']]);
	const ref = '<imageReference key="image" catalog="system" image="bookmark"/>';
	const scaled = edit(source('<resources><!-- keep --></resources>', ref), 'imageSymbolScale', 'small');
	expect(catalog(scaled)).toEqual([['bookmark', 'system']]);
	expect(scaled).toContain('<!-- keep -->');
	for (const malformed of ['<resources ref="other"/>', '<resources/><resources/>']) {
		expect(() => edit(source(malformed), 'imageSystemName', 'star')).toThrow();
	}
});
