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
