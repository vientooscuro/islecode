import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { prepareForRender } from '../lib/prepare.js';
import { openDocument } from '../lib/model.js';
import { itemsOf } from '../lib/renderhost.js';
import { screenOf } from '../lib/devices.js';

const text = readFileSync(join(import.meta.dir, 'fixtures/Main.storyboard'), 'utf8');

test('the render copy tags views and controllers, drops custom classes and outlets, and still parses', () => {
	const { text: copy } = prepareForRender(text);
	const doc = openDocument(copy);
	expect(copy).not.toContain('customClass');
	expect(copy).not.toContain('<outlet');
	expect(copy).not.toContain('<action');
	expect(copy).toContain('<segue destination="Det-a1-vc2" kind="show"');
	expect(copy).toContain('restorationIdentifier="rsc_Ttl-lb-001"');
	expect(copy).toContain('storyboardIdentifier="rsc-Hsc-02-def"');
	expect(doc.scenes).toHaveLength(3);
	expect(text).toContain('customClass="HomeViewController"');
});

test('items are scenes with controllers, or the one view of a xib', () => {
	const screen = screenOf('retina6_12');
	expect(itemsOf(openDocument(text), 'Main', screen).map(i => i.identifier)).toEqual(['rsc-Nsc-01-abc', 'rsc-Hsc-02-def', 'rsc-Dsc-03-ghi']);
	const xib = openDocument(readFileSync(join(import.meta.dir, 'fixtures/Cell.xib'), 'utf8'));
	expect(itemsOf(xib, 'Cell', screen)).toEqual([{ id: 'xib', kind: 'nib', name: 'Cell', width: 320, height: 120 }]);
});

test('screens follow the orientation and fall back to the default phone', () => {
	expect(screenOf('retina6_12', 'landscape')).toMatchObject({ width: 852, height: 393 });
	expect(screenOf('nonsense')).toMatchObject({ id: 'retina6_12', width: 393 });
});

test('independent views and controllers of a nib have distinct render identities and bounds', () => {
	const source = `<document type="com.apple.InterfaceBuilder3.CocoaTouch.XIB" targetRuntime="iOS.CocoaTouch"><objects>
		<placeholder placeholderIdentifier="IBFilesOwner" id="-1"/>
		<customObject id="o" customClass="Fixture"/>
		<view id="a"><rect key="frame" width="200" height="300"/></view>
		<viewController id="b"><view key="view" id="c"><rect key="frame" width="250" height="450"/></view></viewController>
		<window id="d"><rect key="frame" width="320" height="560"/></window>
	</objects></document>`;
	const { text, doc } = prepareForRender(source);
	const items = itemsOf(doc, 'Views', screenOf('retina6_12'));
	expect(items.map(i => [i.id, i.identifier, i.width, i.height])).toEqual([
		['xib-a', 'rsc_a', 200, 300], ['xib-b', 'rsc_b', 250, 450], ['xib-d', 'rsc_d', 320, 560],
	]);
	expect(text).toContain('restorationIdentifier="rsc_b"');
	expect(text).not.toContain('restorationIdentifier="rsc_o"');
});
