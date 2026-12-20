import { expect, test } from 'bun:test';
import { inspect } from '../lib/inspect.js';
import { openDocument } from '../lib/model.js';
import { setField } from '../lib/props.js';
import { addScene } from '../lib/scenes.js';
import { newStoryboard } from '../lib/templates.js';
import { applyEdits } from '../lib/xml.js';

const add = (source: string, kind: string) => {
	const result = addScene(openDocument(source), kind);
	return { id: result.id, text: applyEdits(source, result.edits) };
};
const change = (source: string, id: string, field: string, value: unknown) => {
	const doc = openDocument(source);
	return applyEdits(source, setField(doc, doc.objects.get(id), field, value));
};
const read = (source: string, id: string, field: string) =>
	inspect(openDocument(source), id)!.sections.flatMap(section => section.fields).find(item => item.id === field)?.value;

test('preferred content size and simulated device size have independent storage', () => {
	const { text, id } = add(newStoryboard(), 'tableViewController');
	const sized = change(change(text, id, 'simulatedSizeMode', 'freeform'), id, 'freeformSizeWidth', 512);
	expect(read(sized, id, 'hasPreferredContentSize')).toBe(false);
	const enabled = change(sized, id, 'hasPreferredContentSize', true);
	const width = change(enabled, id, 'preferredContentWidth', 384);
	const both = change(width, id, 'preferredContentHeight', 416);
	expect(both).toContain('<value key="contentSizeForViewInPopover" type="size" width="384" height="416"/>');
	expect(read(both, id, 'preferredContentWidth')).toBe(384);
	expect(read(both, id, 'freeformSizeWidth')).toBe(512);
	expect(change(both, id, 'hasPreferredContentSize', false)).toBe(sized);
	expect(() => change(both, id, 'preferredContentWidth', -2)).toThrow();
	const extra = both.replace('width="384"', 'width="384" vendor="retained"');
	expect(() => change(extra, id, 'hasPreferredContentSize', false)).toThrow();
	expect(change(extra, id, 'preferredContentHeight', 270)).toContain('vendor="retained"');
});

test('page spacing belongs to scrolling pages and is preserved while changing transitions', () => {
	const { text, id } = add(newStoryboard(), 'pageViewController');
	const spaced = change(text, id, 'pageSpacing', 12);
	expect(read(spaced, id, 'pageSpacing')).toBe(12);
	expect(() => change(spaced, id, 'pageSpacing', -1)).toThrow();
	const curled = change(spaced, id, 'transitionStyle', 'pageCurl');
	expect(read(curled, id, 'pageSpacing')).toBeUndefined();
	expect(() => change(curled, id, 'pageSpacing', 6)).toThrow();
	expect(change(curled, id, 'transitionStyle', 'scroll')).toBe(spaced);
});

test('a NIB name never shadows a scene root view and activity names are inherited', () => {
	const { text, id } = add(newStoryboard(), 'collectionViewController');
	const named = change(text, id, 'interactionActivityTrackingBaseName', 'Store & Checkout');
	expect(named).toContain('interactionActivityTrackingBaseName="Store &amp; Checkout"');
	expect(change(named, id, 'interactionActivityTrackingBaseName', '')).toBe(text);
	expect(() => change(text, id, 'nibName', 'Other')).toThrow();
	const nib = '<document targetRuntime="iOS.CocoaTouch"><objects><viewController id="vc"/></objects></document>';
	expect(change(nib, 'vc', 'nibName', 'Sheet')).toContain('nibName="Sheet"');
});

test('switching columns edits only the split relationships and never deletes the destination scene', () => {
	const { text, id } = add(newStoryboard(), 'splitViewController');
	const children = (s: string) => openDocument(s).objects.get(id).connections.map(c => c.relationship);
	expect(read(text, id, 'splitStyle')).toBe('unspecified');
	const double = change(text, id, 'splitStyle', 'doubleColumn');
	expect(children(double)).toEqual(['masterViewController', 'detailViewController']);
	const triple = change(double, id, 'splitStyle', 'tripleColumn');
	expect(read(triple, id, 'splitStyle')).toBe('tripleColumn');
	const both = change(triple, id, 'separateCompactController', true);
	expect(children(both)).toEqual(['masterViewController', 'detailViewController', 'supplementaryViewController', 'compactViewController']);
	expect(change(both, id, 'separateCompactController', true)).toBe(both);
	const scenes = openDocument(both).scenes.map(s => s.controller?.id);
	expect(scenes.length).toBe(openDocument(text).scenes.length + 2);
	const detail = scenes.at(-2)!;
	const authored = change(both, detail, 'title', 'My Detail');
	const removed = change(change(authored, id, 'splitStyle', 'doubleColumn'), id, 'separateCompactController', false);
	expect(children(removed)).toEqual(children(text));
	expect(openDocument(removed).scenes.map(s => s.controller?.id)).toEqual(scenes);
	expect(read(removed, detail, 'title')).toBe('My Detail');
	expect(() => change(authored.replace('relationship="supplementaryViewController"', 'relationship="supplementaryViewController" customClass="Custom"'), id, 'splitStyle', 'doubleColumn')).toThrow();
});

test('split modes obey column count and behavior, including switching to a narrower style', () => {
	const { text, id } = add(newStoryboard(), 'splitViewController');
	expect(() => change(text, id, 'preferredDisplayMode', 'twoBeside')).toThrow();
	const triple = change(text, id, 'splitStyle', 'tripleColumn');
	const tiled = change(triple, id, 'preferredSplitBehavior', 'tile');
	expect(() => change(tiled, id, 'preferredDisplayMode', 'twoDisplace')).toThrow();
	const wide = change(tiled, id, 'preferredDisplayMode', 'twoBeside');
	expect(read(wide, id, 'preferredDisplayMode')).toBe('twoBeside');
	expect(read(change(wide, id, 'splitStyle', 'doubleColumn'), id, 'preferredDisplayMode')).toBe('automatic');
	const overlay = change(wide, id, 'preferredSplitBehavior', 'overlay');
	expect(read(overlay, id, 'preferredDisplayMode')).toBe('automatic');
	expect(change(overlay, id, 'preferredDisplayMode', 'twoOver')).toContain('preferredDisplayMode="twoOver"');
});
