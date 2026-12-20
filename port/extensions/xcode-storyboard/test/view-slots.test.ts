import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { inspect } from '../lib/inspect.js';
import { frameOf, openDocument } from '../lib/model.js';
import { setField } from '../lib/props.js';
import { addObject, deleteObject, duplicate, kindsFor, moveTo } from '../lib/structure.js';
import { applyEdits, attr } from '../lib/xml.js';

const story = readFileSync(join(import.meta.dir, 'fixtures/Main.storyboard'), 'utf8');
const root = 'Hvw-01-abc';
const nav = 'Nvi-01-wxy';
const table = 'Tbl-01-jkl';
const edit = (text: string, id: string, key: string, value: string | number) => {
	const doc = openDocument(text);
	return applyEdits(text, setField(doc, doc.objects.get(id), key, value));
};
const field = (text: string, id: string, key: string) => inspect(openDocument(text), id)!.sections.flatMap(s => s.fields).find(f => f.id === key);
const child = (text: string, id: string, key: string) => openDocument(text).objects.get(id).children.find(kid => attr(kid.el, 'key') === key);

test('table headers and footers are individually editable views with their own subviews', () => {
	expect(field(story, table, 'tableHeaderView')?.value).toBe('none');
	expect(edit(story, table, 'tableHeaderView', 'none')).toBe(story);
	let text = edit(story, table, 'tableHeaderView', 'view');
	expect(field(text, table, 'tableHeaderView')).toBeUndefined();
	expect(() => edit(text, table, 'tableHeaderView', 'imageView')).toThrow();
	text = edit(text, table, 'tableFooterView', 'label');
	const header = child(text, table, 'tableHeaderView');
	const footer = child(text, table, 'tableFooterView');
	expect(header.kind).toBe('view');
	expect(header.tag).toBe('view');
	expect(frameOf(header.el)).toMatchObject({ width: frameOf(header.parent.el).width, height: 44 });
	expect(footer.tag).toBe('label');
	expect(footer.id).not.toBe(header.id);
	text = edit(text, footer.id, 'text', 'Bottom');
	expect(field(text, footer.id, 'text')?.value).toBe('Bottom');
	const add = addObject(openDocument(text), header.id, 'button');
	text = applyEdits(text, add.edits);
	const doc = openDocument(text);
	expect(doc.objects.get(add.id).parent.id).toBe(header.id);
	expect(() => moveTo(doc, header.id, root)).toThrow();
	expect(() => duplicate(doc, footer.id)).toThrow();
	expect(doc.objects.has('Cel-01-pqr')).toBe(true);
	text = applyEdits(text, deleteObject(doc, header.id));
	expect(field(text, table, 'tableHeaderView')?.value).toBe('none');
	expect(child(text, table, 'tableFooterView').id).toBe(footer.id);
	expect(openDocument(text).objects.has(add.id)).toBe(false);
});

test('navigation titles and custom bar buttons preserve metadata and never replace references', () => {
	const add = addObject(openDocument(story), nav, 'barButtonItem');
	const connection = '<connections><action selector="show:" destination="Hom-e1-vc1" id="Ac1-01-abc"/></connections>';
	let text = applyEdits(story, add.edits).replace(`id="${add.id}"/>`, `id="${add.id}"><!-- keep -->${connection}</barButtonItem>`);
	text = edit(text, nav, 'titleView', 'imageView');
	expect(field(text, nav, 'title')?.value).toBe('Home');
	expect(child(text, nav, 'titleView').tag).toBe('imageView');
	text = edit(text, add.id, 'title', '');
	text = edit(text, add.id, 'customView', 'button');
	const custom = child(text, add.id, 'customView');
	expect(custom.tag).toBe('button');
	expect(text).toContain('<!-- keep -->');
	expect(text).toContain(connection);
	expect(() => edit(text, add.id, 'systemItem', 'save')).toThrow();
	text = edit(text, custom.id, 'title', 'Click Me');
	expect(field(text, custom.id, 'title')?.value).toBe('Click Me');
	for (const attrs of ['systemItem="save"', 'key="backBarButtonItem"', 'customView="existing"', 'ref="existing"']) {
		const xml = `<document targetRuntime="iOS.CocoaTouch"><objects><barButtonItem id="item" ${attrs}/></objects></document>`;
		expect(() => edit(xml, 'item', 'customView', 'view')).toThrow();
	}
	for (const content of ['<reference key="titleView" ref="existing"/>', '<future key="titleView"/>', '<view id="item"/>']) {
		const xml = `<document targetRuntime="iOS.CocoaTouch"><objects><navigationItem id="item">${content}</navigationItem></objects></document>`;
		expect(() => edit(xml, 'item', 'titleView', 'view')).toThrow();
	}
	expect(() => edit(story, nav, 'titleView', 'viewController')).toThrow();
	expect(() => edit(story, nav, 'titleView', '')).toThrow();
});

test('collection supplementary views preserve existing layout sizes and activate an empty axis', () => {
	const add = addObject(openDocument(story), root, 'collectionView');
	let text = applyEdits(story, add.edits);
	const layout = child(text, add.id, 'collectionViewLayout');
	const grid = openDocument(text).objects.get(add.id);
	const size = frameOf(grid.el);
	text = text.replace('<size key="headerReferenceSize"', '<size marker="keep" key="headerReferenceSize"');
	text = edit(text, layout.id, 'headerReferenceSizeHeight', 67);
	text = edit(text, add.id, 'sectionHeaderView', 'collectionReusableView');
	text = edit(text, add.id, 'sectionFooterView', 'collectionReusableView');
	const header = child(text, add.id, 'sectionHeaderView');
	const footer = child(text, add.id, 'sectionFooterView');
	expect(header.tag).toBe('collectionReusableView');
	expect(frameOf(header.el)).toMatchObject({ width: size.width, height: 67 });
	expect(frameOf(footer.el)).toMatchObject({ width: size.width, height: 44 });
	expect(field(text, layout.id, 'headerReferenceSizeHeight')?.value).toBe(67);
	expect(field(text, layout.id, 'footerReferenceSizeHeight')?.value).toBe(44);
	expect(text).toContain('marker="keep"');
	expect(kindsFor(openDocument(text), header.id)).toContain('label');
	expect(kindsFor(openDocument(text), header.id)).not.toContain('containerView');
	expect(field(text, header.id, 'reuseIdentifier')?.value).toBe('Header');
	expect(field(text, footer.id, 'reuseIdentifier')?.value).toBe('Footer');
	expect(inspect(openDocument(text), header.id)?.name).toBe('Section Header');
	expect(inspect(openDocument(text), footer.id)?.name).toBe('Section Footer');
	expect(() => edit(text, header.id, 'reuseIdentifier', '  ')).toThrow();
	expect(() => edit(text, header.id, 'reuseIdentifier', 'Footer')).toThrow();
	expect(() => edit(text, add.id, 'sectionHeaderView', 'collectionReusableView')).toThrow();
	expect(() => edit(text, add.id, 'sectionFooterView', 'view')).toThrow();
});

test('an occupied identifier or user label does not redirect a supplementary view edit', () => {
	const add = addObject(openDocument(story), root, 'collectionView');
	let text = applyEdits(story, add.edits);
	const item = openDocument(text).objects.get(add.id).children.find(kid => kid.tag === 'collectionViewCell');
	text = edit(text, item.id, 'reuseIdentifier', 'Header');
	text = edit(text, add.id, 'sectionHeaderView', 'collectionReusableView');
	const header = child(text, add.id, 'sectionHeaderView');
	expect(field(text, header.id, 'reuseIdentifier')?.value).toBe('Header2');
	text = edit(text, header.id, 'userLabel', 'Recent');
	expect(inspect(openDocument(text), header.id)?.name).toBe('Recent');
	expect(field(text, item.id, 'reuseIdentifier')?.value).toBe('Header');
});

test('collection backgrounds work independently of flow layout and custom controls retain an intrinsic height', () => {
	const add = addObject(openDocument(story), root, 'collectionView');
	let text = applyEdits(story, add.edits);
	const owner = openDocument(text).objects.get(add.id);
	const size = frameOf(owner.el);
	text = edit(text, add.id, 'backgroundView', 'visualEffectView');
	const background = child(text, add.id, 'backgroundView');
	expect(background.tag).toBe('visualEffectView');
	expect(frameOf(background.el)).toMatchObject({ width: size.width, height: size.height });
	expect(frameOf(background.children[0].el)).toMatchObject({ width: size.width, height: size.height });
	expect(field(text, add.id, 'backgroundView')).toBeUndefined();
	expect(field(text, add.id, 'sectionHeaderView')).toBeDefined();
	expect(() => edit(story, table, 'backgroundView', 'imageView')).toThrow();
	expect(() => edit(story, table, 'tableHeaderView', 'containerView')).toThrow();
	text = edit(text, nav, 'titleView', 'segmentedControl');
	const segments = child(text, nav, 'titleView');
	expect(frameOf(segments.el).height).toBe(32);
	expect(field(text, segments.id, 'segmentCount')?.value).toBe(2);
	text = edit(text, table, 'tableHeaderView', 'searchBar');
	expect(frameOf(child(text, table, 'tableHeaderView').el).height).toBe(56);
});

test('horizontal flow layout derives a missing width and rejects malformed or custom layouts', () => {
	const grid = (layout: string) => `<document type="UIKit.Storyboard.XIB" targetRuntime="iOS.CocoaTouch"><scenes><scene><objects>
		<viewController id="vc"><collectionView key="view" id="grid"><rect key="frame" width="300" height="240"/>${layout}</collectionView></viewController>
	</objects></scene></scenes></document>`;
	const good = '<collectionViewFlowLayout key="collectionViewLayout" scrollDirection="horizontal" id="layout"/>';
	const text = edit(grid(good), 'grid', 'sectionHeaderView', 'collectionReusableView');
	expect(field(text, 'layout', 'headerReferenceSizeWidth')?.value).toBe(44);
	expect(frameOf(child(text, 'grid', 'sectionHeaderView').el)).toMatchObject({ width: 44, height: 240 });
	for (const layout of ['', good + good, good.replace('FlowLayout', 'Layout'), good.replace('id=', 'ref="other" id='),
		good.replace('/>', '><reference key="headerReferenceSize" ref="other"/></collectionViewFlowLayout>'),
		good.replace('/>', '><size key="headerReferenceSize" width="-1"/></collectionViewFlowLayout>')]) {
		expect(() => edit(grid(layout), 'grid', 'sectionHeaderView', 'collectionReusableView')).toThrow();
	}
	expect(() => edit(grid(good).replace('UIKit.Storyboard.XIB', 'UIKit.XIB'), 'grid', 'sectionHeaderView', 'collectionReusableView')).toThrow();
});
