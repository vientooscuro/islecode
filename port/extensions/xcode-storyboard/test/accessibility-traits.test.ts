import { expect, test } from 'bun:test';
import { inspect } from '../lib/inspect.js';
import { openDocument } from '../lib/model.js';
import { setField } from '../lib/props.js';
import { applyEdits } from '../lib/xml.js';

const view = (tag: string, child = '') => `<document targetRuntime="iOS.CocoaTouch"><objects>
	<${tag} id="item">${child}</${tag}>
</objects></document>`;
const configuration = (children: string) => `<accessibility key="accessibilityConfiguration" label="Keep">${children}</accessibility>`;
const fields = (text: string) => inspect(openDocument(text), 'item')!.sections.flatMap(section => section.fields);
const value = (text: string, key: string) => fields(text).find(field => field.id === key)?.value;
function edit(text: string, key: string, value: unknown, id = 'item') {
	const doc = openDocument(text);
	return applyEdits(text, setField(doc, doc.objects.get(id), key, value));
}

test('an accessibility override retains the implicit traits of each view and the independent interaction flag', () => {
	for (const [tag, key] of [['label', 'StaticText'], ['imageView', 'Image'], ['button', 'Button'], ['switch', 'Button'], ['progressView', 'UpdatesFrequently']]) {
		const original = view(tag, configuration(''));
		expect(value(original, 'trait' + key)).toBe(true);
		expect(value(original, 'traitUserInteractionEnabled')).toBe(true);
		const header = edit(original, 'traitHeader', true);
		expect(value(header, 'trait' + key)).toBe(true);
		expect(value(header, 'traitHeader')).toBe(true);
		expect(header).toContain('label="Keep"');
		const disabled = edit(header, 'traitUserInteractionEnabled', false);
		expect(disabled).toContain('notEnabled="YES"');
		expect(value(disabled, 'traitUserInteractionEnabled')).toBe(false);
		expect(value(disabled, 'userInteractionEnabled')).toBe(value(original, 'userInteractionEnabled'));
		expect(edit(disabled, 'traitUserInteractionEnabled', true)).toBe(header);
	}
	expect(value(view('textField'), 'accessibilityElement')).toBe('YES');
	expect(value(view('searchBar'), 'accessibilityElement')).toBe('NO');
});

test('explicitly clearing every trait suppresses the implicit label trait and hides the IB mask marker', () => {
	const cleared = edit(view('label'), 'traitStaticText', false);
	expect(cleared).toContain('<accessibilityTraits key="traits" none="YES"/>');
	expect(value(cleared, 'traitStaticText')).toBe(false);
	expect(fields(cleared).some(field => /Traits · None/.test(field.label))).toBe(false);
	const link = edit(cleared, 'traitLink', true);
	expect(link).not.toContain('none="YES"');
	expect(value(link, 'traitLink')).toBe(true);
	expect(value(link, 'traitStaticText')).toBe(false);
	const again = edit(link, 'traitLink', false);
	expect(again).toBe(cleared);
	expect(edit(again, 'traitLink', false)).toBe(again);
	const future = link.replace('link="YES"', 'link="YES" future="YES"');
	expect(edit(future, 'traitLink', false)).toContain('key="traits" future="YES"');
});

test('accessibility edits protect references, duplicate containers and unknown metadata', () => {
	const traits = '<accessibilityTraits key="traits" link="YES"/>';
	for (const children of [traits + traits, traits.replace('link="YES"', 'ref="other"'), '<reference key="traits" ref="other"/>']) {
		expect(() => edit(view('label', configuration(children)), 'traitHeader', true)).toThrow();
	}
	const ambiguous = view('textField', configuration('') + configuration(''));
	expect(() => edit(ambiguous, 'accessibilityLabel', 'Change')).toThrow();
	expect(() => edit(ambiguous, 'accessibilityElement', 'NO')).toThrow();
	const ref = view('label', configuration('<string key="hint" ref="other"/>'));
	expect(() => edit(ref, 'accessibilityHint', 'Change')).toThrow();
	const multiline = view('label', configuration('<string key="hint">Line 1\nLine 2</string>'));
	expect(edit(multiline, 'accessibilityHint', 'New\nHint')).toContain('<string key="hint">New\nHint</string>');
});
