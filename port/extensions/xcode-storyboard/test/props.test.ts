import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { inspect } from '../lib/inspect.js';
import { openDocument } from '../lib/model.js';
import { setField } from '../lib/props.js';
import { applyEdits } from '../lib/xml.js';

const text = readFileSync(join(import.meta.dir, 'fixtures/Main.storyboard'), 'utf8');
const doc = openDocument(text);
const edit = (id: string, field: string, value: unknown) => applyEdits(text, setField(doc, doc.objects.get(id), field, value));
const lineOf = (out: string, id: string) => out.split('\n').find(line => line.includes(`id="${id}"`))!.trim();

test('a string attribute changes in place and nothing else moves', () => {
	const out = edit('Ttl-lb-001', 'text', 'Bye & <bye>');
	expect(out).toContain('text="Bye &amp; &lt;bye&gt;"');
	expect(out.replace('Bye &amp; &lt;bye&gt;', 'Hello, Storyboard')).toBe(text);
});

test('clearing a string removes the attribute with its space', () => {
	const out = edit('Ttl-lb-001', 'userLabel', '');
	expect(out).toBe(text);
	const out2 = edit('Ttl-lb-001', 'text', '');
	expect(lineOf(out2, 'Ttl-lb-001')).not.toContain('text=');
});

test('a new attribute lands before id, a controller one before sceneMemberID', () => {
	expect(lineOf(edit('Ttl-lb-001', 'userLabel', 'Heading'), 'Ttl-lb-001')).toContain('userLabel="Heading" id="Ttl-lb-001">');
	expect(lineOf(edit('Hom-e1-vc1', 'title', 'Home'), 'Hom-e1-vc1')).toContain('title="Home" sceneMemberID="viewController">');
});

test('booleans are YES or NO, and a default that is not written stays unwritten', () => {
	expect(lineOf(edit('Ttl-lb-001', 'adjustsFontSizeToFit', true), 'Ttl-lb-001')).toContain('adjustsFontSizeToFit="YES"');
	expect(edit('Btn-01-xyz', 'userInteractionEnabled', true)).toBe(text);
	expect(lineOf(edit('Btn-01-xyz', 'userInteractionEnabled', false), 'Btn-01-xyz')).toContain('userInteractionEnabled="NO"');
	expect(lineOf(edit('Btn-01-xyz', 'hidden', true), 'Btn-01-xyz')).toContain('hidden="YES"');
});

test('enums and numbers are checked', () => {
	expect(() => edit('Ttl-lb-001', 'textAlignment', 'sideways')).toThrow(/not one of/);
	expect(() => edit('Ttl-lb-001', 'alpha', 2)).toThrow(/valid number/);
	expect(() => edit('Ttl-lb-001', 'numberOfLines', 1.5)).toThrow(/valid number/);
	expect(() => edit('Ttl-lb-001', 'nope', 1)).toThrow(/no such property/);
	expect(() => edit('Ttl-lb-001', 'text', 5)).toThrow(/text/);
	expect(lineOf(edit('Ttl-lb-001', 'alpha', 0.5), 'Ttl-lb-001')).toContain('alpha="0.5" id=');
	expect(lineOf(edit('Ttl-lb-001', 'textAlignment', 'center'), 'Ttl-lb-001')).toContain('textAlignment="center"');
});

test('colors: a system color adds its resource, rgb and default replace the element', () => {
	let out = edit('Ttl-lb-001', 'textColor', { kind: 'system', name: 'systemRedColor' });
	expect(out).toContain('<color key="textColor" systemColor="systemRedColor"/>');
	expect(out).toContain('<systemColor name="systemRedColor">');
	expect(() => openDocument(out)).not.toThrow();
	out = edit('Ttl-lb-001', 'textColor', { kind: 'rgb', r: 1, g: 0.5, b: 0, a: 1 });
	expect(out).toContain('<color key="textColor" red="1" green="0.5" blue="0.0" alpha="1" colorSpace="custom" customColorSpace="sRGB"/>');
	out = edit('Ttl-lb-001', 'textColor', { kind: 'default' });
	expect(out).toContain('<nil key="textColor"/>');
	out = edit('Ttl-lb-001', 'backgroundColor', { kind: 'gray', w: 0.5, a: 1 });
	expect(out).toContain('<color key="backgroundColor" white="0.5" alpha="1" colorSpace="custom" customColorSpace="genericGamma22GrayColorSpace"/>');
	expect(() => edit('Ttl-lb-001', 'textColor', { kind: 'rgb', r: 2, g: 0, b: 0, a: 1 })).toThrow();
	expect(() => edit('Ttl-lb-001', 'textColor', { kind: 'system', name: 'evil"/>' })).toThrow();
});

test('fonts: system, style and custom', () => {
	expect(edit('Lb1-01-pqr', 'font', { kind: 'boldSystem', size: 20 })).toContain('<fontDescription key="fontDescription" type="boldSystem" pointSize="20"/>');
	expect(edit('Lb1-01-pqr', 'font', { kind: 'style', style: 'UICTFontTextStyleBody' })).toContain('<fontDescription key="fontDescription" style="UICTFontTextStyleBody"/>');
	expect(edit('Lb1-01-pqr', 'font', { kind: 'custom', name: 'Helvetica-Bold', size: 14 })).toContain('name="Helvetica-Bold" family="Helvetica" pointSize="14"');
	expect(() => edit('Lb1-01-pqr', 'font', { kind: 'custom', name: '"><x', size: 14 })).toThrow();
});

test('a button title lives in its normal state, a configuration field in its configuration', () => {
	expect(edit('Btn-01-xyz', 'title', 'Next')).toContain('<state key="normal" title="Next"/>');
	expect(edit('Btn-01-xyz', 'configurationStyle', 'tinted')).toContain('<buttonConfiguration key="configuration" style="tinted" title="Go"/>');
	expect(edit('Btn-01-xyz', 'configurationSubtitle', 'Sub')).toContain('title="Go" subtitle="Sub"/>');
});

test('accessibility creates its element and removes it when emptied', () => {
	const out = edit('Ttl-lb-001', 'accessibilityLabel', 'Heading');
	expect(out).toContain('<accessibility key="accessibilityConfiguration" label="Heading"/>');
	const next = openDocument(out);
	const cleared = applyEdits(out, setField(next, next.objects.get('Ttl-lb-001'), 'accessibilityLabel', ''));
	expect(cleared).toBe(text);
});

test('size fields and margins', () => {
	expect(lineOf(edit('Btn-01-xyz', 'horizontalHuggingPriority', 700), 'Btn-01-xyz')).toContain('horizontalHuggingPriority="700"');
	expect(edit('Btn-01-xyz', 'layoutMargins', { top: 8, leading: 16, bottom: 8, trailing: 16 })).toContain('<directionalEdgeInsets key="directionalLayoutMargins" top="8" leading="16" bottom="8" trailing="16"/>');
	expect(() => edit('Btn-01-xyz', 'horizontalHuggingPriority', 5000)).toThrow();
});

test('the inspector lists fields with values', () => {
	const view = inspect(doc, 'Ttl-lb-001')!;
	const label = view.sections[0].fields;
	expect(label.find((f: any) => f.id === 'text').value).toBe('Hello, Storyboard');
	expect(label.find((f: any) => f.id === 'textColor').value).toEqual({ kind: 'system', name: 'labelColor' });
	expect(view.runtime).toEqual([{ index: 0, type: 'string', keyPath: 'accessibilityIdentifier', value: 'title' }]);
	expect(inspect(doc, 'Zzz-zz-zzz')).toBeUndefined();
	expect(inspect(doc, 'Hom-e1-vc1')!.connections.outgoing.map((c: any) => c.kind)).toEqual(['outlet', 'outletCollection', 'outletCollection']);
	expect(inspect(doc, 'Ttl-lb-001')!.connections.incoming.map((c: any) => c.property)).toEqual(['titleLabel']);
});
