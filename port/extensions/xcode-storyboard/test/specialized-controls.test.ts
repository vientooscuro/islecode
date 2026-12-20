import { afterAll, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { capture } from '../lib/exec.js';
import { readReport } from '../lib/ibtool.js';
import { inspect } from '../lib/inspect.js';
import { openDocument } from '../lib/model.js';
import { setField } from '../lib/props.js';
import { addObject, addScene, kindsFor } from '../lib/structure.js';
import { newStoryboard } from '../lib/templates.js';
import { applyEdits } from '../lib/xml.js';
import { hasIbtool, scratch, warmUp } from './helpers';

warmUp();
const work = scratch();
afterAll(() => work.remove());

const tvStoryboard = () => newStoryboard()
	.replace('com.apple.InterfaceBuilder3.CocoaTouch.Storyboard.XIB', 'com.apple.InterfaceBuilder.AppleTV.Storyboard')
	.replace('iOS.CocoaTouch', 'AppleTV')
	.replace('identifier="iOS"', 'identifier="tvOS"')
	.replace(/<device [^>]+\/>/, '')
	.replace('width="393" height="852"', 'width="1920" height="1080"');

const iosOnly = [
	'switch', 'slider', 'stepper', 'datePicker', 'pickerView', 'toolbar', 'colorWell', 'wkWebView',
	'pasteControl', 'clLocationButton', 'arscnView', 'arskView', 'roomCaptureView',
];

test('the library and the host reject iOS-only views in Apple TV storyboards', () => {
	const ios = openDocument(newStoryboard());
	const tv = openDocument(tvStoryboard());
	expect(tv.kind).toBe('storyboard');
	expect(tv.platform).toBe('tvos');
	expect(tv.supported).toBe(true);
	const available = kindsFor(tv, tv.initialViewController!);
	expect(available).toContain('label');
	for (const tag of iosOnly) {
		expect(kindsFor(ios, ios.initialViewController!)).toContain(tag);
		expect(available).not.toContain(tag);
		expect(() => addObject(tv, tv.initialViewController!, tag)).toThrow(/cannot contain/);
	}
	const table = addScene(tv, 'tableViewController');
	const withTable = openDocument(applyEdits(tv.text, table.edits));
	expect(kindsFor(withTable, table.id)).toContain('tableViewCell');
	expect(() => addObject(withTable, table.id, 'refreshControl')).toThrow(/cannot contain/);
});

function add(doc: ReturnType<typeof openDocument>, tag: string) {
	const { id, edits } = addObject(doc, doc.initialViewController!, tag, { x: 15, y: 30 });
	return { id, doc: openDocument(applyEdits(doc.text, edits)) };
}

function values(doc: ReturnType<typeof openDocument>, id: string) {
	const fields = inspect(doc, id)!.sections.flatMap(section => section.fields);
	return Object.fromEntries(fields.map(field => [field.id, field.value]));
}

function change(doc: ReturnType<typeof openDocument>, id: string, key: string, value: unknown) {
	const edits = setField(doc, doc.objects.get(id), key, value);
	return openDocument(applyEdits(doc.text, edits));
}

async function reopen(name: string, text: string) {
	const file = work.write(name + '.storyboard', text);
	const written = join(work.dir, name + '-written.storyboard');
	const compiled = join(work.dir, name + '.storyboardc');
	const result = await capture('xcrun', ['ibtool', '--errors', '--warnings', '--notices', '--write', written, '--compile', compiled, file]);
	expect(result.code, result.stdout + result.stderr).toBe(0);
	expect(existsSync(compiled)).toBe(true);
	expect(readReport(result.stdout)).toEqual({ issues: [] });
	return openDocument(readFileSync(written, 'utf8'));
}

const margins = { top: 8, leading: 9, bottom: 11, trailing: 14 };

test('scroll content insets are available only in a document without Auto Layout', () => {
	const { doc, id } = add(openDocument(newStoryboard()), 'scrollView');
	expect(values(doc, id)).not.toHaveProperty('contentInset');
	expect(() => change(doc, id, 'contentInset', margins)).toThrow(/property/);
	const manual = openDocument(doc.text.replace('useAutolayout="YES"', 'useAutolayout="NO"'));
	const inset = change(manual, id, 'contentInset', margins);
	expect(values(inset, id).contentInset).toEqual(margins);
	expect(change(inset, id, 'contentInset', '').text).toBe(manual.text);
});

test('Mac Style, WebKit selection and the SceneKit renderer can all return to the document default', () => {
	for (const [tag, field, xml, value] of [
		['button', 'configurationMacStyle', 'macIdiomStyle', 'borderless'],
		['wkWebView', 'selectionGranularity', 'selectionGranularity', 'character'],
		['sceneKitView', 'preferredRenderingAPI', 'preferredRenderingAPI', '1'],
	]) {
		const { doc, id } = add(openDocument(newStoryboard()), tag);
		const start = tag === 'button' ? change(doc, id, 'configurationMode', 'configured') : doc;
		const edited = change(start, id, field, value);
		expect(edited.text).toContain(`${xml}="${value}"`);
		expect(values(edited, id)[field]).toBe(value);
		expect(() => change(edited, id, field, 'unsupported')).toThrow();
		expect(change(edited, id, field, '').text).toBe(start.text);
	}
	const scene = add(openDocument(newStoryboard()), 'sceneKitView');
	expect(values(scene.doc, scene.id).loops).toBe(true);
	const button = add(openDocument(tvStoryboard()), 'button');
	expect(values(button.doc, button.id)).not.toHaveProperty('configurationMacStyle');
});

test.skipIf(!hasIbtool)('ibtool keeps Mac appearance, SceneKit API, selection and manual insets', async () => {
	let doc = openDocument(newStoryboard().replace('useAutolayout="YES"', 'useAutolayout="NO"')
		.replace('useSafeAreas="YES"', 'useSafeAreas="NO"').replace(/<viewLayoutGuide [^>]+\/>/, ''));
	const checks = new Map<string, Record<string, unknown>>();
	for (const [tag, edits] of Object.entries({
		button: { configurationMode: 'configured', configurationMacStyle: 'borderlessTinted' },
		wkWebView: { selectionGranularity: 'character' },
		sceneKitView: { preferredRenderingAPI: '1', loops: false },
		arscnView: { preferredRenderingAPI: '2', loops: false },
		scrollView: { contentInset: margins }, textView: { contentInset: margins },
	})) {
		const added = add(doc, tag);
		doc = added.doc;
		checks.set(added.id, edits);
		for (const [key, value] of Object.entries(edits)) doc = change(doc, added.id, key, value);
	}
	const result = await reopen('RenderingOptions', doc.text);
	for (const [id, settings] of checks) expect(values(result, id)).toMatchObject(settings);
}, 30000);

test('the Paste Control target picker uses local responders and edits a single outlet', () => {
	const button = add(openDocument(newStoryboard()), 'pasteControl');
	const field = add(button.doc, 'textField');
	const view = add(field.doc, 'textView');
	const added = addScene(view.doc, 'viewController');
	const doc = openDocument(applyEdits(view.doc.text, added.edits));
	const target = (d: typeof doc) => inspect(d, button.id)!.sections.flatMap(s => s.fields).find(f => f.id === 'pasteTarget');
	expect(target(doc)?.values).toContain(field.id);
	expect(target(doc)?.values).not.toContain(button.id);
	expect(target(doc)?.values).not.toContain(added.id);
	expect(() => change(doc, button.id, 'pasteTarget', added.id)).toThrow();
	const first = change(doc, button.id, 'pasteTarget', field.id);
	const link = first.objects.get(button.id)!.connections[0];
	expect(link).toMatchObject({ kind: 'outlet', property: 'target', destination: field.id });
	const last = change(first, button.id, 'pasteTarget', view.id);
	expect(target(last)?.value).toBe(view.id);
	expect(last.objects.get(button.id)!.connections).toHaveLength(1);
	expect(last.connections.get(link.id)!.destination).toBe(view.id);
	expect(change(last, button.id, 'pasteTarget', '').text).toBe(doc.text);
	const duplicate = openDocument(first.text.replace('</connections>', '<outlet property="target" id="dup" destination="' + view.id + '"/></connections>'));
	expect(target(duplicate)).toBeUndefined();
	const launch = openDocument(doc.text.replace('<document ', '<document launchScreen="YES" '));
	expect(target(launch)).toBeUndefined();
});

test.skipIf(!hasIbtool)('ibtool preserves the paste target after reconnecting to another responder', async () => {
	const paste = add(openDocument(newStoryboard()), 'pasteControl');
	const label = add(paste.doc, 'textField');
	const view = add(label.doc, 'textView');
	const one = change(view.doc, paste.id, 'pasteTarget', label.id);
	const two = change(one, paste.id, 'pasteTarget', view.id);
	expect(values(await reopen('PasteTarget', two.text), paste.id).pasteTarget).toBe(view.id);
}, 30000);

const views: Record<string, { cls: string; changes: Record<string, unknown> }> = {
	control: { cls: 'UIControl', changes: { enabled: false, highlighted: true, contentHorizontalAlignment: 'leading' } },
	pasteControl: { cls: 'UIPasteControl', changes: {
		displayMode: 'iconOnly', cornerStyle: 'fixed', cornerRadius: 8.5, toolTip: 'Paste Here', selected: true,
	} },
	clLocationButton: { cls: 'CLLocationButton', changes: {
		icon: 'arrowOutline', label: 'shareCurrentLocation', fontSize: 17.5, cornerRadius: 11, toolTip: 'Location',
	} },
	arView: { cls: 'ARView', changes: { enableRayTracedShadows: true } },
	roomCaptureView: { cls: 'RoomCaptureView', changes: { modelEnabled: true } },
	arscnView: { cls: 'ARSCNView', changes: {
		sceneName: 'Space.scn', playing: true, allowsCameraControl: true, jitteringEnabled: true, autoenablesDefaultLighting: true,
		wantsMultisampling: true,
	} },
	arskView: { cls: 'ARSKView', changes: {
		sceneName: 'Crew.sks', preferredFramesPerSecond: 24, paused: true, asynchronous: false, allowsTransparency: true,
		ignoresSiblingOrder: true, shouldCullNonVisibleNodes: false,
	} },
};

test('specialized controls are leaf views and cannot be inserted on the launch screen', () => {
	const doc = openDocument(newStoryboard());
	const launch = openDocument(doc.text.replace('<document ', '<document launchScreen="YES" '));
	for (const [tag, { cls }] of Object.entries(views)) {
		const added = add(doc, tag);
		expect(kindsFor(added.doc, added.id)).not.toContain('view');
		expect(inspect(added.doc, added.id)?.cls).toBe(cls);
		expect(() => add(launch, tag)).toThrow(/cannot contain/);
	}
	const sprite = add(doc, 'arskView');
	expect(values(sprite.doc, sprite.id)).toMatchObject({ paused: false, asynchronous: true, shouldCullNonVisibleNodes: true });
	expect(() => change(sprite.doc, sprite.id, 'preferredFramesPerSecond', -1)).toThrow(/number/);
});

test('location buttons require an icon or label, including when a selection is reset to its default', () => {
	const { doc, id } = add(openDocument(newStoryboard()), 'clLocationButton');
	expect(values(doc, id)).toMatchObject({ icon: 'arrowFilled', label: 'currentLocation' });
	const noLabel = change(doc, id, 'label', 'none');
	expect(() => change(noLabel, id, 'icon', 'none')).toThrow(/icon or a label/);
	expect(() => change(noLabel, id, 'icon', '')).toThrow(/icon or a label/);
	const noIcon = change(doc, id, 'icon', '');
	expect(values(noIcon, id).icon).toBe('none');
	expect(() => change(noIcon, id, 'label', 'none')).toThrow(/icon or a label/);
	expect(() => change(noIcon, id, 'label', '')).toThrow(/icon or a label/);
	expect(() => change(doc, id, 'icon', 'arrow')).toThrow();
	expect(() => change(doc, id, 'fontSize', -1)).toThrow();
});

test('Paste Control preserves existing colors and does not offer fields that ibtool drops or conflates', () => {
	const added = add(openDocument(newStoryboard()), 'pasteControl');
	const { id } = added;
	expect(values(added.doc, id)).toMatchObject({ displayMode: 'iconAndLabel', cornerStyle: 'dynamic' });
	const colors = '<color key="baseBackgroundColor" systemColor="systemBlueColor"/><color key="baseForegroundColor" systemColor="systemRedColor"/>';
	const doc = openDocument(added.doc.text.replace('</pasteControl>', colors + '</pasteControl>'));
	const fields = inspect(doc, id)!.sections.flatMap(section => section.fields);
	expect(fields.some(field => /Base (Background|Foreground)/.test(field.label))).toBe(false);
	expect(() => change(doc, id, 'displayMode', 'arrowAndLabel')).toThrow();
	expect(() => change(doc, id, 'cornerRadius', -0.5)).toThrow();
	const edited = change(doc, id, 'displayMode', 'labelOnly');
	expect(edited.text).toContain(colors);
	expect(values(edited, id).displayMode).toBe('labelOnly');
	expect(setField(edited, edited.objects.get(id), 'displayMode', 'labelOnly')).toEqual([]);
});

test.skipIf(!hasIbtool)('ibtool reopens a tvOS storyboard with a generic control and a RealityKit view', async () => {
	const first = add(openDocument(tvStoryboard()), 'control');
	const second = add(change(first.doc, first.id, 'enabled', false), 'arView');
	const written = await reopen('TV', second.doc.text);
	expect(written.kind).toBe('storyboard');
	expect(written.platform).toBe('tvos');
	expect(values(written, first.id).enabled).toBe(false);
	expect(written.objects.get(second.id)?.tag).toBe('arView');
	expect(() => change(written, second.id, 'enableRayTracedShadows', true)).toThrow();
}, 30000);

test.skipIf(!hasIbtool)('ibtool preserves specialized views and their edited properties when reopening a storyboard', async () => {
	let doc = openDocument(newStoryboard());
	const ids = new Map<string, string>();
	for (const [tag, { changes }] of Object.entries(views)) {
		const added = add(doc, tag);
		ids.set(tag, added.id);
		doc = added.doc;
		for (const [key, value] of Object.entries(changes)) doc = change(doc, added.id, key, value);
	}
	const written = await reopen('Controls', doc.text);
	for (const [tag, id] of ids) {
		const { cls, changes } = views[tag];
		expect(written.objects.get(id)?.tag).toBe(tag);
		expect(inspect(written, id)?.cls).toBe(cls);
		expect(values(written, id)).toMatchObject(changes);
	}
}, 30000);

test('legacy web view playback and pagination are distinct from WebKit configuration', () => {
	let text = '<document targetRuntime="iOS.CocoaTouch"><objects><webView id="legacy"/><wkWebView id="modern"/></objects></document>';
	const fields = (id: string) => inspect(openDocument(text), id)!.sections.flatMap(s => s.fields);
	const change = (key: string, value: unknown) => {
		const model = openDocument(text);
		text = applyEdits(text, setField(model, model.objects.get('legacy'), key, value));
	};
	expect(fields('legacy').find(f => f.id === 'allowsInlineMediaPlayback')?.value).toBe(true);
	expect(fields('modern').find(f => f.id === 'paginationMode')).toBeUndefined();
	for (const [key, value] of Object.entries({ allowsInlineMediaPlayback: false, mediaPlaybackAllowsAirPlay: false,
		paginationMode: 'leftToRight', paginationBreakingMode: 'column', pageLength: 304.5, gapBetweenPages: 14 })) {
		change(key, value);
		expect(fields('legacy').find(f => f.id === key)?.value).toBe(value);
	}
	expect(() => change('pageLength', -1)).toThrow();
	expect(() => change('paginationMode', 'unknown')).toThrow();
	change('paginationMode', 'unpaginated');
	expect(text).not.toContain('paginationMode=');
	expect(text).toContain('pageLength="304.5"');
});

test('a legacy search display controller is an auxiliary object, never the presenting scene', () => {
	const text = newStoryboard().replace('<objects>', '<objects><searchDisplayController id="legacy"/>');
	const doc = openDocument(text);
	const item = doc.objects.get('legacy');
	expect(item.kind).toBe('object');
	expect(doc.scenes[0].controller?.id).toBe(doc.initialViewController);
	const result = applyEdits(text, setField(doc, item, 'searchResultsTitle', 'Hits'));
	expect(result).toContain('searchResultsTitle="Hits"');
	expect(inspect(doc, 'legacy')!.size).toBeUndefined();
});
