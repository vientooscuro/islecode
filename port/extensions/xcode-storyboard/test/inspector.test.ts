import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { inspect } from '../lib/inspect.js';
import { openDocument } from '../lib/model.js';
import { setField } from '../lib/props.js';
import { applyEdits } from '../lib/xml.js';
import { validate } from '../messages.js';

const story = readFileSync(join(import.meta.dir, 'fixtures/Main.storyboard'), 'utf8');
const fixture = (view: string) => `<document targetRuntime="iOS.CocoaTouch"><objects>${view}</objects></document>`;
const fields = (text: string, id = 'test') => {
	const inspector = inspect(openDocument(text), id)!;
	return [...inspector.identity, ...inspector.sections.flatMap(section => section.fields), ...inspector.size?.fields ?? []];
};
const value = (text: string, field: string, id = 'test') => fields(text, id).find(item => item.id === field)?.value;
const edit = (text: string, field: string, value: unknown, id = 'test') => {
	const message = validate({ type: 'setField', id, field, value })!;
	const doc = openDocument(text);
	return applyEdits(text, setField(doc, doc.objects.get(id), message.field, message.value));
};

test('defaults and an unchanged value never rewrite a property or a keyed child', () => {
	const text = fixture('<label id="test" alpha="1.000"><fontDescription key="fontDescription" type="system" pointSize="14.0" weight="semibold"/><color key="textColor" red="0.300" green="0.0" blue="0.0" alpha="1" colorSpace="custom" customColorSpace="displayP3"/></label>');
	expect(value(text, 'numberOfLines')).toBe(1);
	for (const field of ['alpha', 'numberOfLines', 'textColor', 'font', 'enabled']) {
		expect(edit(text, field, value(text, field)), field).toBe(text);
	}
	expect(value(story, 'extendedLayoutIncludesOpaqueBars', 'Hom-e1-vc1')).toBe(false);
	expect(value(story, 'definesPresentationContext', 'Hom-e1-vc1')).toBe(false);
	expect(edit(story, 'textAlignment', '', 'Ttl-lb-001')).not.toContain('Hello, Storyboard" textAlignment=');
});

test('a new button state keeps other states, writes a system resource and accepts only its own fields', () => {
	const button = 'Btn-01-xyz';
	const color = { kind: 'system', name: 'systemOrangeColor' };
	let text = edit(story, 'disabledTitleColor', color, button);
	text = edit(text, 'disabledTitle', 'Unavailable', button);
	text = edit(text, 'highlightedTitle', 'Now', button);
	text = edit(text, 'configurationImagePadding', 6, button);
	expect(value(text, 'title', button)).toBe('Button');
	expect(value(text, 'configurationTitle', button)).toBe('Go');
	expect(value(text, 'disabledTitleColor', button)).toEqual(color);
	expect(text).toContain('<state key="disabled" title="Unavailable">');
	expect(text).toContain('<state key="highlighted" title="Now"/>');
	expect(text).toContain('<systemColor name="systemOrangeColor">');
	expect(text).toContain('style="filled" title="Go" imagePadding="6"');
	expect(() => edit(text, 'disabledTitle', 'Oops', 'Ttl-lb-001')).toThrow(/no such property/);
});

test('segments keep their own titles, widths, images and enabled states after resizing', () => {
	const source = fixture('<segmentedControl id="test" selectedSegmentIndex="1"><segments><segment title="One"/><segment title="Two" enabled="NO"/></segments></segmentedControl>');
	expect(value(source, 'segmentCount')).toBe(2);
	expect(value(source, 'segment0Enabled')).toBe(true);
	expect(value(source, 'segment1Enabled')).toBe(false);
	let text = edit(source, 'segmentCount', 3);
	text = edit(text, 'segment2Title', 'Third & Last');
	text = edit(text, 'segment2Width', 35.5);
	text = edit(text, 'segment0Image', 'Bookmark');
	expect(value(text, 'segment0Image')).toBe('Bookmark');
	expect(value(text, 'segment1Title')).toBe('Two');
	expect(value(text, 'segment2Title')).toBe('Third & Last');
	expect(value(text, 'segment2Width')).toBe(35.5);
	expect(() => edit(text, 'selectedSegmentIndex', 3)).toThrow();
	expect(() => edit(text, 'segment3Enabled', false)).toThrow();
	expect(() => edit(text, 'segmentCount', 1e7)).toThrow();
	text = edit(text, 'segmentCount', 1);
	expect(value(text, 'segmentCount')).toBe(1);
	expect(value(text, 'selectedSegmentIndex')).toBe(-1);
	expect(text).not.toContain('Third');
	expect(() => edit(text, 'segment2Width', 10)).toThrow();
});

test('input traits are shared by text fields and views, and switching a trait keeps its siblings', () => {
	for (const tag of ['textField', 'textView']) {
		const text = fixture(`<${tag} id="test"><textInputTraits key="textInputTraits" keyboardType="emailAddress"/></${tag}>`);
		const out = edit(edit(text, 'keyboardAppearance', 'dark'), 'enablesReturnKeyAutomatically', true);
		expect(out).toContain('keyboardType="emailAddress" keyboardAppearance="dark" enablesReturnKeyAutomatically="YES"');
		expect(value(out, 'enablesReturnKeyAutomatically')).toBe(true);
		expect(() => edit(out, 'keyboardAppearance', 'invalid')).toThrow(/not one of/);
	}
});

test('additional attributes are typed from this object and cannot name a different or structural attribute', () => {
	const original = fixture('<newView id="test" key="view" customClass="NewView" sceneMemberID="viewController" futureOption="YES" futureSize="2.5" caption="A" firstItem="other" target="gone" customDelegate="Aaa-bB-Ccc" dataObject="other"><connections><outlet property="binding" destination="other" id="output"/></connections></newView><view id="other"/>');
	const data = inspect(openDocument(original), 'test')!;
	const extras = data.sections.flatMap(section => section.fields);
	expect(extras.map(item => item.value)).toEqual([true, 2.5, 'A']);
	const [toggle, size, caption] = extras;
	const edited = edit(edit(edit(original, toggle.id, false), size.id, 3), caption.id, '" attr="x"><view id="forged"/>');
	expect(edited).toContain('futureOption="NO" futureSize="3" caption="&quot; attr=&quot;x&quot;&gt;');
	expect(openDocument(edited).objects.size).toBe(2);
	expect(edited).toContain('firstItem="other" target="gone" customDelegate="Aaa-bB-Ccc" dataObject="other"');
	for (const field of ['id', 'key', 'sceneMemberID', 'destination', 'firstItem', 'target', 'caption', 'customDelegate', 'constructor', 'toString']) {
		expect(() => edit(edited, field, 'x')).toThrow(/no such property/);
	}
	expect(() => edit(edited, size.id, '3')).toThrow();
	expect(() => edit(edited, toggle.id, 'NO')).toThrow();
	expect(() => edit(edited, caption.id, 'x', 'other')).toThrow();
	expect(() => edit(edited.replace('caption=', 'newCaption='), caption.id, 'x')).toThrow();
	expect(() => edit(edited, caption.id, '\u0000')).toThrow();
});

test('unrecognized XML tag names cannot access Object.prototype through schema lookups', () => {
	for (const tag of ['constructor', '__proto__', 'toString']) {
		const text = fixture(`<${tag} id="test" title="Test"/>`);
		const data = inspect(openDocument(text), 'test')!;
		expect(typeof data.title).toBe('string');
		expect(fields(text).some(item => item.value === 'Test')).toBe(true);
	}
});

test('data detection requires a noneditable text view and the inspector guards both directions', () => {
	const text = fixture('<textView id="test" text="Link &amp; Phone"/>');
	expect(value(text, 'text')).toBe('Link & Phone');
	expect(() => edit(text, 'detectPhoneNumber', true)).toThrow(/Editable/);
	const phone = edit(edit(text, 'editable', false), 'detectPhoneNumber', true);
	expect(() => edit(phone, 'editable', true)).toThrow(/data detection/);
	expect(value(edit(edit(phone, 'detectPhoneNumber', false), 'editable', true), 'editable')).toBe(true);
});

test('autoresizing keeps each dimension and margin independent', () => {
	const view = 'Hvw-01-abc';
	expect(value(story, 'widthSizable', view)).toBe(true);
	const edited = edit(edit(story, 'widthSizable', false, view), 'flexibleMinY', true, view);
	expect(value(edited, 'heightSizable', view)).toBe(true);
	expect(value(edited, 'flexibleMinY', view)).toBe(true);
	expect(value(edited, 'widthSizable', view)).toBe(false);
});

test('system symbol image references and multiline text keep their storage representation', () => {
	const image = fixture('<imageView id="test"><imageReference key="image" image="pencil" catalog="system" symbolScale="large"/></imageView>');
	expect(value(image, 'image')).toBe('pencil');
	expect(edit(image, 'image', 'pencil.circle')).toBe(image.replace('pencil', 'pencil.circle'));
	const text = fixture('<textView id="test" text="One"/>');
	expect(edit(text, 'text', 'Two\nThree')).toBe(text.replace('One', 'Two&#10;Three'));
});

test('date pickers reject illegal dates, intervals and inverted bounds', () => {
	const source = fixture('<datePicker id="test"/>');
	expect(() => edit(source, 'date', '2026-02-31')).toThrow();
	expect(() => edit(source, 'minuteInterval', 7)).toThrow();
	const text = edit(source, 'minimumDate', '2027-01-02');
	expect(() => edit(text, 'maximumDate', '2026-01-03')).toThrow();
	expect(value(edit(text, 'date', '2028-12-31'), 'date')).toBe('2028-12-31T00:00:00Z');
	expect(value(edit(text, 'minimumDate', ''), 'minimumDate')).toBeUndefined();
});
