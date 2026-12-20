import { afterAll, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { capture } from '../lib/exec.js';
import { readReport } from '../lib/ibtool.js';
import { inspect } from '../lib/inspect.js';
import { brokenConnections, openDocument } from '../lib/model.js';
import { setField } from '../lib/props.js';
import { addObject, addScene } from '../lib/structure.js';
import { newStoryboard } from '../lib/templates.js';
import { applyEdits, attr } from '../lib/xml.js';
import { hasIbtool, scratch, warmUp } from './helpers';

warmUp();
const work = scratch();
afterAll(() => work.remove());

test.skipIf(!hasIbtool)('ibtool preserves custom module ownership, layout outlets and a restored flow with section insets', async () => {
	let doc = openDocument(newStoryboard());
	const collection = () => {
		const scene = addScene(doc, 'collectionViewController');
		doc = openDocument(applyEdits(doc.text, scene.edits));
		const grid = doc.objects.get(scene.id)!.children.find(c => c.tag === 'collectionView');
		const layout = grid.children.find(c => c.tag === 'collectionViewFlowLayout');
		const edit = (key: string, value: unknown) => {
			const changes = setField(doc, doc.objects.get(grid.id)!, key, value);
			doc = openDocument(applyEdits(doc.text, changes));
		};
		return { id: grid.id, layout: layout.id, edit };
	};
	const custom = collection();
	custom.edit('layoutMode', 'custom');
	custom.edit('layoutClass', 'CardsLayout');
	custom.edit('layoutModule', 'Shop');
	custom.edit('layoutModuleProvider', 'target');
	const flow = collection();
	flow.edit('layoutMode', 'custom');
	flow.edit('layoutMode', 'flow');
	flow.edit('scrollDirection', 'horizontal');
	flow.edit('sectionInsetReference', 'layoutMargins');
	flow.edit('sectionInset', { top: 6, leading: 2, bottom: 4, trailing: 10 });
	flow.edit('sectionHeaderView', 'collectionReusableView');

	const outlet = `<connections><outlet property="cardsLayout" destination="${custom.layout}" id="Out-82-kft"/></connections>`;
	const source = work.write('Grids.storyboard', doc.text.replace('</viewController>', outlet + '</viewController>'));
	const serialized = join(work.dir, 'Written.storyboard');
	const compiled = join(work.dir, 'Grids.storyboardc');
	const result = await capture('xcrun', ['ibtool', '--warnings', '--errors', '--notices', '--write', serialized, '--compile', compiled, source]);
	expect(result.code, result.stdout + result.stderr).toBe(0);
	expect(existsSync(compiled)).toBe(true);
	expect(readReport(result.stdout).issues).toEqual([]);
	const saved = openDocument(readFileSync(serialized, 'utf8'));
	const value = (id: string, key: string) => inspect(saved, id)!.sections.flatMap(s => s.fields).find(f => f.id === key)?.value;
	const layout = saved.objects.get(custom.layout)!;
	expect(saved.connections.get('Out-82-kft')!.destination).toBe(custom.layout);
	expect(layout.tag).toBe('collectionViewLayout');
	expect(attr(layout.el, 'customClass')).toBe('CardsLayout');
	expect(value(custom.id, 'layoutModule')).toBe('Shop');
	expect(value(custom.id, 'layoutModuleProvider')).toBe('target');
	expect(value(custom.id, 'layoutMode')).toBe('custom');
	expect(value(flow.id, 'layoutMode')).toBe('flow');
	expect(value(flow.id, 'sectionInsetReference')).toBe('layoutMargins');
	expect(value(flow.id, 'sectionInset')).toEqual({ top: 6, leading: 2, bottom: 4, trailing: 10 });
	expect(value(flow.layout, 'scrollDirection')).toBe('horizontal');
	expect(value(flow.layout, 'headerReferenceSizeWidth')).toBe(44);
	expect(brokenConnections(saved)).toEqual([]);
	expect(saved.duplicates).toBeUndefined();
}, 30000);

test.skipIf(!hasIbtool)('tvOS Full Screen compiles converted cells and keeps mask and layout values after reopening', async () => {
	let doc = openDocument(newStoryboard().replace('com.apple.InterfaceBuilder3.CocoaTouch.Storyboard.XIB', 'com.apple.InterfaceBuilder.AppleTV.Storyboard')
		.replace('iOS.CocoaTouch', 'AppleTV').replace('identifier="iOS"', 'identifier="tvOS"').replace(/<device [^>]+\/>/, ''));
	function add(parent: string, kind: string) {
		const step = addObject(doc, parent, kind);
		doc = openDocument(applyEdits(doc.text, step.edits));
		return step.id;
	}
	const grid = add(doc.initialViewController!, 'collectionView');
	const cell = doc.objects.get(grid)!.children.find(c => c.tag === 'collectionViewCell')!.id;
	const label = add(cell, 'label');
	const maskInset = { leading: 125, top: 40, trailing: 105, bottom: 18 };
	const values = { layoutMode: 'fullScreen', maskInset, cornerRadius: 41, maskAmount: 0.5, parallaxFactor: 0.45, interitemSpacing: 22, prototypeCount: 2 };
	for (const [key, value] of Object.entries(values)) {
		doc = openDocument(applyEdits(doc.text, setField(doc, doc.objects.get(grid)!, key, value)));
	}
	const source = work.write('TV.storyboard', doc.text);
	const out = join(work.dir, 'TV-saved.storyboard');
	const result = await capture('xcrun', ['ibtool', '--errors', '--warnings', '--notices', '--compile', source + 'c', '--write', out, source]);
	expect(result.code, result.stdout + result.stderr).toBe(0);
	expect(readReport(result.stdout).issues).toEqual([]);
	doc = openDocument(readFileSync(out, 'utf8'));
	expect(doc.objects.get(cell)?.tag).toBe('collectionViewFullScreenCell');
	expect(doc.objects.get(label)?.parent?.id).toBe(cell);
	const data = inspect(doc, grid)!.sections.flatMap(section => section.fields);
	for (const [key, value] of Object.entries(values)) expect(data.find(field => field.id === key)?.value, key).toEqual(value);
});
