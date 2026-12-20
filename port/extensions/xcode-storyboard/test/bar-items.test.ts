import { afterAll, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { addConnectionEdits, connectionElement } from '../lib/codeconn.js';
import { capture } from '../lib/exec.js';
import { readReport } from '../lib/ibtool.js';
import { inspect } from '../lib/inspect.js';
import { drawOf } from '../lib/draw.js';
import { openDocument } from '../lib/model.js';
import { parsePlist } from '../lib/plistread.js';
import { setField } from '../lib/props.js';
import { addObject, deleteObject } from '../lib/structure.js';
import { newStoryboard } from '../lib/templates.js';
import { applyEdits } from '../lib/xml.js';
import { hasIbtool, scratch, warmUp } from './helpers';

warmUp();
const work = scratch();
afterAll(() => work.remove());

const barItem = (tag: string, attrs = '', children = '', runtime = 'iOS.CocoaTouch') =>
	`<document targetRuntime="${runtime}"><objects><${tag} id="item"${attrs}>${children}</${tag}></objects></document>`;
const fields = (text: string, id = 'item') => inspect(openDocument(text), id)!.sections.flatMap(section => section.fields);
const value = (text: string, key: string, id = 'item') => fields(text, id).find(field => field.id === key)?.value;
function edit(text: string, key: string, value: unknown, id = 'item') {
	const doc = openDocument(text);
	return applyEdits(text, setField(doc, doc.objects.get(id), key, value));
}

const insets = { top: 2, leading: -1.5, bottom: 4, trailing: 3 };
test('bar items keep their alternate images and insets independent of the primary image', () => {
	for (const tag of ['barButtonItem', 'tabBarItem']) {
		const original = barItem(tag, ' image="Main" future="keep"');
		const variants = ['landscapeImage', 'largeContentSizeImage'];
		let text = original;
		for (const key of variants) {
			text = edit(text, key, key + 'Asset');
			text = edit(text, key + 'Insets', insets);
		}
		expect(value(text, 'image')).toBe('Main');
		for (const key of variants) {
			expect(value(text, key)).toBe(key + 'Asset');
			expect(value(text, key + 'Insets')).toEqual(insets);
			expect(edit(text, key + 'Insets', insets)).toBe(text);
			text = edit(edit(text, key + 'Insets', ''), key, '');
		}
		expect(text).toContain('image="Main" future="keep"');
		expect(text).not.toContain('Insets');
	}
});

test('the tab title adjustment can be reset without touching the badge or unrelated properties', () => {
	const tab = barItem('tabBarItem', ' badgeValue="New"');
	expect(value(tab, 'titlePositionMode')).toBe('default');
	const custom = edit(tab, 'titlePositionMode', 'custom');
	expect(value(custom, 'titlePositionMode')).toBe('custom');
	const positioned = edit(edit(custom, 'titlePositionX', 2), 'titlePositionY', -4.5);
	expect(value(positioned, 'titlePositionX')).toBe(2);
	expect(value(positioned, 'titlePositionY')).toBe(-4.5);
	const reset = edit(positioned, 'titlePositionMode', 'default');
	expect(reset).not.toContain('titlePositionAdjustment');
	expect(value(reset, 'badgeValue')).toBe('New');
	expect(() => edit(positioned.replace('<offsetWrapper ', '<offsetWrapper future="1" '), 'titlePositionMode', 'default')).toThrow();
});

test('tvOS bar items cannot edit iPhone landscape fields, hidden buttons or spring loading', () => {
	for (const tag of ['tabBarItem', 'barButtonItem']) {
		const text = barItem(tag, ' landscapeImage="Legacy"', '', 'AppleTV');
		for (const id of ['landscapeImage', 'landscapeImageSystemName', 'landscapeImageInsets', 'springLoaded', 'hidden']) {
			expect(fields(text).some(field => field.id === id)).toBe(false);
			expect(() => edit(text, id, true)).toThrow(/no such property/);
		}
		expect(fields(text).some(field => field.label === 'Landscape Image')).toBe(false);
		expect(edit(text, 'enabled', false)).toContain('landscapeImage="Legacy"');
		const symbol = barItem(tag, '', '<imageReference key="landscapeImage" image="star" catalog="system" symbolScale="small"/>', 'AppleTV');
		expect(fields(symbol).some(f => f.id.startsWith('landscapeImage') || f.label.includes('Landscape Image'))).toBe(false);
	}
	const nav = barItem('navigationItem', ' prompt="Legacy" style="editor"', '', 'AppleTV');
	for (const id of ['customizationIdentifier', 'prompt', 'style', 'largeTitleDisplayMode', 'backButtonTitle', 'leftItemsSupplementBackButton']) {
		expect(() => edit(nav, id, 'test')).toThrow(/no such property/);
	}
});

test('bar item image references and inset records retain unknown values and reject destructive replacements', () => {
	const image = '<imageReference key="landscapeImage" image="book" catalog="system" custom="keep"/>';
	const inset = '<inset key="largeContentSizeImageInsets" minX="1" maxX="3" minY="4" maxY="2" other="keep"/>';
	const original = barItem('barButtonItem', '', image + inset);
	expect(edit(original, 'landscapeImage', 'heart')).toContain(image.replace('book', 'heart'));
	expect(edit(original, 'largeContentSizeImage', 'Landscape')).toContain(inset);
	expect(() => edit(original, 'landscapeImageSource', 'asset')).toThrow();
	expect(() => edit(original, 'landscapeImage', '')).toThrow();
	expect(() => edit(original, 'largeContentSizeImageInsets', insets)).toThrow();
	expect(() => edit(original, 'largeContentSizeImageInsets', '')).toThrow();
	expect(() => edit(barItem('tabBarItem', ' imageInsets="future"'), 'imageInsets', insets)).toThrow();
	expect(() => edit(barItem('tabBarItem', '', image + image), 'landscapeImage', 'folder')).toThrow();
});

test('navigation customization identifiers are unique within a document and never replace a reference', () => {
	const nav = barItem('navigationItem', ' title="Edit"');
	const updated = edit(nav, 'customizationIdentifier', 'app.documents');
	expect(value(updated, 'customizationIdentifier')).toBe('app.documents');
	expect(edit(updated, 'customizationIdentifier', '')).toBe(nav);
	const second = nav.replace('</objects>', '<navigationItem id="other" customizationIdentifier="app.documents"/></objects>');
	expect(() => edit(second, 'customizationIdentifier', 'app.documents')).toThrow(/already uses/);
	const ref = barItem('navigationItem', '', '<string key="customizationIdentifier" ref="other"/>');
	expect(() => edit(ref, 'customizationIdentifier', 'other')).toThrow();
});

async function ibtool(args: string[]) {
	const result = await capture('xcrun', ['ibtool', '--errors', '--warnings', '--notices', ...args]);
	expect(result.code, result.stdout + result.stderr).toBe(0);
	expect(readReport(result.stdout).issues).toEqual([]);
	return parsePlist(result.stdout)['com.apple.ibtool.document.export'];
}

function sample(tv = false) {
	let text = newStoryboard();
	if (tv) text = text.replace('com.apple.InterfaceBuilder3.CocoaTouch.Storyboard.XIB', 'com.apple.InterfaceBuilder.AppleTV.Storyboard')
		.replace('iOS.CocoaTouch', 'AppleTV').replace('identifier="iOS"', 'identifier="tvOS"')
		.replace(/<device [^>]+\/>/, '').replace('width="393" height="852"', 'width="1920" height="1080"');
	const root = openDocument(text).initialViewController!;
	function add(parent: string, kind: string) {
		const result = addObject(openDocument(text), parent, kind);
		text = applyEdits(text, result.edits);
		return result.id;
	}
	const nav = add(root, 'navigationItem');
	const button = add(nav, 'barButtonItem');
	const bar = add(root, 'tabBar');
	const tab = openDocument(text).objects.get(bar).children[0].id;
	return { text, nav, button, tab };
}

test.skipIf(!hasIbtool)('ibtool keeps a bar command property list, localization flags and action', async () => {
	const { text, button } = sample();
	const addMenu = addObject(openDocument(text), button, 'menu');
	const doc = openDocument(applyEdits(text, addMenu.edits));
	const first = doc.objects.get(addMenu.id).children[0].id;
	const second = addObject(doc, addMenu.id, 'command');
	const input = work.write('Commands.storyboard', applyEdits(doc.text, second.edits));
	const seed = work.write('Commands.plist', `<plist version="1.0"><dict><key>${first}</key><dict>
		<key>propertyListString</key><string>Before</string><key>ibInspectedLocalizationType</key><integer>1</integer>
	</dict></dict></plist>`);
	const imported = join(work.dir, 'OriginalCommands.storyboard');
	await ibtool(['--import', seed, '--write', imported, input]);
	let changed = readFileSync(imported, 'utf8');
	expect(value(changed, 'localizationMode', first)).toBe('withoutMirroring');
	expect(value(changed, 'propertyListString', first)).toBe('Before');
	const propertyList = '{title = "Copy & Paste";\ncount = 1;}';
	changed = edit(changed, 'localizationMode', 'never', first);
	changed = edit(changed, 'propertyListString', propertyList, first);
	changed = edit(changed, 'localizationMode', 'withoutMirroring', second.id);
	const updated = openDocument(changed);
	const { owner, spec } = connectionElement(updated, 'action', {
		source: first, controller: updated.initialViewController, name: 'copy', collection: false, existing: false, event: undefined,
	});
	const source = work.write('Connected.storyboard', applyEdits(changed, addConnectionEdits(updated, owner, spec)));
	const written = join(work.dir, 'ReopenedCommands.storyboard');
	const compiled = join(work.dir, 'Commands.storyboardc');
	await ibtool(['--write', written, '--compile', compiled, source]);
	expect(existsSync(compiled)).toBe(true);
	const saved = readFileSync(written, 'utf8');
	expect(value(saved, 'propertyListString', first)).toBe(propertyList);
	expect(value(saved, 'localizationMode', first)).toBe('never');
	expect(openDocument(saved).objects.get(first).connections[0].selector).toBe('copy:');
	const query = work.write('CommandQuery.plist', `<plist version="1.0"><dict>
		<key>IBUICommand</key><array><string>ibInspectedLocalizationType</string><string>propertyListString</string></array>
	</dict></plist>`);
	const data = await ibtool(['--export', query, written]);
	expect(data[first]).toEqual({ ibInspectedLocalizationType: 2, propertyListString: propertyList });
	expect(data[second.id].ibInspectedLocalizationType).toBe(1);
}, 30000);

for (const tv of [false, true]) test.skipIf(!hasIbtool)(`ibtool reopens menu alternates with and without IDs on ${tv ? 'tvOS' : 'iOS'}`, async () => {
	const { text, button } = sample(tv);
	const menu = addObject(openDocument(text), button, 'menu');
	const doc = openDocument(applyEdits(text, menu.edits));
	const command = doc.objects.get(menu.id).children[0].id;
	const first = addObject(doc, command, 'commandAlternate');
	const input = work.write('Alternates.storyboard', applyEdits(doc.text, first.edits));
	const seed = work.write('Alternates.plist', `<plist version="1.0"><dict><key>${first.id}</key><dict>
		<key>actionName</key><string>copy:</string><key>title</key><string>Old</string><key>modifierFlags</key><integer>524288</integer>
	</dict></dict></plist>`);
	const imported = join(work.dir, 'ImportedAlternates.storyboard');
	await ibtool(['--import', seed, '--write', imported, input]);
	let changed = readFileSync(imported, 'utf8');
	expect(value(changed, 'title', first.id)).toBe('Old');
	expect(value(changed, 'modifierOption', first.id)).toBe(true);
	const second = addObject(openDocument(changed), command, 'commandAlternate');
	changed = applyEdits(changed, second.edits).replace(` id="${second.id}"`, '');
	changed = edit(changed, 'alternate1Title', 'Find All', command);
	changed = edit(changed, 'alternate1ActionName', 'findAll:', command);
	changed = edit(changed, 'actionName', 'find:', first.id);
	changed = edit(changed, 'title', 'Find & Replace', first.id);
	for (const key of ['Command', 'Control', 'Shift', 'CapsLock', 'NumericPad']) changed = edit(changed, 'modifier' + key, true, first.id);
	const written = join(work.dir, 'ReopenedAlternates.storyboard');
	const compiled = join(work.dir, 'ChangedAlternates.storyboardc');
	await ibtool(['--write', written, '--compile', compiled, work.write('ChangedAlternates.storyboard', changed)]);
	expect(existsSync(compiled)).toBe(true);
	const saved = readFileSync(written, 'utf8');
	expect(value(saved, 'alternate1Title', command)).toBe('Find All');
	expect(value(saved, 'alternate1ActionName', command)).toBe('findAll:');
	expect(value(saved, 'alternate1ModifierShift', command)).toBe(true);
	const query = work.write('AlternateQuery.plist', `<plist version="1.0"><dict><key>IBUICommandAlternate</key>
		<array><string>title</string><string>actionName</string><string>modifierFlags</string></array>
	</dict></plist>`);
	const data = await ibtool(['--export', query, written]);
	expect(data[first.id]).toEqual({ title: 'Find & Replace', actionName: 'find:', modifierFlags: 4128768 });
	const outlined = openDocument(edit(saved, 'alternate1ShowInOutline', true, command));
	const deleted = applyEdits(outlined.text, deleteObject(outlined, first.id));
	const remaining = join(work.dir, 'Remaining.storyboard');
	await ibtool(['--write', remaining, '--compile', join(work.dir, 'Remaining.storyboardc'), work.write('Deleted.storyboard', deleted)]);
	const reopened = openDocument(readFileSync(remaining, 'utf8'));
	expect(reopened.objects.has(first.id)).toBe(false);
	const items = reopened.objects.get(command).children;
	expect(items).toHaveLength(1);
	expect(value(reopened.text, 'title', items[0].id)).toBe('Find All');
}, 30000);

test.skipIf(!hasIbtool)('ibtool imports, reopens and exports customized iOS bar items', async () => {
	const { text, nav, button, tab } = sample();
	const input = work.write('Original.storyboard', text);
	const seed = work.write('Import.plist', `<plist version="1.0"><dict>
		<key>${nav}</key><dict><key>customizationIdentifier</key><string>before</string></dict>
		<key>${button}</key><dict><key>ibLandscapeImageInsetsLeft</key><real>3</real></dict>
		<key>${tab}</key><dict><key>largeContentSizeImageInsetsTop</key><real>-5</real>
			<key>ibInspectedHasTitlePositionAdjustment</key><integer>1</integer></dict>
	</dict></plist>`);
	const imported = join(work.dir, 'Imported.storyboard');
	await ibtool(['--import', seed, '--write', imported, input]);
	let changed = readFileSync(imported, 'utf8');
	expect(value(changed, 'customizationIdentifier', nav)).toBe('before');
	expect(value(changed, 'landscapeImageInsets', button)).toMatchObject({ leading: 3 });
	expect(value(changed, 'largeContentSizeImageInsets', tab)).toMatchObject({ top: -5 });
	expect(value(changed, 'titlePositionMode', tab)).toBe('custom');
	const modifications = {
		[nav]: { customizationIdentifier: 'app.editing' },
		[button]: { landscapeImageSystemName: 'book', landscapeImageSymbolScale: 'large', largeContentSizeImage: 'LargeBook',
			landscapeImageInsets: insets, largeContentSizeImageInsets: { ...insets, top: 1 }, hidden: true, width: 45 },
		[tab]: { landscapeImage: 'Compact', largeContentSizeImageSystemName: 'star', largeContentSizeImageSymbolScale: 'small',
			landscapeImageInsets: { ...insets, leading: 3 }, largeContentSizeImageInsets: insets, springLoaded: true,
			titlePositionX: 2, titlePositionY: -3.5 },
	};
	for (const [id, edits] of Object.entries(modifications)) {
		for (const [key, next] of Object.entries(edits)) changed = edit(changed, key, next, id);
	}
	const written = join(work.dir, 'Reopened.storyboard');
	const compiled = join(work.dir, 'Result.storyboardc');
	await ibtool(['--write', written, '--compile', compiled, work.write('Result.storyboard', changed)]);
	expect(existsSync(compiled)).toBe(true);
	const saved = readFileSync(written, 'utf8');
	for (const [id, edits] of Object.entries(modifications)) {
		for (const [key, next] of Object.entries(edits)) expect(value(saved, key.replace(/SystemName$/, ''), id), key).toEqual(next);
	}
	expect(value(saved, 'landscapeImageSource', button)).toBe('system');
	expect(value(saved, 'largeContentSizeImageSource', tab)).toBe('system');
	const query = work.write('Export.plist', `<plist version="1.0"><dict>
		<key>IBUINavigationItem</key><array><string>customizationIdentifier</string></array>
		<key>IBUIBarButtonItem</key><array><string>ibLandscapeImageInsetsLeft</string><string>largeContentSizeImageInsetsTop</string></array>
		<key>IBUITabBarItem</key><array><string>ibInspectedHasTitlePositionAdjustment</string>
			<string>ibInspectedTitlePositionVerticalAdjustment</string><string>springLoaded</string><string>largeContentSizeImageInsetsTop</string></array>
	</dict></plist>`);
	const data = await ibtool(['--export', query, written]);
	expect(data[nav].customizationIdentifier).toBe('app.editing');
	expect(data[button]).toEqual({ ibLandscapeImageInsetsLeft: -1.5, largeContentSizeImageInsetsTop: 1 });
	expect(data[tab]).toEqual({ ibInspectedHasTitlePositionAdjustment: true, ibInspectedTitlePositionVerticalAdjustment: -3.5,
		springLoaded: true, largeContentSizeImageInsetsTop: 2 });
}, 30000);

test.skipIf(!hasIbtool)('ibtool reopens large content images and explicit title offsets on tvOS', async () => {
	const { text, button, tab } = sample(true);
	let changed = edit(text, 'largeContentSizeImage', 'Large', button);
	changed = edit(changed, 'changesSelectionAsPrimaryAction', true, button);
	changed = edit(changed, 'largeContentSizeImageInsets', insets, button);
	changed = edit(changed, 'largeContentSizeImageSystemName', 'book', tab);
	changed = edit(changed, 'titlePositionMode', 'custom', tab);
	const written = join(work.dir, 'TVReopened.storyboard');
	const compiled = join(work.dir, 'TV.storyboardc');
	await ibtool(['--write', written, '--compile', compiled, work.write('TV.storyboard', changed)]);
	expect(existsSync(compiled)).toBe(true);
	const saved = readFileSync(written, 'utf8');
	expect(value(saved, 'largeContentSizeImage', button)).toBe('Large');
	expect(value(saved, 'changesSelectionAsPrimaryAction', button)).toBe(true);
	expect(value(saved, 'largeContentSizeImageInsets', button)).toEqual(insets);
	expect(value(saved, 'largeContentSizeImage', tab)).toBe('book');
	expect(value(saved, 'largeContentSizeImageSource', tab)).toBe('system');
	expect(value(saved, 'titlePositionMode', tab)).toBe('custom');
}, 30000);

test('compact art and title offsets reach the tab bar without replacing its regular image', () => {
	const source = barItem('tabBarItem', ' image="Primary"', '<imageReference key="landscapeImage" image="heart" catalog="system"/>');
	let text = edit(source, 'titlePositionMode', 'custom');
	text = edit(edit(text, 'titlePositionX', -3), 'titlePositionY', 2);
	text = edit(text, 'landscapeImageInsets', insets);
	expect(drawOf(openDocument(text).objects.get('item'))).toMatchObject({
		image: 'Primary', landscapeImage: { image: 'heart', symbol: true },
		landscapeImageInsets: [-1.5, 2, 3, 4], titleOffset: [-3, 2],
	});
});
