import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { inspect } from '../lib/inspect.js';
import { openDocument } from '../lib/model.js';
import { setField } from '../lib/props.js';
import { simulatedSize } from '../lib/simulated-size.js';
import { applyEdits } from '../lib/xml.js';

const story = readFileSync(join(import.meta.dir, 'fixtures/Main.storyboard'), 'utf8');
const controller = 'Hom-e1-vc1';
const edit = (text: string, key: string, value: unknown, id = controller) => {
	const doc = openDocument(text);
	return applyEdits(text, setField(doc, doc.objects.get(id), key, value));
};
const fields = (text: string, id = controller) => inspect(openDocument(text), id)!.sections.flatMap(s => s.fields);
const size = (text: string, id = controller) => simulatedSize(openDocument(text).objects.get(id).el);

test('a freeform controller uses its root dimensions and returns to inferred sizing without touching layout', () => {
	const freeform = edit(story, 'simulatedSizeMode', 'freeform');
	expect(size(freeform)).toEqual({ width: 393, height: 852 });
	expect(fields(freeform).find(f => f.id === 'simulatedSizeMode')?.value).toBe('freeform');
	const sized = edit(edit(freeform, 'freeformSizeWidth', 510), 'freeformSizeHeight', 380);
	expect(size(sized)).toEqual({ width: 510, height: 380 });
	expect(edit(sized, 'freeformSizeHeight', 380)).toBe(sized);
	expect(edit(sized, 'simulatedSizeMode', 'inferred')).toBe(story);
	expect(size(story)).toBeUndefined();
	expect(() => edit(story, 'freeformSizeWidth', -3)).toThrow();
	expect(() => edit(story, 'simulatedSizeMode', 'device')).toThrow();
	expect(() => edit(story, 'simulatedSizeMode', 'freeform', 'Ttl-lb-001')).toThrow();
});

test('the first width or height writes a matched metrics and size pair for inline documents', () => {
	const source = '<document type="com.apple.InterfaceBuilder3.CocoaTouch.Storyboard.XIB" targetRuntime="iOS.CocoaTouch"><device id="retina6_12" orientation="landscape"/><scenes><scene><objects><viewController id="Hom-e1-vc1"/></objects></scene></scenes></document>';
	const sized = edit(source, 'freeformSizeWidth', 604);
	expect(size(sized)).toEqual({ width: 604, height: 393 });
	expect((sized.match(/key="simulatedDestinationMetrics"/g) ?? []).length).toBe(1);
	expect((sized.match(/key="freeformSize"/g) ?? []).length).toBe(1);
	const original = sized.replace('width="604"', 'custom="keep" width="604"');
	expect(edit(original, 'freeformSizeWidth', 234)).toBe(original.replace('width="604"', 'width="234"'));
	expect(() => edit(original, 'simulatedSizeMode', 'inferred')).toThrow();
});

test('unrecognized device metrics and duplicate sizes cannot be overwritten by the inspector', () => {
	const fixed = story.replace('</viewController>', '<otherMetrics key="simulatedDestinationMetrics" id="custom"/></viewController>');
	expect(() => edit(fixed, 'simulatedSizeMode', 'freeform')).toThrow();
	expect(() => edit(fixed, 'freeformSizeHeight', 680)).toThrow();
	const duplicate = edit(story, 'simulatedSizeMode', 'freeform').replace('</viewController>', '<size key="freeformSize" width="2" height="4"/></viewController>');
	expect(() => edit(duplicate, 'freeformSizeHeight', 80)).toThrow();
	expect(() => edit(duplicate, 'simulatedSizeMode', 'inferred')).toThrow();
});
