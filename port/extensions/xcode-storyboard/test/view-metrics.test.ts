import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { inspect } from '../lib/inspect.js';
import { openDocument } from '../lib/model.js';
import { documentScenes, sceneOutline, segueArrows } from '../lib/outline.js';
import { setField } from '../lib/props.js';
import { applyEdits } from '../lib/xml.js';

const story = readFileSync(join(import.meta.dir, 'fixtures/Main.storyboard'), 'utf8');
const xib = readFileSync(join(import.meta.dir, 'fixtures/Cell.xib'), 'utf8');
const nav = 'Nv1-aB-c2d', home = 'Hom-e1-vc1', label = 'Ttl-lb-001', root = 'Xvw-01-abc';
function edit(text: string, id: string, key: string, value: unknown) {
	const doc = openDocument(text);
	return applyEdits(text, setField(doc, doc.objects.get(id), key, value));
}
function fields(text: string, id: string) {
	const item = inspect(openDocument(text), id)!;
	return [...item.identity, ...item.sections.flatMap(section => section.fields)];
}
const values = (text: string, id: string) => Object.fromEntries(fields(text, id).map(field => [field.id, field.value]));
function scenes(text: string) {
	const doc = openDocument(text);
	return documentScenes(doc).map(scene => sceneOutline(doc, scene));
}

test('UIView stretching has independent unit axes, separates the frame and resets without residue', () => {
	expect(values(story, label)).toMatchObject({ contentStretchX: 0, contentStretchY: 0, contentStretchWidth: 1, contentStretchHeight: 1 });
	let text = edit(story, label, 'contentStretchX', 0.85);
	text = edit(text, label, 'contentStretchWidth', 0.9);
	text = edit(text, label, 'contentStretchHeight', 0);
	expect(text).toContain('<rect key="contentStretch" x="0.85" y="0.0" width="0.9" height="0.0"/>');
	expect(text).toContain('<rect key="frame" x="16" y="119" width="361" height="29"/>');
	expect(fields(text, label).find(f => f.id === 'contentStretchY')).toMatchObject({ min: 0, max: 1, step: 0.05 });
	for (const value of [-1, 1.1, NaN, '0.2']) expect(() => edit(text, label, 'contentStretchY', value)).toThrow();
	expect(() => edit(story, home, 'contentStretchX', 0.1)).toThrow();
	text = edit(edit(text, label, 'contentStretchX', 0), label, 'contentStretchHeight', 1);
	expect(edit(text, label, 'contentStretchWidth', 1)).toBe(story);
});

test('a partial contentStretch rectangle defaults missing axes to zero and preserves unfamiliar metadata', () => {
	const rect = '<rect key="contentStretch" y="0.2" future="keep"/>';
	const withChild = (child: string) => story.replace('</label>', child + '</label>');
	expect(values(withChild(rect), label)).toMatchObject({ contentStretchX: 0, contentStretchHeight: 0, contentStretchWidth: 0 });
	expect(edit(withChild(rect), label, 'contentStretchY', 0.5)).toBe(withChild(rect.replace('0.2', '0.5')));
	const extra = rect.replace('future=', 'width="1" height="1" future=');
	expect(edit(withChild(extra), label, 'contentStretchY', 0)).toContain('future="keep"');
	for (const bad of [rect + rect, rect.replace(' key="contentStretch"', ''), rect.replace('rect', 'size'), rect.replace('future', 'ref'), rect.replace('future', 'id')]) {
		expect(() => edit(withChild(bad), label, 'contentStretchWidth', 0.4)).toThrow();
	}
});

test('a simulated app context belongs to the view identity and survives other edits', () => {
	const text = edit(story, label, 'simulatedAppContext', 'notificationCenter');
	expect(inspect(openDocument(text), label)!.identity.find(field => field.id === 'simulatedAppContext')?.value).toBe('notificationCenter');
	expect(edit(text, label, 'simulatedAppContext', 'none')).toBe(story);
	expect(() => edit(text, home, 'simulatedAppContext', 'notificationCenter')).toThrow();
	const unknown = text.replace('notificationCenter', 'futureContext');
	expect(() => edit(unknown, label, 'simulatedAppContext', 'none')).toThrow();
	expect(edit(unknown, label, 'contentStretchX', 0.5)).toContain('simulatedAppContext="futureContext"');
});

test('the outline passes explicit and inherited iOS keyboard modes along the navigation relationship', () => {
	const text = edit(story, nav, 'simulatedKeyboard', 'on');
	const child = edit(text, home, 'simulatedKeyboard', 'off');
	const [parentScene, childScene] = scenes(child);
	expect(parentScene.keyboard).toBe('on');
	expect(childScene.keyboard).toBe('off');
	expect(segueArrows(openDocument(child))).toContainEqual(expect.objectContaining({ from: parentScene.id, to: childScene.id, relationship: true }));
	expect(edit(child, home, 'simulatedKeyboard', 'inferred')).toBe(text);
	expect(scenes(text)[1].keyboard).toBe('inferred');
	expect(edit(text, nav, 'simulatedKeyboard', 'inferred')).toBe(story);
	expect(() => edit(text, label, 'simulatedKeyboard', 'on')).toThrow();
	const tv = text.replace('targetRuntime="iOS.CocoaTouch"', 'targetRuntime="AppleTV"');
	expect(scenes(tv)[0].keyboard).toBeUndefined();
	expect(() => edit(tv, nav, 'simulatedKeyboard', 'off')).toThrow();
	expect(() => edit(tv, nav, 'simulatedBottomBar', 'toolbar')).toThrow();
	expect(() => edit(tv, nav, 'simulatedStatusBar', 'darkContent')).toThrow();
	const unknown = text.replace('keyboardType="on"', 'keyboardType="future" interfaceStyle="dark"');
	expect(() => edit(unknown, nav, 'simulatedKeyboard', 'off')).toThrow();
	expect(fields(unknown, nav).map(f => f.value)).not.toContain('dark');
	expect(edit(unknown, nav, 'simulatedSizeMode', 'primary')).toContain('keyboardType="future" interfaceStyle="dark"');
});

test('the simulated keyboard leaves the keyboard traits of a text field independent', () => {
	const input = '<textField id="Inp-01-abc"><textInputTraits key="textInputTraits" keyboardType="numberPad" keyboardAppearance="alert"/></textField>';
	const text = story.replace('<subviews>', '<subviews>' + input);
	const shown = edit(text, home, 'simulatedKeyboard', 'on');
	expect(values(shown, 'Inp-01-abc')).toMatchObject({ keyboardType: 'numberPad', keyboardAppearance: 'dark' });
	expect(edit(shown, 'Inp-01-abc', 'keyboardType', 'emailAddress')).toBe(shown.replace('numberPad', 'emailAddress'));
	expect(edit(shown, home, 'simulatedKeyboard', 'inferred')).toBe(text);
});

test('sheet and split sizes replace only the selected metric and protect unknown attributes', () => {
	let text = edit(story, home, 'freeformSizeHeight', 800);
	for (const mode of ['formSheet', 'pageSheet', 'primary', 'secondary']) {
		text = edit(text, home, 'simulatedSizeMode', mode);
		expect(scenes(text)[1].sizeMode).toBe(mode);
		expect(values(text, home).simulatedSizeMode).toBe(mode);
		expect(text).not.toContain('key="freeformSize"');
		expect(text.match(/key="simulatedDestinationMetrics"/g)).toHaveLength(1);
	}
	const extra = text.replace('key="simulatedDestinationMetrics"', 'key="simulatedDestinationMetrics" custom="keep"');
	expect(() => edit(extra, home, 'simulatedSizeMode', 'primary')).toThrow();
	expect(() => edit(extra, home, 'freeformSizeWidth', 600)).toThrow();
	expect(scenes(edit(text, home, 'freeformSizeWidth', 600))[1].freeform).toEqual({ width: 600, height: 852 });
	expect(edit(text, home, 'simulatedSizeMode', 'inferred')).toBe(story);
});

test('a top-level XIB view models its size in the frame and can simulate bars but no keyboard', () => {
	const sheet = edit(xib, root, 'simulatedSizeMode', 'formSheet');
	const text = edit(sheet, root, 'simulatedTopBar', 'navigationBar');
	expect(scenes(text)[0]).toMatchObject({ sizeMode: 'formSheet', bars: { top: { mode: 'navigationBar' } } });
	expect(edit(sheet, root, 'simulatedSizeMode', 'freeform')).toBe(xib);
	expect(values(text, root).simulatedBottomBar).toBe('inferred');
	for (const field of ['freeformSizeHeight', 'freeformSizeWidth', 'simulatedKeyboard']) expect(values(text, root)).not.toHaveProperty(field);
	for (const field of ['simulatedSizeMode', 'simulatedTopBar', 'simulatedBottomBar']) expect(values(text, 'Xlb-01-def')).not.toHaveProperty(field);
});

test('XIB controller previews do not apply one controller keyboard to multiple independent roots', () => {
	const source = '<document type="com.apple.InterfaceBuilder3.CocoaTouch.XIB" targetRuntime="iOS.CocoaTouch"><objects><viewController id="one"/></objects></document>';
	const text = edit(source, 'one', 'simulatedKeyboard', 'on');
	expect(scenes(text)[0].keyboard).toBe('on');
	const more = text.replace('</objects>', '<viewController keyboardType="off" id="two"/></objects>');
	expect(scenes(more).map(scene => [scene.id, scene.keyboard])).toEqual([['xib-one', 'on'], ['xib-two', 'off']]);
	expect(values(more, 'two').simulatedKeyboard).toBe('off');
});
