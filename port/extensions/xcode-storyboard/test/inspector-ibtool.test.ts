import { afterAll, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { addSegue } from '../lib/codeconn.js';
import { setConnection } from '../lib/connection-fields.js';
import { setInitial } from '../lib/edit.js';
import { capture } from '../lib/exec.js';
import { readReport } from '../lib/ibtool.js';
import { inspect } from '../lib/inspect.js';
import { openDocument } from '../lib/model.js';
import { parsePlist } from '../lib/plistread.js';
import { setField } from '../lib/props.js';
import { addObject, addScene, deleteObject } from '../lib/structure.js';
import { newStoryboard } from '../lib/templates.js';
import { applyEdits, attr } from '../lib/xml.js';
import { hasIbtool, scratch, warmUp } from './helpers';

warmUp();
const work = scratch();
afterAll(() => work.remove());

// A compile alone misses attributes that Interface Builder silently ignores. Reopen its own serialization too.
async function roundTrip(ext: 'storyboard' | 'xib', text: string, changes: Record<string, Record<string, unknown>>) {
	for (const [id, values] of Object.entries(changes)) {
		for (const [key, value] of Object.entries(values)) {
			const doc = openDocument(text);
			text = applyEdits(text, setField(doc, doc.objects.get(id), key, value));
		}
	}
	const file = work.write('Test.' + ext, text);
	const written = join(work.dir, 'Reopened.' + ext);
	const compiled = join(work.dir, ext === 'storyboard' ? 'Test.storyboardc' : 'Test.nib');
	const result = await capture('xcrun', ['ibtool', '--errors', '--warnings', '--notices', '--write', written, '--compile', compiled, file]);
	expect(result.code, result.stdout + result.stderr).toBe(0);
	expect(existsSync(compiled)).toBe(true);
	expect(readReport(result.stdout).issues).toEqual([]);
	const doc = openDocument(readFileSync(written, 'utf8'));
	for (const [id, values] of Object.entries(changes)) {
		const data = inspect(doc, id)!;
		const fields = [...data.identity, ...data.sections.flatMap(section => section.fields), ...(data.size?.fields ?? [])];
		for (const [key, value] of Object.entries(values)) {
			expect(fields.find(field => field.id === key)?.value, `${id}.${key}`).toEqual(value);
		}
	}
	return doc;
}

test.skipIf(!hasIbtool)('ibtool reopens the edited button states, traits, bars, controller and nested cells', async () => {
	const text = readFileSync(join(import.meta.dir, 'fixtures/Main.storyboard'), 'utf8');
	await roundTrip('storyboard', text, {
		'Btn-01-xyz': {
			disabledTitle: 'Not Available', highlightedTitle: 'Go Now', selectedTitle: 'Active', focusedTitle: 'Ready',
			disabledTitleColor: { kind: 'system', name: 'systemOrangeColor' },
			configurationImagePadding: 6, configurationTitlePadding: 4, configurationTitleAlignment: 'leading',
			configurationBaseBackground: { kind: 'system', name: 'systemIndigoColor' },
			configurationActivityIndicator: true,
		},
		'Ttl-lb-001': {
			accessibilityElement: 'YES', accessibilityLabel: 'Title', traitHeader: true, traitStaticText: true,
			shadowOffsetX: 3, shadowOffsetY: 2, adjustsFontForContentSizeCategory: true, semanticContentAttribute: 'forceRightToLeft',
		},
		'Nbr-01-xyz': { largeTitles: true, translucent: false },
		'Nv1-aB-c2d': { hidesBarsOnTap: true, title: 'Main' },
		'Hom-e1-vc1': { definesPresentationContext: true, extendedLayoutIncludesOpaqueBars: true, extendBottom: false },
		'Det-a1-vc2': { clearsSelectionOnViewWillAppear: false },
		'Tbl-01-jkl': { allowsSelectionDuringEditing: true, estimatedSectionFooterHeight: 22, directionalLockEnabled: true },
		'Cel-01-pqr': { editingAccessoryType: 'checkmark', showsReorderControl: true },
	});
}, 30000);

test.skipIf(!hasIbtool)('ibtool resolves complete, inherited and empty accessibility masks after reopening', async () => {
	let text = readFileSync(join(import.meta.dir, 'fixtures/Cell.xib'), 'utf8');
	const add = (tag: string) => {
		const result = addObject(openDocument(text), 'Xvw-01-abc', tag);
		text = applyEdits(text, result.edits);
		return result.id;
	};
	const full = add('label');
	const empty = add('label');
	const heading = add('label');
	const picture = add('imageView');
	const traits = inspect(openDocument(text), full)!.sections.flatMap(section => section.fields).filter(field => field.id.startsWith('trait'));
	await roundTrip('xib', text, {
		[full]: Object.fromEntries(traits.map(field => [field.id, true])),
		[empty]: { traitStaticText: false, accessibilityElement: 'NO' },
		[heading]: { traitHeader: true, traitUserInteractionEnabled: false, accessibilityHint: 'Line 1\nLine 2' },
		[picture]: { accessibilityElement: 'YES', traitSelected: true },
	});
	const query = work.write('Accessibility.plist', `<plist version="1.0"><dict><key>IBUIView</key><array>
		<string>ibInspectedAccessibilityTraits</string><string>ibInspectedIsAccessibilityElement</string>
	</array></dict></plist>`);
	const result = await capture('xcrun', ['ibtool', '--export', query, join(work.dir, 'Reopened.xib')]);
	expect(result.code, result.stdout + result.stderr).toBe(0);
	const values = parsePlist(result.stdout)['com.apple.ibtool.document.export'];
	expect(values[full].ibInspectedAccessibilityTraits).toBe(0x17fff);
	expect(values[empty].ibInspectedAccessibilityTraits).toBe(256);
	expect(values[empty].ibInspectedIsAccessibilityElement).toBe(false);
	expect(values[heading].ibInspectedAccessibilityTraits).toBe(65536 + 64);
	expect(values[picture].ibInspectedAccessibilityTraits).toBe(256 + 4 + 8);
	expect(values[picture].ibInspectedIsAccessibilityElement).toBe(true);
}, 30000);

test.skipIf(!hasIbtool)('ibtool converts configured buttons to classic states and back', async () => {
	let text = readFileSync(join(import.meta.dir, 'fixtures/Main.storyboard'), 'utf8');
	const add = () => {
		const result = addObject(openDocument(text), 'Hvw-01-abc', 'button');
		text = applyEdits(text, result.edits);
		return result.id;
	};
	const set = (id: string, key: string, value: unknown) => {
		const doc = openDocument(text);
		text = applyEdits(text, setField(doc, doc.objects.get(id), key, value));
	};
	const font = { kind: 'system', size: 18, weight: 'medium' };
	const blue = { kind: 'system', name: 'systemBlueColor' };
	const red = { kind: 'system', name: 'systemRedColor' };
	const main = 'Btn-01-xyz';
	set(main, 'title', '');
	set(main, 'configurationImageSystemName', 'heart');
	set(main, 'configurationTitleFont', font);
	set(main, 'configurationBaseForeground', blue);
	set(main, 'configurationBaseBackground', red);
	set(main, 'configurationBackgroundImage', 'Backdrop');
	const plain = add();
	set(plain, 'disabledTitle', 'Unavailable');
	const styled = add();
	set(styled, 'title', '');
	set(styled, 'configurationTitle', 'Styled');
	set(styled, 'configurationTitleFormat', 'attributed');
	set(styled, 'configurationTitleRun0FontSize', 17);
	const doc = await roundTrip('storyboard', text, {
		[main]: { configurationMode: 'legacy' },
		[plain]: { configurationMode: 'configured' },
		[styled]: { configurationMode: 'legacy' },
	});
	const fields = (id: string) => Object.fromEntries(inspect(doc, id)!.sections.flatMap(s => s.fields.map(f => [f.id, f.value])));
	expect(fields(main)).toMatchObject({ title: 'Go', font, image: 'heart', imageSource: 'system', titleColor: blue, backgroundColor: red, backgroundImage: 'Backdrop' });
	expect(fields(plain)).toMatchObject({ title: 'Button', disabledTitle: 'Unavailable', configurationStyle: 'plain' });
	expect(fields(styled)).toMatchObject({ title: 'Styled', titleFormat: 'attributed', titleRun0FontSize: 17 });
}, 30000);

function slotFixture(file: string) {
	let text = readFileSync(join(import.meta.dir, 'fixtures', file), 'utf8');
	const add = (owner: string, kind: string) => {
		const result = addObject(openDocument(text), owner, kind);
		text = applyEdits(text, result.edits);
		return result.id;
	};
	const set = (owner: string, key: string, value: string) => {
		const doc = openDocument(text);
		text = applyEdits(text, setField(doc, doc.objects.get(owner), key, value));
	};
	const slot = (owner: string, key: string, kind: string) => {
		set(owner, key, kind);
		return openDocument(text).objects.get(owner).children.find(kid => attr(kid.el, 'key') === key).id;
	};
	return { add, set, slot, get text() { return text; } };
}

test.skipIf(!hasIbtool)('ibtool creates supplementary views and custom controls under their exact owners', async () => {
	const fixture = slotFixture('Main.storyboard');
	const { add, set, slot } = fixture;
	const nav = 'Nvi-01-wxy';
	const table = 'Tbl-01-jkl';
	const grid = add('Hvw-01-abc', 'collectionView');
	const layout = openDocument(fixture.text).objects.get(grid).children.find(kid => kid.tag === 'collectionViewFlowLayout').id;
	const bar = add(nav, 'barButtonItem');
	set(bar, 'title', '');
	const title = slot(nav, 'titleView', 'label');
	const button = slot(bar, 'customView', 'button');
	const top = slot(table, 'tableHeaderView', 'view');
	const bottom = slot(table, 'tableFooterView', 'imageView');
	const header = slot(grid, 'sectionHeaderView', 'collectionReusableView');
	const footer = slot(grid, 'sectionFooterView', 'collectionReusableView');
	const label = add(header, 'label');
	const doc = await roundTrip('storyboard', fixture.text, {
		[title]: { text: 'Home Title' }, [button]: { title: 'Edit' }, [top]: { userLabel: 'Filter Area' }, [bottom]: { image: 'Logo' },
		[header]: { reuseIdentifier: 'SectionTitle' }, [footer]: { reuseIdentifier: 'SectionEnd' }, [label]: { text: 'Newest' },
	});
	for (const [owner, id, key] of [[table, top, 'tableHeaderView'], [table, bottom, 'tableFooterView'], [nav, title, 'titleView'],
		[bar, button, 'customView'], [grid, header, 'sectionHeaderView'], [grid, footer, 'sectionFooterView']]) {
		expect(doc.objects.get(id).parent.id).toBe(owner);
		expect(attr(doc.objects.get(id).el, 'key')).toBe(key);
	}
	expect(doc.objects.get(label).parent.id).toBe(header);
	const fields = Object.fromEntries(inspect(doc, layout)!.sections.flatMap(s => s.fields.map(f => [f.id, f.value])));
	expect(fields).toMatchObject({ headerReferenceSizeHeight: 44, footerReferenceSizeHeight: 44 });
}, 30000);

test.skipIf(!hasIbtool)('ibtool reopens table and navigation custom views in a XIB', async () => {
	const fixture = slotFixture('Cell.xib');
	const { add, slot } = fixture;
	const table = add('Xvw-01-abc', 'tableView');
	const bar = add('Xvw-01-abc', 'navigationBar');
	const nav = openDocument(fixture.text).objects.get(bar).children[0].id;
	const top = slot(table, 'tableHeaderView', 'stackView');
	const bottom = slot(table, 'tableFooterView', 'label');
	const title = slot(nav, 'titleView', 'view');
	await roundTrip('xib', fixture.text, {
		[top]: { spacing: 8 }, [bottom]: { text: 'End of List' }, [title]: { userLabel: 'Custom Title' },
	});
}, 30000);

test.skipIf(!hasIbtool)('ibtool preserves editable collection backgrounds and embedded controls', async () => {
	const fixture = slotFixture('Main.storyboard');
	const { add, slot } = fixture;
	const collection = add('Hvw-01-abc', 'collectionView');
	const background = slot(collection, 'backgroundView', 'visualEffectView');
	const title = slot('Nvi-01-wxy', 'titleView', 'segmentedControl');
	const search = slot('Tbl-01-jkl', 'tableHeaderView', 'searchBar');
	const bar = add('Nvi-01-wxy', 'barButtonItem');
	const toggle = slot(bar, 'customView', 'switch');
	const doc = await roundTrip('storyboard', fixture.text, {
		[background]: { userLabel: 'Material' }, [title]: { segment0Title: 'One', segment1Title: 'Two' },
		[search]: { placeholder: 'Filter Results' }, [toggle]: { on: false },
	});
	expect(doc.objects.get(background).parent.id).toBe(collection);
	expect(attr(doc.objects.get(background).el, 'key')).toBe('backgroundView');
	const xib = slotFixture('Cell.xib');
	const grid = xib.add('Xvw-01-abc', 'collectionView');
	const image = xib.slot(grid, 'backgroundView', 'imageView');
	await roundTrip('xib', xib.text, { [image]: { image: 'Backdrop' } });
}, 30000);

test.skipIf(!hasIbtool)('ibtool preserves Color Well, graphics, map and picker properties', async () => {
	const fixture = slotFixture('Main.storyboard');
	const add = (tag: string) => fixture.add('Hvw-01-abc', tag);
	const well = add('colorWell');
	const metal = add('mtkView');
	const gl = add('glkView');
	const sprite = add('skView');
	const scene = add('sceneKitView');
	const map = add('mapView');
	const picker = add('pickerView');
	const blue = { kind: 'system', name: 'systemBlueColor' };
	await roundTrip('storyboard', fixture.text, {
		[well]: { title: 'Choose Ink', selectedColor: blue, supportsAlpha: false, contentHorizontalAlignment: 'leading', enabled: false },
		[metal]: {
			colorPixelFormat: 'BGRA8Unorm_sRGB', depthStencilPixelFormat: 'Depth32Float_Stencil8', sampleCount: '4', clearColor: blue,
			clearDepth: 0.5, clearStencil: 7, preferredFramesPerSecond: 30, paused: true, autoResizeDrawable: false, enableSetNeedsDisplay: true,
		},
		[gl]: { drawableColorFormat: 'RGB565', drawableDepthFormat: '24', drawableStencilFormat: '8', drawableMultisample: '4X', enableSetNeedsDisplay: false },
		[sprite]: { sceneName: 'Level1', preferredFramesPerSecond: 30, asynchronous: false, allowsTransparency: true, paused: true, ignoresSiblingOrder: true, shouldCullNonVisibleNodes: false },
		[scene]: { sceneName: 'Demo.scn', jitteringEnabled: true, playing: true, allowsCameraControl: true, autoenablesDefaultLighting: true },
		[map]: { showsUserTrackingButton: true, pitchButtonVisibility: 'adaptive', mapType: 'mutedStandard', showsCompass: false, showsScale: true },
		[picker]: { accessibilityIdentifier: 'options', accessibilityLabel: 'Options', accessibilityHint: 'Pick a value', accessibilityElement: 'YES', traitAdjustable: true },
	});
}, 30000);

test.skipIf(!hasIbtool)('ibtool reopens WebKit playback and data detector masks alongside existing preferences', async () => {
	const fixture = slotFixture('Cell.xib');
	const web = fixture.add('Xvw-01-abc', 'wkWebView');
	const other = fixture.add('Xvw-01-abc', 'wkWebView');
	await roundTrip('xib', fixture.text, {
		[web]: {
			applicationNameForUserAgent: 'Library', allowsInlineMediaPlayback: true, allowsAirPlayForMediaPlayback: false,
			allowsPictureInPictureMediaPlayback: false, suppressesIncrementalRendering: true,
			javaScriptCanOpenWindowsAutomatically: true, minimumFontSize: 12, javaScriptEnabled: false,
			allowsBackForwardNavigationGestures: true, allowsLinkPreview: false, findInteractionEnabled: true,
			ignoresViewportScaleLimits: true, mediaTypesRequiringUserActionForPlayback: 'audioAndVideo',
			detectLink: true, detectPhoneNumber: true, detectAddress: true, detectCalendarEvent: true,
			detectShipmentTrackingNumber: true, detectFlightNumber: true, detectLookupSuggestion: true,
		},
		[other]: { mediaTypesRequiringUserActionForPlayback: 'none', detectLink: true, detectAddress: false },
	});
}, 30000);

test.skipIf(!hasIbtool)('ibtool reopens the new special scenes with their metrics, bar items and column widths', async () => {
	let text = newStoryboard();
	const ids = new Map<string, string>();
	const changes: Record<string, Record<string, unknown>> = {};
	for (const tag of ['pageViewController', 'avPlayerViewController', 'glkViewController', 'splitViewController']) {
		const scene = addScene(openDocument(text), tag);
		text = applyEdits(text, scene.edits);
		const nav = addObject(openDocument(text), scene.id, 'navigationItem');
		text = applyEdits(text, nav.edits);
		ids.set(tag, scene.id);
		changes[scene.id] = {
			simulatedSizeMode: 'freeform', freeformSizeWidth: 420, freeformSizeHeight: 640,
			simulatedStatusBar: 'lightContent', simulatedTopBar: 'navigationBar', simulatedBottomBar: 'tabBar', toolbarButtonCount: 1,
		};
		changes[nav.id] = { title: 'Overview' };
	}
	Object.assign(changes[ids.get('pageViewController')!], {
		transitionStyle: 'scroll', navigationOrientation: 'vertical', spineLocation: 'none', pageSpacing: 12,
		interactionActivityTrackingBaseName: 'Catalog & Details', autoresizesArchivedViewToFullSize: false,
		hasPreferredContentSize: true, preferredContentWidth: 340, preferredContentHeight: 420,
	});
	Object.assign(changes[ids.get('glkViewController')!], { preferredFramesPerSecond: 24, pauseOnWillResignActive: false, resumeOnDidBecomeActive: false });
	Object.assign(changes[ids.get('avPlayerViewController')!], { showsPlaybackControls: false, videoGravity: 'resize' });
	Object.assign(changes[ids.get('splitViewController')!], {
		primaryBackgroundStyle: 'sidebar', minimumPrimaryColumnWidth: 150, maximumPrimaryColumnWidth: 450, preferredPrimaryColumnWidthFraction: 0.4,
		minimumSupplementaryColumnWidth: 100, maximumSupplementaryColumnWidth: 390, preferredSupplementaryColumnWidthFraction: 0.5,
	});
	await roundTrip('storyboard', text, changes);
}, 30000);

test.skipIf(!hasIbtool)('ibtool restores menu options and command attributes after reopening an action', async () => {
	const fixture = slotFixture('Main.storyboard');
	const menu = fixture.add('Btn-01-xyz', 'menu');
	const command = openDocument(fixture.text).objects.get(menu).children[0].id;
	const text = fixture.text.replace(`id="${command}"/>`, `id="${command}"><connections><action selector="copy:" destination="Fr2-st-rsp" id="Act-02-cmd"/></connections></command>`);
	const doc = await roundTrip('storyboard', text, {
		[menu]: { displayInline: true, singleSelection: true, destructive: true },
		[command]: { disabled: true, hidden: true, destructive: true, menuElementState: 'on' },
	});
	expect(doc.objects.get(command).connections[0].selector).toBe('copy:');
}, 30000);

test.skipIf(!hasIbtool)('ibtool preserves controller keyboard shortcuts, all modifier bits and an existing Command-C', async () => {
	const source = newStoryboard();
	const grid = addScene(openDocument(source), 'collectionViewController');
	const copy = '<keyCommand input="c" modifierFlags="1048576" actionName="copy:" discoverabilityTitle="Copy" id="Cpy-00-abc"/>';
	let text = applyEdits(source, grid.edits).replace('</collectionViewController>', '<keyCommands>' + copy + '</keyCommands></collectionViewController>');
	const command = addObject(openDocument(text), grid.id, 'keyCommand');
	text = applyEdits(text, command.edits);
	const doc = await roundTrip('storyboard', text, {
		[command.id]: {
			input: 'x', actionName: 'cut:', discoverabilityTitle: 'Cut Item', userLabel: 'Cut Shortcut',
			modifierCommand: true, modifierShift: true, modifierOption: true, modifierControl: true, modifierCapsLock: true, modifierNumericPad: true,
		},
	});
	expect(doc.objects.get(command.id).parent.id).toBe(grid.id);
	expect(attr(doc.objects.get(command.id).el, 'modifierFlags')).toBe('4128768');
	expect(doc.text).toContain(copy);
	const remaining = applyEdits(doc.text, deleteObject(doc, command.id));
	const after = await roundTrip('storyboard', remaining, { 'Cpy-00-abc': { input: 'c', actionName: 'copy:', modifierCommand: true, modifierShift: false } });
	expect(after.objects.has(command.id)).toBe(false);
	const xib = readFileSync(join(import.meta.dir, 'fixtures/Cell.xib'), 'utf8').replace('</objects>', '<viewController id="Ctl-00-abc"/></objects>');
	const shortcut = addObject(openDocument(xib), 'Ctl-00-abc', 'keyCommand');
	await roundTrip('xib', applyEdits(xib, shortcut.edits), {
		[shortcut.id]: { input: 'a', actionName: 'selectAll:', discoverabilityTitle: 'Select All', modifierOption: false },
	});
}, 30000);

test.skipIf(!hasIbtool)('ibtool retains library menus, weighted fonts, button backgrounds and prototype sizes', async () => {
	let text = readFileSync(join(import.meta.dir, 'fixtures/Main.storyboard'), 'utf8');
	const add = (kind: string, owner = 'Hvw-01-abc') => {
		const result = addObject(openDocument(text), owner, kind);
		text = applyEdits(text, result.edits);
		return result.id;
	};
	const menu = add('menu', 'Btn-01-xyz');
	const command = openDocument(text).objects.get(menu).children[0].id;
	const collection = add('collectionView');
	const item = add('collectionViewCell', collection);
	const layout = openDocument(text).objects.get(collection).children.find(kid => kid.tag === 'collectionViewFlowLayout').id;
	const input = add('textField');
	const search = add('searchBar');
	const button = add('button');
	const blue = { kind: 'system', name: 'systemBlueColor' };
	text = text.replace('style="UICTFontTextStyleTitle2"', 'type="system" pointSize="18"')
		.replace('<state key="normal" title="Button"/>', '<state key="normal" title="Button"><imageReference key="image" image="heart" catalog="system"/></state>')
		.replace('<resources>', '<resources><image catalog="system" name="heart" width="14" height="12"/>');
	await roundTrip('storyboard', text, {
		[menu]: { title: 'More', menuIdentifier: 'app.menu', userLabel: 'More Menu' },
		[command]: { title: 'Save', discoverabilityTitle: 'Save Item', menuElementState: 'mixed', userLabel: 'Save Command' },
		[collection]: { prefetchingEnabled: false },
		[layout]: { estimatedItemSizeMode: 'automatic' },
		[item]: { reuseIdentifier: 'Thumbnail', customSizeWidth: 130, customSizeHeight: 78, customSizeMode: 'custom' },
		[input]: { showsMenuAsPrimaryAction: true },
		[search]: { backgroundImage: 'Search', scopeBarBackgroundImage: 'Scope' },
		[button]: {
			configurationStrokeWidth: 2, configurationStrokeOutset: 1, configurationStrokeColor: blue,
			configurationCorner: 'fixed', configurationCornerRadius: 12, configurationBackgroundColor: blue,
			configurationBackgroundImage: 'Header', configurationBackgroundImageMode: 'scaleAspectFill',
			configurationStyle: 'gray', configurationTitle: 'Open', configurationTitleFont: { kind: 'system', size: 19, weight: 'medium' },
			configurationTitleFontWeight: 'medium', configurationSubtitleFont: { kind: 'boldSystem', size: 15 },
			configurationSubtitleFontWeight: 'bold', preferredBehavioralStyle: 'pad',
		},
		'Btn-01-xyz': { imageSymbolScale: 'large' },
		'Ttl-lb-001': { fontWeight: 'semibold', autoshrink: 'minimumScale', minimumScaleFactor: 0.5, baselineAdjustment: 'alignCenters' },
		'Cel-01-pqr': {
			cellText: 'Sample', cellTextColor: blue, cellFont: { kind: 'system', size: 17, weight: 'heavy' },
			focusStyle: 'custom', separatorInset: { top: 0, leading: 11, bottom: 0, trailing: 17 },
		},
	});
}, 30000);

test.skipIf(!hasIbtool)('ibtool retains SF Symbols and converted assets on separate image keys', async () => {
	let text = readFileSync(join(import.meta.dir, 'fixtures/Main.storyboard'), 'utf8');
	const add = (kind: string) => {
		const result = addObject(openDocument(text), 'Hvw-01-abc', kind);
		text = applyEdits(text, result.edits);
		return result.id;
	};
	const set = (id: string, field: string, value: string) => {
		const doc = openDocument(text);
		text = applyEdits(text, setField(doc, doc.objects.get(id), field, value));
	};
	const picture = add('imageView');
	const direct = add('imageView');
	text = text.replace(`id="${direct}"`, `id="${direct}" image="star.fill" catalog="system" highlightedImage="Highlight"`);
	const segmented = add('segmentedControl');
	const button = 'Btn-01-xyz';
	set(picture, 'image', 'star');
	set(picture, 'imageSource', 'system');
	set(picture, 'highlightedImageSystemName', 'heart');
	set(picture, 'highlightedImageSource', 'asset');
	set(segmented, 'segment0ImageSystemName', 'square.and.arrow.up');
	set(button, 'configurationImageSystemName', 'heart');
	set(button, 'disabledImageSystemName', 'lock.fill');
	await roundTrip('storyboard', text, {
		[direct]: { image: 'star.fill', imageSource: 'system', imageSymbolScale: 'large', highlightedImage: 'Highlight', highlightedImageSource: 'asset' },
		[picture]: { image: 'star', imageSource: 'system', imageSymbolScale: 'small', highlightedImage: 'Highlight', highlightedImageSource: 'asset' },
		[segmented]: { segment0Title: '', segment0Image: 'square.and.arrow.up', segment0ImageSource: 'system', segment0ImageSymbolScale: 'large', segment1Image: 'Other' },
		[button]: {
			configurationImage: 'heart', configurationImageSource: 'system', configurationImageSymbolScale: 'medium',
			disabledImage: 'lock.fill', disabledImageSource: 'system', disabledImageSymbolScale: 'small',
		},
	});
}, 30000);

test.skipIf(!hasIbtool)('ibtool reopens bar appearances, collection selection and table index colors', async () => {
	let text = readFileSync(join(import.meta.dir, 'fixtures/Main.storyboard'), 'utf8');
	const add = (tag: string) => {
		const added = addObject(openDocument(text), 'Hvw-01-abc', tag);
		text = applyEdits(text, added.edits);
		return added.id;
	};
	const toolbar = add('toolbar');
	const item = openDocument(text).objects.get(toolbar).children[0].id;
	const tabs = add('tabBar');
	const controller = addScene(openDocument(text), 'collectionViewController');
	text = applyEdits(text, controller.edits);
	const color = { kind: 'rgb', r: 0.25, g: 0.5, b: 1, a: 1, space: 'sRGB' };
	await roundTrip('storyboard', text, {
		'Nbr-01-xyz': {
			titleFont: { kind: 'system', size: 19, weight: 'semibold' }, largeTitleColor: color,
			titleShadowX: -1, titleShadowY: 3, titleShadowColor: color,
			backIndicatorImage: 'star', backIndicatorTransitionMaskImage: 'heart',
			backIndicatorImageSource: 'system', backIndicatorTransitionMaskImageSource: 'system',
			standardAppearanceBackgroundColor: color, standardAppearanceShadowImage: 'Divider',
			scrollEdgeAppearanceBackgroundImage: 'hero', compactAppearanceShadowColor: color,
			compactScrollEdgeAppearanceBackgroundImage: 'heart', compactScrollEdgeAppearanceBackgroundImageSource: 'system',
			compactScrollEdgeAppearanceBackgroundImageSymbolScale: 'large', compactScrollEdgeAppearanceBackgroundImageMode: 'scaleAspectFit',
			standardAppearanceLargeTitleFont: { kind: 'boldSystem', size: 26 }, standardAppearanceLargeTitleShadowColor: color,
			compactAppearanceTitleShadowX: 2, compactAppearanceTitleShadowY: 1, compactAppearanceTitleColor: color,
		},
		[toolbar]: {
			standardAppearanceShadowColor: color, scrollEdgeAppearanceShadowImage: 'Toolbar',
			compactAppearanceBackgroundColor: color, compactScrollEdgeAppearanceBackgroundImage: 'Shadow',
			compactScrollEdgeAppearanceBackgroundImageMode: 'scaleAspectFill',
		},
		[tabs]: {
			backgroundImage: 'Tabs', shadowImage: 'Border', selectionIndicatorImage: 'star',
			selectionIndicatorImageSource: 'system', selectedImageTintColor: color,
			standardAppearanceBackgroundColor: color, scrollEdgeAppearanceShadowImage: 'Bottom',
		},
		[item]: { changesSelectionAsPrimaryAction: true, hidden: true, customClass: 'ToolItem', customModule: 'Demo', customModuleProvider: 'target' },
		[controller.id]: { clearsSelectionOnViewWillAppear: false },
		'Tbl-01-jkl': { sectionIndexColor: color, sectionIndexBackgroundColor: color, sectionIndexTrackingBackgroundColor: color },
	});
}, 30000);

test.skipIf(!hasIbtool)('ibtool preserves the original typography across plain and attributed format changes', async () => {
	let text = readFileSync(join(import.meta.dir, 'fixtures/Cell.xib'), 'utf8');
	const label = 'Xlb-01-def';
	const add = (kind: string) => {
		const result = addObject(openDocument(text), 'Xvw-01-abc', kind);
		text = applyEdits(text, result.edits);
		return result.id;
	};
	const input = add('textField'), body = add('textView'), button = add('button');
	const red = { kind: 'rgb', r: 1, g: 0, b: 0, a: 1, space: 'sRGB' };
	const green = { kind: 'system', name: 'systemGreenColor' };
	const semibold = { kind: 'system', size: 23, weight: 'semibold' };
	const plain = {
		[label]: { text: 'Name', font: semibold, textColor: red, textAlignment: 'right', lineBreakMode: 'tailTruncation' },
		[input]: { text: 'Search', font: { kind: 'boldSystem', size: 13 }, textColor: green, textAlignment: 'center' },
		[body]: { text: 'One\nTwo & More', font: { kind: 'custom', name: 'HelveticaNeue', size: 16 }, textColor: red, textAlignment: 'right' },
		[button]: {
			title: 'Continue', titleColor: green, font: semibold, configurationStyle: 'plain',
			configurationTitle: 'Go', configurationTitleFont: { kind: 'system', size: 18, weight: 'medium' },
			configurationSubtitle: 'Details', configurationSubtitleFont: { kind: 'boldSystem', size: 13 }, configurationBaseForeground: red,
		},
	};
	for (const [id, properties] of Object.entries(plain)) {
		for (const [key, value] of Object.entries(properties)) {
			const doc = openDocument(text);
			text = applyEdits(text, setField(doc, doc.objects.get(id), key, value));
		}
	}
	const formats = (format: string) => ({
		[label]: { textFormat: format }, [input]: { textFormat: format }, [body]: { textFormat: format },
		[button]: { titleFormat: format, configurationTitleFormat: format, configurationSubtitleFormat: format },
	});
	const fields = (doc: ReturnType<typeof openDocument>, id: string) =>
		Object.fromEntries(inspect(doc, id)!.sections.flatMap(section => section.fields.map(field => [field.id, field.value])));
	const styled = await roundTrip('xib', text, formats('attributed'));
	expect(fields(styled, label)).toMatchObject({
		textRun0Text: 'Name', textRun0FontName: '.AppleSystemUIFontDemi', textRun0FontSize: 23,
		textRun0Color: red, textRun0Alignment: 'right', textRun0LineBreakMode: 'truncatingTail',
	});
	expect(fields(styled, input)).toMatchObject({ textRun0FontName: '.AppleSystemUIFontBold', textRun0FontSize: 13, textRun0Color: green, textRun0Alignment: 'center' });
	expect(fields(styled, body)).toMatchObject({ textRun0Text: 'One\nTwo & More', textRun0FontName: 'HelveticaNeue', textRun0FontSize: 16, textRun0Color: red, textRun0Alignment: 'right' });
	expect(fields(styled, button)).toMatchObject({
		titleRun0Text: 'Continue', titleRun0Color: green, titleRun0FontName: '.AppleSystemUIFontDemi', titleRun0FontSize: 23,
		configurationTitleRun0FontName: '.AppleSystemUIFontMedium', configurationTitleRun0FontSize: 18, configurationTitleRun0Color: red,
		configurationSubtitleRun0FontName: '.AppleSystemUIFontBold', configurationSubtitleRun0FontSize: 13,
	});
	const restored = await roundTrip('xib', styled.text, formats('plain'));
	for (const [id, properties] of Object.entries(plain)) expect(fields(restored, id)).toMatchObject(properties);
}, 30000);

test.skipIf(!hasIbtool)('ibtool reopens attributed labels, controls and independently edited text runs', async () => {
	let text = readFileSync(join(import.meta.dir, 'fixtures/Main.storyboard'), 'utf8');
	const add = (kind: string, parent = 'Hvw-01-abc') => {
		const result = addObject(openDocument(text), parent, kind);
		text = applyEdits(text, result.edits);
		return result.id;
	};
	const set = (id: string, field: string, value: string | number) => {
		const doc = openDocument(text);
		text = applyEdits(text, setField(doc, doc.objects.get(id), field, value));
	};
	const label = add('label');
	const input = add('textField');
	const body = add('textView');
	const refresh = add('refreshControl', 'Tbl-01-jkl');
	const button = add('button');
	set(label, 'text', 'Hello World');
	set(label, 'textFormat', 'attributed');
	set(label, 'textRun0Split', 6);
	set(input, 'text', 'User Name');
	set(body, 'text', 'A\nB');
	await roundTrip('storyboard', text, {
		[label]: {
			text: 'Hello World', textFormat: 'attributed', textRun0Text: 'Hello ', textRun1Text: 'World',
			textRun0FontName: 'HelveticaNeue-Bold', textRun0FontSize: 19, textRun1FontName: 'HelveticaNeue', textRun1FontSize: 16,
			textRun1Color: { kind: 'rgb', r: 0.25, g: 0.5, b: 1, a: 1, space: 'sRGB' },
			textRun1Kern: 1.5, textRun1BaselineOffset: 3, textRun1Underline: true, textRun1Strikethrough: true,
			textRun1Expansion: 0.5, textRun1Obliqueness: 0.25, textRun1Ligature: false, textRun1StrokeWidth: -1.5,
			textRun1StrokeColor: { kind: 'rgb', r: 0.5, g: 0.5, b: 1, a: 1, space: 'sRGB' },
			textRun1UnderlineColor: { kind: 'rgb', r: 1, g: 0.5, b: 1, a: 1, space: 'sRGB' },
			textRun1StrikethroughColor: { kind: 'rgb', r: 0.5, g: 1, b: 1, a: 1, space: 'sRGB' },
			textRun1Alignment: 'center', textRun1LineBreakMode: 'truncatingTail', textRun1BaseWritingDirection: 'leftToRight',
			textRun1LineSpacing: 2, textRun1ParagraphSpacing: 3, textRun1ParagraphSpacingBefore: 4,
			textRun1FirstLineHeadIndent: 4, textRun1HeadIndent: 1, textRun1TailIndent: -1,
			textRun1MinimumLineHeight: 10, textRun1MaximumLineHeight: 30, textRun1LineHeightMultiple: 1.25,
		},
		[input]: { textFormat: 'attributed', text: 'User Name', textRun0FontName: '.AppleSystemUIFont', textRun0FontSize: 17 },
		[body]: { textFormat: 'attributed', text: 'A\nB', textRun0FontName: 'HelveticaNeue', textRun0FontSize: 15 },
		[button]: {
			titleFormat: 'attributed', title: 'Button', titleRun0FontName: 'HelveticaNeue', titleRun0FontSize: 16,
			configurationTitle: 'Primary', configurationTitleFormat: 'attributed', configurationTitleRun0FontSize: 18,
			configurationSubtitle: 'Secondary', configurationSubtitleFormat: 'attributed', configurationSubtitleRun0FontSize: 13,
		},
		[refresh]: { title: 'Reload', titleRun0FontName: 'HelveticaNeue', titleRun0FontSize: 14 },
	});
}, 30000);

test.skipIf(!hasIbtool)('ibtool reopens navigation items, back titles and controller presentation', async () => {
	let text = newStoryboard();
	const home = openDocument(text).initialViewController!;
	const changes: Record<string, Record<string, unknown>> = {
		[home]: { modalPresentationStyle: 'pageSheet', modalTransitionStyle: 'crossDissolve', definesPresentationContext: true },
	};
	for (const tag of ['viewController', 'tableViewController', 'collectionViewController']) {
		const scene = addScene(openDocument(text), tag);
		text = applyEdits(text, scene.edits);
		const item = addObject(openDocument(text), scene.id, 'navigationItem');
		text = applyEdits(text, item.edits);
		changes[scene.id] = { modalPresentationStyle: tag === 'viewController' ? 'custom' : 'automatic', modalTransitionStyle: 'coverVertical' };
		changes[item.id] = {
			title: 'Details', prompt: 'Prompt', largeTitleDisplayMode: 'always', leftItemsSupplementBackButton: true,
			style: tag === 'viewController' ? 'editor' : tag === 'tableViewController' ? 'browser' : 'navigator',
			backButtonTitle: 'Previous', customClass: 'ProjectItem', customModule: 'Demo', customModuleProvider: 'target',
		};
	}
	const doc = await roundTrip('storyboard', text, changes);
	expect(doc.duplicates).toBeUndefined();
}, 30000);

test.skipIf(!hasIbtool)('ibtool reopens button groups, controller toolbars and individual item bindings', async () => {
	let text = readFileSync(join(import.meta.dir, 'fixtures/Main.storyboard'), 'utf8');
	const nav = 'Nvi-01-wxy';
	const right = addObject(openDocument(text), nav, 'barButtonItem');
	text = applyEdits(text, right.edits);
	const source = openDocument(text);
	text = applyEdits(text, setField(source, source.objects.get(right.id), 'title', ''));
	const doc = await roundTrip('storyboard', text, {
		[nav]: { leftBarButtonCount: 1, rightBarButtonCount: 3, backButtonTitle: 'Home' },
		[right.id]: { systemItem: 'save', style: 'done' },
		'Hom-e1-vc1': { toolbarButtonCount: 2 },
		'Det-a1-vc2': { toolbarButtonCount: 1 },
	});
	expect(doc.objects.get(right.id).parent.id).toBe(nav);
	expect(doc.objects.get(nav).children.filter(item => item.tag === 'barButtonItem')).toHaveLength(5);
	expect(doc.duplicates).toBeUndefined();
}, 30000);

test.skipIf(!hasIbtool)('ibtool keeps lazy text, detail and image slots in built-in table cells', async () => {
	let text = readFileSync(join(import.meta.dir, 'fixtures/Main.storyboard'), 'utf8');
	const row = () => {
		const next = addObject(openDocument(text), 'Tbl-01-jkl', 'tableViewCell');
		text = applyEdits(text, next.edits);
		return next.id;
	};
	const basic = row();
	const value = row();
	const pair = row();
	const doc = await roundTrip('storyboard', text, {
		'Cel-01-pqr': {
			style: 'IBUITableViewCellStyleSubtitle', cellText: 'Title', cellDetailText: 'Subtitle',
			cellDetailTextColor: { kind: 'system', name: 'systemBlueColor' },
			cellImage: 'heart', cellImageSource: 'system', cellImageSymbolScale: 'small',
		},
		[basic]: { style: 'IBUITableViewCellStyleDefault', cellText: 'Name', cellImage: 'Logo' },
		[value]: { style: 'IBUITableViewCellStyleValue1', cellText: 'Count', cellDetailText: '12' },
		[pair]: { style: 'IBUITableViewCellStyleValue2', cellText: 'Name', cellDetailText: 'Value' },
	});
	expect(doc.duplicates).toBeUndefined();
}, 30000);

test.skipIf(!hasIbtool)('ibtool keeps an explicit initial scene and a storyboard without an entry point', async () => {
	let source = newStoryboard();
	const initial = openDocument(source);
	const id = initial.initialViewController!;
	const second = addScene(initial, 'viewController');
	source = applyEdits(source, second.edits);
	const named = openDocument(source);
	source = applyEdits(source, setField(named, named.objects.get(id), 'storyboardIdentifier', 'First'));
	source = applyEdits(source, setInitial(openDocument(source), second.id));
	const selected = await roundTrip('storyboard', source, {});
	expect(selected.initialViewController).toBe(second.id);
	const cleared = applyEdits(selected.text, setInitial(selected, second.id, false));
	const reopened = await roundTrip('storyboard', cleared, {});
	expect(reopened.initialViewController).toBeUndefined();
	expect(reopened.scenes).toHaveLength(2);
}, 30000);

test.skipIf(!hasIbtool)('ibtool keeps simulated bars separate from navigation bars and a gesture edge mask', async () => {
	let text = readFileSync(join(import.meta.dir, 'fixtures/Main.storyboard'), 'utf8');
	const gesture = addObject(openDocument(text), 'Hvw-01-abc', 'screenEdgePanGestureRecognizer');
	text = applyEdits(text, gesture.edits);
	await roundTrip('storyboard', text, {
		'Nv1-aB-c2d': { simulatedStatusBar: 'darkContent', simulatedTopBar: 'none', simulatedBottomBar: 'toolbar', simulatedBottomBarStyle: 'black' },
		'Hom-e1-vc1': {
			simulatedStatusBar: 'lightContent', simulatedTopBar: 'navigationBar', simulatedTopBarStyle: 'black',
			simulatedTopBarPrompted: false, simulatedTopBarTranslucent: false, simulatedBottomBar: 'tabBar', simulatedBottomBarTranslucent: false,
		},
		'Det-a1-vc2': { simulatedStatusBar: 'none', simulatedTopBar: 'inferred', simulatedBottomBar: 'none' },
		[gesture.id]: { edgeLeft: true, edgeTop: true, edgeRight: true, edgeBottom: true },
	});
}, 30000);

test.skipIf(!hasIbtool)('ibtool retains a controller freeform size and accepts the switch back to inferred', async () => {
	const source = newStoryboard();
	const doc = openDocument(source);
	const id = doc.initialViewController!;
	const freeform = { simulatedSizeMode: 'freeform', freeformSizeWidth: 570, freeformSizeHeight: 750 };
	await roundTrip('storyboard', source, { [id]: freeform });
	const converted = applyEdits(source, setField(doc, doc.objects.get(id), 'simulatedSizeMode', 'freeform'));
	await roundTrip('storyboard', converted, { [id]: { simulatedSizeMode: 'inferred' } });
}, 30000);

test.skipIf(!hasIbtool)('ibtool preserves control interactions, search positions, password rules and line break strategies through reset', async () => {
	let text = readFileSync(join(import.meta.dir, 'fixtures/Main.storyboard'), 'utf8');
	const add = (kind: string, parent = 'Hvw-01-abc') => {
		const result = addObject(openDocument(text), parent, kind);
		text = applyEdits(text, result.edits);
		return result.id;
	};
	const input = add('textField'), search = add('searchBar'), editor = add('textView'), readOnly = add('textView');
	const segmented = add('segmentedControl'), collection = add('collectionView'), toolbar = add('toolbar');
	const barItem = openDocument(text).objects.get(toolbar).children.find(child => child.tag === 'barButtonItem').id;
	const changed: Record<string, Record<string, unknown>> = {
		'Btn-01-xyz': { toolTip: 'Open & Edit', pointerInteractionEnabled: true, springLoaded: true },
		'Tbl-01-jkl': { springLoaded: true },
		[barItem]: { springLoaded: true },
		[collection]: { springLoaded: true },
		[segmented]: { springLoaded: true, toolTip: 'Choose' },
		[editor]: { findInteractionEnabled: true },
		[readOnly]: { editable: false, findInteractionEnabled: true },
		[input]: { toolTip: 'Choose\nPassword', secureTextEntry: true, passwordRules: 'minlength: 12; required: upper;' },
		[search]: {
			enabled: false, searchTextPositionMode: 'custom', searchTextPositionX: 4, searchTextPositionY: -2,
			searchFieldBackgroundPositionMode: 'custom', searchFieldBackgroundPositionX: 1, searchFieldBackgroundPositionY: 3,
		},
	};
	const defaults: typeof changed = {
		'Btn-01-xyz': { toolTip: '', pointerInteractionEnabled: false, springLoaded: false },
		'Tbl-01-jkl': { springLoaded: false },
		[barItem]: { springLoaded: false },
		[collection]: { springLoaded: false },
		[segmented]: { springLoaded: false, toolTip: '' },
		[editor]: { findInteractionEnabled: false },
		[readOnly]: { findInteractionEnabled: false, editable: true },
		[input]: { toolTip: '', passwordRules: '', secureTextEntry: false },
		[search]: { enabled: true, searchTextPositionMode: 'default', searchFieldBackgroundPositionMode: 'default' },
	};
	for (const kind of ['switch', 'slider', 'datePicker', 'stepper', 'pageControl', 'colorWell', 'refreshControl']) {
		const id = add(kind, kind === 'refreshControl' ? 'Tbl-01-jkl' : undefined);
		changed[id] = { toolTip: 'Help' };
		defaults[id] = { toolTip: '' };
	}
	for (const lineBreakStrategy of ['none', 'pushOut', 'hangulWordPriority', 'hangulWordPriorityAndPushOut']) {
		const id = add('label');
		changed[id] = { lineBreakStrategy, showsExpansionTextWhenTruncated: true, adjustsLetterSpacingToFitWidth: true };
		defaults[id] = { lineBreakStrategy: 'standard', showsExpansionTextWhenTruncated: false, adjustsLetterSpacingToFitWidth: false };
	}
	const styled = await roundTrip('storyboard', text, changed);
	const restored = await roundTrip('storyboard', styled.text, defaults);
	for (const key of ['passwordRules', 'lineBreakStrategy', 'searchTextPositionAdjustment', 'searchFieldBackgroundPositionAdjustment']) {
		expect(restored.text).not.toContain(`key="${key}"`);
	}
}, 30000);

test.skipIf(!hasIbtool)('ibtool preserves the slider value and preferred behavioral style on Catalyst controls', async () => {
	const original = openDocument(newStoryboard());
	const slider = addObject(original, original.initialViewController!, 'slider');
	const text = applyEdits(original.text, slider.edits);
	const changed = await roundTrip('storyboard', text, { [slider.id]: { preferredBehavioralStyle: 'mac', value: 0.625 } });
	const reset = await roundTrip('storyboard', changed.text, { [slider.id]: { preferredBehavioralStyle: 'automatic' } });
	expect(Number(attr(reset.objects.get(slider.id)!.el, 'value'))).toBe(0.625);
	expect(attr(reset.objects.get(slider.id)!.el, 'preferredBehavioralStyle')).toBeUndefined();
}, 30000);

test.skipIf(!hasIbtool)('ibtool reopens segment changes, text input traits, date, stepper, search and scroll settings in a XIB', async () => {
	let text = readFileSync(join(import.meta.dir, 'fixtures/Cell.xib'), 'utf8');
	const add = (kind: string) => {
		const result = addObject(openDocument(text), 'Xvw-01-abc', kind);
		text = applyEdits(text, result.edits);
		return result.id;
	};
	const segmented = add('segmentedControl');
	const input = add('textField');
	const scroll = add('scrollView');
	const textView = add('textView');
	const controls = ['stepper', 'datePicker', 'searchBar'].map((tag, index) => `
                <${tag} fixedFrame="YES" translatesAutoresizingMaskIntoConstraints="NO" id="Ex${index}-ab-xyz">
                    <rect key="frame" x="10" y="5" width="180" height="44"/>
                    <autoresizingMask key="autoresizingMask" flexibleMaxX="YES" flexibleMaxY="YES"/>
                </${tag}>`);
	text = text.replace('</subviews>', controls.join('') + '\n            </subviews>');
	await roundTrip('xib', text, {
		[segmented]: { segmentCount: 3, segment0Title: 'Wide', segment0Width: 40, segment0OffsetY: 2, segment1Enabled: false, segment2Title: 'Third', selectedSegmentIndex: 2 },
		[input]: { spellCheckingType: 'no', enablesReturnKeyAutomatically: true, secureTextEntry: true, smartQuotesType: 'no', returnKeyType: 'done' },
		[textView]: { text: 'Quoted & multiline\ntext', editable: false, detectLink: true, allowsEditingTextAttributes: true, smartDashesType: 'no' },
		[scroll]: { alwaysBounceHorizontal: true, indicatorStyle: 'white', scrollIndicatorInsets: { top: 5, leading: 2, bottom: 4, trailing: 9 } },
		'Ex0-ab-xyz': { value: 20, minimumValue: 1, maximumValue: 50, stepValue: 2, autorepeat: false, wraps: true },
		'Ex1-ab-xyz': { datePickerMode: 'dateAndTime', style: 'compact', date: '2026-01-01T00:00:00Z', minuteInterval: 15 },
		'Ex2-ab-xyz': { searchBarStyle: 'minimal', showsScopeBar: true, scopeButtonTitles: 'Current\nArchived', selectedScopeButtonIndex: 1 },
		'Xsw-01-ghi': { enabled: false, title: 'Notify' },
	});
}, 30000);

test.skipIf(!hasIbtool)('ibtool reopens nested web, calendar, visual effect, layout and gesture fields', async () => {
	let text = readFileSync(join(import.meta.dir, 'fixtures/Cell.xib'), 'utf8');
	const view = (tag: string, id: string, kids = '') => `<${tag} fixedFrame="YES" translatesAutoresizingMaskIntoConstraints="NO" id="${id}"><rect key="frame" x="10" y="10" width="180" height="100"/><autoresizingMask key="autoresizingMask" flexibleMaxX="YES" flexibleMaxY="YES"/>${kids}</${tag}>`;
	text = text.replace('</subviews>', [
		view('wkWebView', 'Web-aa-xxx'),
		view('visualEffectView', 'Eff-aa-xxx', '<view key="contentView" contentMode="scaleToFill" id="Vew-aa-Qqq"><rect key="frame" x="0" y="0" width="180" height="100"/></view><blurEffect style="regular"/>'),
		view('datePicker', 'Dat-aa-xxx'),
		view('collectionView', 'Col-aa-xxx', '<collectionViewFlowLayout key="collectionViewLayout" id="Lyt-aa-xxx"/>'),
		view('button', 'Btn-aa-xxx', '<state key="normal" title="Press"/>'),
		'</subviews>',
	].join(''));
	text = text.replace('</objects>', '<pongPressGestureRecognizer id="Ges-aa-xxx"/><panGestureRecognizer id="Pan-aa-xxx"/></objects>');
	await roundTrip('xib', text, {
		'Web-aa-xxx': {
			allowsBackForwardNavigationGestures: true, allowsLinkPreview: false, customUserAgent: 'Demo',
			minimumFontSize: 12, javaScriptEnabled: false, javaScriptCanOpenWindowsAutomatically: true,
			allowsInlineMediaPlayback: true, allowsAirPlayForMediaPlayback: false, allowsPictureInPictureMediaPlayback: false,
			applicationNameForUserAgent: 'App', suppressesIncrementalRendering: true,
		},
		'Eff-aa-xxx': { vibrancyStyle: 'fill', blurStyle: 'systemThinMaterialDark' },
		'Dat-aa-xxx': { datePickerMode: 'countDownTimer', countDownDuration: 300, localeIdentifier: 'fr_FR' },
		'Lyt-aa-xxx': { itemSizeWidth: 40, itemSizeHeight: 42, headerReferenceSizeHeight: 27, sectionInset: { top: 4, bottom: 5, leading: 2, trailing: 3 } },
		'Btn-aa-xxx': { configurationTitleFont: { kind: 'system', size: 13 }, configurationSubtitleFont: { kind: 'boldSystem', size: 14 }, configurationContentInsets: { top: 1, leading: 2, bottom: 3, trailing: 4 } },
		'Ges-aa-xxx': { minimumPressDuration: 1, allowableMovement: 8, numberOfTouchesRequired: 2, delaysTouchesBegan: true },
		'Pan-aa-xxx': { cancelsTouchesInView: false, minimumNumberOfTouches: 2, maximumNumberOfTouches: 4 },
	});
}, 30000);

test.skipIf(!hasIbtool)('ibtool reopens page, media, split view and tab item properties', async () => {
	let text = readFileSync(join(import.meta.dir, 'fixtures/Main.storyboard'), 'utf8');
	const scene = (tag: string, index: number, children = '') => `
        <scene sceneID="Sce-0${index}-abc">
            <objects>
                <${tag} storyboardIdentifier="Scene${index}" id="Ctl-0${index}-abc" sceneMemberID="viewController">${children}</${tag}>
                <placeholder placeholderIdentifier="IBFirstResponder" id="Rsp-0${index}-abc" userLabel="First Responder" sceneMemberID="firstResponder"/>
            </objects>
        </scene>`;
	text = text.replace('</scenes>', [
		scene('pageViewController', 0),
		scene('avPlayerViewController', 1),
		scene('splitViewController', 2),
		scene('viewController', 3, '<tabBarItem key="tabBarItem" title="Overview" id="Tab-00-abc"/>'),
		'</scenes>',
	].join(''));
	await roundTrip('storyboard', text, {
		'Ctl-00-abc': { transitionStyle: 'scroll', spineLocation: 'none', navigationOrientation: 'vertical', title: 'Pages' },
		'Ctl-01-abc': { showsPlaybackControls: false, videoGravity: 'resizeAspectFill' },
		'Ctl-02-abc': { presentsWithGesture: false, primaryEdge: 'trailing', minimumPrimaryColumnWidth: 220, maximumPrimaryColumnWidth: 340 },
		'Tab-00-abc': { badgeValue: '42', imageInsets: { top: 2, leading: 1, bottom: 3, trailing: 4 }, titlePositionX: 3, titlePositionY: 2 },
	});
}, 30000);

test.skipIf(!hasIbtool)('ibtool preserves split columns, compact scenes and the matching display behavior', async () => {
	const source = newStoryboard();
	const { id, edits } = addScene(openDocument(source), 'splitViewController');
	const triple = await roundTrip('storyboard', applyEdits(source, edits), {
		[id]: { splitStyle: 'tripleColumn', separateCompactController: true, preferredSplitBehavior: 'displace', preferredDisplayMode: 'twoDisplace' },
	});
	expect(triple.objects.get(id).connections.map(c => c.relationship).sort()).toEqual([
		'compactViewController', 'detailViewController', 'masterViewController', 'supplementaryViewController',
	]);
	const double = await roundTrip('storyboard', triple.text, {
		[id]: { splitStyle: 'doubleColumn', separateCompactController: false, preferredSplitBehavior: 'tile', preferredDisplayMode: 'beside' },
	});
	expect(double.objects.get(id).connections.map(c => c.relationship).sort()).toEqual(['detailViewController', 'masterViewController']);
	expect(double.scenes.map(s => s.controller?.id)).toEqual(triple.scenes.map(s => s.controller?.id));
}, 30000);

test.skipIf(!hasIbtool)('ibtool reopens custom containment after wiring an existing navigation scene to a tab and a split column', async () => {
	let text = newStoryboard();
	const scene = (kind: string) => {
		const result = addScene(openDocument(text), kind);
		text = applyEdits(text, result.edits);
		return result.id;
	};
	const tabs = scene('tabBarController');
	const split = scene('splitViewController');
	const nav = scene('navigationController');
	const navLink = openDocument(text).objects.get(nav).connections[0];
	const oldRoot = navLink.destination;
	const newRoot = scene('tableViewController');
	text = applyEdits(text, setConnection(openDocument(text), navLink.id, 'destination', newRoot));
	for (const [from, to, relationship] of [[tabs, split, 'viewControllers'], [split, nav, 'compactViewController'], [tabs, oldRoot, 'viewControllers']]) {
		text = applyEdits(text, addSegue(openDocument(text), { from, to, kind: 'relationship', relationship }));
	}
	const doc = await roundTrip('storyboard', text, {});
	expect(doc.objects.get(nav).connections[0].destination).toBe(newRoot);
	expect(doc.objects.get(split).connections.find(c => c.relationship === 'compactViewController').destination).toBe(nav);
	expect(doc.objects.get(tabs).connections.map(c => c.destination).slice(-2)).toEqual([split, oldRoot]);
}, 30000);

test.skipIf(!hasIbtool)('ibtool preserves asymmetric physical and directional margins and the return to Default', async () => {
	const source = newStoryboard();
	const root = openDocument(source).scenes[0].controller.children.find(c => c.tag === 'view');
	const physical = { mode: 'fixed', top: 1, leading: 7, bottom: 3, trailing: 21 };
	const fixed = await roundTrip('storyboard', source, { [root.id]: { layoutMargins: physical } });
	expect(fixed.text).toContain('left="7" bottom="3" right="21"');
	const doc = openDocument(applyEdits(fixed.text, setField(fixed, fixed.objects.get(root.id), 'layoutMargins', { ...physical, mode: 'directional' })));
	const relative = await roundTrip('storyboard', doc.text, { [root.id]: { layoutMargins: { top: 4, leading: 7, bottom: 3, trailing: 21 } } });
	expect(relative.text).toContain('directionalLayoutMargins');
	const reset = await roundTrip('storyboard', applyEdits(relative.text, setField(relative, relative.objects.get(root.id), 'layoutMargins', '')), {});
	expect(reset.text).not.toMatch(/key="(directionalLayoutMargins|layoutMargins)"/);
}, 30000);

test.skipIf(!hasIbtool)('ibtool reopens preferred SF Symbol sizes, per-state weights, font and modern button configuration', async () => {
	let text = newStoryboard();
	const root = openDocument(text).scenes[0].controller.children.find(c => c.tag === 'view');
	const view = (kind: string) => {
		const added = addObject(openDocument(text), root.id, kind);
		text = applyEdits(text, added.edits);
		return added.id;
	};
	const photo = view('imageView'), classic = view('button'), modern = view('button');
	for (const [id, key, name] of [[photo, 'image', 'star.fill'], [classic, 'image', 'heart'], [classic, 'selectedImage', 'heart.fill'],
		[classic, 'disabledImage', 'heart'], [modern, 'configurationImage', 'paperplane']]) {
		const doc = openDocument(text);
		text = applyEdits(text, setField(doc, doc.objects.get(id), key + 'SystemName', name));
	}
	await roundTrip('storyboard', text, {
		[photo]: { image: 'star.fill', imageSource: 'system', symbolMode: 'pointSize', symbolPointSize: 27.5, symbolWeight: 'heavy', symbolScale: 'large' },
		[classic]: {
			image: 'heart', imageSource: 'system', symbolWeight: 'thin', symbolScale: 'default', adjustsImageSizeForAccessibilityContentSizeCategory: true,
			selectedImage: 'heart.fill', selectedImageSource: 'system', selectedSymbolMode: 'font', selectedSymbolFont: { kind: 'system', size: 22 },
			disabledImage: 'heart', disabledImageSource: 'system', disabledSymbolMode: 'font', disabledSymbolFont: { kind: 'style', style: 'UICTFontTextStyleCaption1' },
		},
		[modern]: { configurationImage: 'paperplane', configurationImageSource: 'system', configurationSymbolMode: 'pointSize', configurationSymbolPointSize: 24,
			configurationSymbolWeight: 'semibold', configurationSymbolScale: 'small' },
	});
}, 30000);

test.skipIf(!hasIbtool)('ibtool keeps center item groups with editable collapsed titles, overflow, customization and button styles', async () => {
	const source = readFileSync(join(import.meta.dir, 'fixtures/Main.storyboard'), 'utf8');
	const item = addObject(openDocument(source), 'Nvi-01-wxy', 'barButtonItemGroup');
	let text = applyEdits(source, item.edits);
	const button = addObject(openDocument(text), item.id, 'barButtonItem');
	text = applyEdits(text, button.edits);
	await roundTrip('storyboard', text, {
		'Nvi-01-wxy': { style: 'editor', customizationIdentifier: 'editor-tools' },
		[item.id]: { collapsedTitle: 'Format', shouldAlsoShowInOverflow: true, customizationDisposition: 'optional', customizationIdentifier: 'format-tools', itemCount: 2 },
		[button.id]: { title: 'Bold', style: 'done' },
	});
});

test.skipIf(!hasIbtool)('ibtool preserves image picker editing, inherited navigation and simulated metrics', async () => {
	const source = newStoryboard();
	const picker = addScene(openDocument(source), 'imagePickerController');
	const text = applyEdits(source, picker.edits);
	const bar = openDocument(text).objects.get(picker.id)!.children.find(item => item.tag === 'navigationBar');
	const doc = await roundTrip('storyboard', text, { [picker.id]: {
		allowsImageEditing: true, title: 'Choose', navigationBarHidden: true, toolbarHidden: false,
		hidesBarsOnSwipe: true, hidesBarsWhenKeyboardAppears: true, hidesBarsOnTap: true, hidesBarsWhenVerticallyCompact: true,
		simulatedSizeMode: 'freeform', freeformSizeWidth: 350, freeformSizeHeight: 520,
	} });
	expect(doc.objects.get(bar.id).parent.id).toBe(picker.id);
	expect(doc.initialViewController).toBe(openDocument(source).initialViewController);
});
