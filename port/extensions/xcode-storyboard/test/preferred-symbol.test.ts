import { expect, test } from 'bun:test';
import { drawOf } from '../lib/draw';
import { inspect } from '../lib/inspect';
import { openDocument } from '../lib/model';
import { setField } from '../lib/props';
import { applyEdits } from '../lib/xml';

const wrap = (xml: string) => `<document type="com.apple.InterfaceBuilder3.CocoaTouch.XIB" targetRuntime="iOS.CocoaTouch"><objects>${xml}</objects></document>`;
const star = '<imageReference key="image" image="star.fill" catalog="system"/>';
const image = wrap(`<imageView id="v">${star}</imageView>`);
const button = wrap(`<button id="v" selected="YES"><state key="normal">${star}</state><state key="selected">${star}</state></button>`);
const fields = (doc: any) => inspect(doc, 'v').sections.flatMap(s => s.fields);
const read = (text: string, id: string) => fields(openDocument(text)).find(f => f.id === id)?.value;
const draw = (text: string) => drawOf(openDocument(text).objects.get('v'));
const change = (text: string, field: string, value: unknown) => {
	const doc = openDocument(text);
	return applyEdits(text, setField(doc, doc.objects.get('v'), field, value));
};

test('a preferred point size, scale and weight are independent of the image reference', () => {
	const weight = change(image, 'symbolWeight', 'heavy');
	const size = change(change(weight, 'symbolMode', 'pointSize'), 'symbolPointSize', 29.5);
	const large = change(size, 'symbolScale', 'large');
	expect(large).toContain(star);
	expect(draw(large)).toMatchObject({ symbol: true, symbolWeight: 'heavy', symbolPointSize: 29.5, symbolScale: 'large' });
	expect(read(large, 'symbolMode')).toBe('pointSize');
	expect(read(large, 'symbolPointSize')).toBe(29.5);
	const plain = change(large, 'symbolMode', 'unspecified');
	expect(plain).not.toContain('pointSize');
	expect(read(plain, 'symbolScale')).toBe('large');
	expect(change(change(plain, 'symbolWeight', 'unspecified'), 'symbolScale', 'unspecified')).toBe(image);
	expect(() => change(size, 'symbolPointSize', 0)).toThrow();
	expect(() => change(image, 'symbolWeight', '__proto__')).toThrow();
});

test('normal, selected and configured buttons have separate preferred symbols with Dynamic Type and custom fonts', () => {
	const normal = change(button, 'symbolWeight', 'light');
	const selected = change(normal, 'selectedSymbolMode', 'font');
	expect(read(selected, 'selectedSymbolFont')).toEqual({ kind: 'style', style: 'UICTFontTextStyleBody' });
	const font = { kind: 'system', size: 27, weight: 'medium' };
	const custom = change(selected, 'selectedSymbolFont', font);
	expect(read(custom, 'symbolWeight')).toBe('light');
	expect(draw(custom)).toMatchObject({ symbolFont: font, symbolWeight: 'medium' });
	expect(draw(custom.replace('selected="YES"', 'selected="NO"')).symbolWeight).toBe('light');
	const configured = change(custom, 'configurationImageSystemName', 'paperplane');
	const final = change(configured, 'configurationSymbolWeight', 'black');
	expect(final).toContain('key="preferredSymbolConfigurationForImage"');
	expect(draw(final)).toMatchObject({ image: 'paperplane', symbolWeight: 'black' });
	expect(read(final, 'selectedSymbolFont')).toEqual(font);
	expect(change(final, 'adjustsImageSizeForAccessibilityContentSizeCategory', true)).toContain('adjustsImageSizeForAccessibilityContentSizeCategory="YES"');
	expect(change(custom, 'selectedSymbolFont', { kind: 'default' })).toBe(normal);
});

test('an invalidated or opaque symbol group never loses XML on reset', () => {
	const plain = '<preferredSymbolConfiguration key="preferredSymbolConfiguration" weight="thin"/>';
	for (const item of [plain + plain, plain.replace('/>', ' future="1"/>'), plain.replace('/>', '><!--mine--></preferredSymbolConfiguration>')]) {
		expect(() => change(image.replace(star, star + item), 'symbolWeight', 'unspecified')).toThrow();
	}
	expect(() => change(button, 'disabledSymbolPointSize', 30)).toThrow();
});

test('a button keeps its preferred symbol configuration when the image migrates to a free normal state', () => {
	const base = wrap('<button id="v"><state key="normal" title="OK"/></button>');
	const modern = change(change(base, 'configurationImageSystemName', 'hand.wave'), 'configurationSymbolWeight', 'heavy');
	const legacy = change(modern, 'configurationMode', 'legacy');
	expect(draw(legacy)).toMatchObject({ image: 'hand.wave', symbolWeight: 'heavy' });
	expect(legacy).not.toContain('preferredSymbolConfigurationForImage');
	expect(read(legacy, 'symbolWeight')).toBe('heavy');
});
