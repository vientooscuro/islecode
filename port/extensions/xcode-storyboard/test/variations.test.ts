import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setField } from '../lib/props.js';
import { drawOf } from '../lib/draw.js';
import { inspect } from '../lib/inspect.js';
import { openDocument } from '../lib/model.js';
import { applyEdits, attr } from '../lib/xml.js';
import { effectiveConstraint, effectiveEntry, isVariationKey, removeVariation, setVariation } from '../lib/variations.js';

const story = readFileSync(join(import.meta.dir, 'fixtures/Main.storyboard'), 'utf8');
const view = 'Hvw-01-abc';
const label = 'Ttl-lb-001';
const stack = 'Stk-01-mno';
const constraint = 'Cn1-01-yza';
const width = 'widthClass=regular';
const height = 'heightClass=compact';
const both = 'heightClass=compact-widthClass=regular';
const landscape = { heightClass: 'compact', widthClass: 'regular' };
const set = (text: string, id: string, key: string, field: string, value: unknown) => applyEdits(text, setVariation(openDocument(text), id, key, field, value));
const remove = (text: string, id: string, key: string, field: string) => applyEdits(text, removeVariation(openDocument(text), id, key, field));
const object = (text: string, id: string) => openDocument(text).objects.get(id)!;
const fragment = (contents: string) => `<document targetRuntime="iOS.CocoaTouch" useTraitCollections="YES"><objects><view id="root"><subviews>${contents}</subviews></view></objects></document>`;

test('the inspector offers IB-supported size-class fields per object with sparse overrides', () => {
	const initial = inspect(openDocument(story), label)!;
	expect(initial.variationKeys).toHaveLength(8);
	expect(initial.variationKeys.every(isVariationKey)).toBe(true);
	expect(initial.variationKeys).toContain(both);
	const allowed = initial.variationFields.map(f => f.id);
	expect(allowed).toContain('installed');
	expect(allowed).toContain('hidden');
	expect(allowed).toContain('textColor');
	expect(allowed).toContain('font');
	expect(allowed).not.toContain('text');
	expect(allowed).not.toContain('alpha');
	const first = set(story, stack, height, 'spacing', 16);
	const second = set(first, stack, both, 'axis', 'horizontal');
	const out = inspect(openDocument(second), stack)!;
	expect(out.variationFields.find(f => f.id === 'spacing')).toMatchObject({ value: 8, type: 'number', overrides: [{ key: height, value: 16 }] });
	expect(out.variationFields.find(f => f.id === 'axis')).toMatchObject({ value: 'vertical', type: 'enum', overrides: [{ key: both, value: 'horizontal' }] });
	expect(set(second, stack, both, 'axis', 'horizontal')).toBe(second);
	expect(remove(remove(second, stack, both, 'axis'), stack, height, 'spacing')).toBe(story);
});

test('font, color, margins and image variations preserve their base and render on the matching canvas', () => {
	const orange = { kind: 'system', name: 'systemOrangeColor' };
	const font = { kind: 'system', size: 21 };
	let text = set(story, label, height, 'font', font);
	text = set(text, label, width, 'textColor', orange);
	text = set(text, label, both, 'layoutMargins', { top: 3, leading: 4, bottom: 5, trailing: 6 });
	text = set(text, label, both, 'hidden', true);
	const base = object(text, label);
	expect(drawOf(base).color).toEqual({ kind: 'system', name: 'labelColor' });
	expect(drawOf(effectiveEntry(base, { heightClass: 'regular', widthClass: 'compact' }))).toEqual(drawOf(base));
	expect(drawOf(effectiveEntry(base, landscape))).toMatchObject({ color: orange, font, hidden: true });
	expect(text).toContain('<systemColor name="systemOrangeColor">');
	expect(text).toContain('key="directionalLayoutMargins" top="3" leading="4" bottom="5" trailing="6"');
	expect(set(text, label, width, 'textColor', orange)).toBe(text);
	const image = fragment('<imageView id="photo"><imageReference key="image" image="pencil" catalog="system"/></imageView>');
	const edited = set(image, 'photo', height, 'image', "Owner's Image");
	expect(drawOf(effectiveEntry(object(edited, 'photo'), landscape))).toMatchObject({ image: "Owner's Image" });
	expect(drawOf(effectiveEntry(object(edited, 'photo'), landscape)).symbol).toBeUndefined();
	expect(remove(edited, 'photo', height, 'image')).toBe(image);
});

test('a more specific value overrides a less specific one even when it equals the base value', () => {
	let text = set(story, stack, width, 'spacing', 16);
	text = set(text, stack, both, 'spacing', 8);
	text = set(text, stack, height, 'hidden', true);
	text = set(text, stack, both, 'hidden', false);
	const entry = object(text, stack);
	expect(attr(effectiveEntry(entry, landscape).el, 'spacing')).toBe('8');
	expect(attr(effectiveEntry(entry, landscape).el, 'hidden')).toBe('NO');
	expect(attr(effectiveEntry(entry, { widthClass: 'regular' }).el, 'spacing')).toBe('16');
	const removed = remove(text, stack, both, 'spacing');
	expect(remove(removed, stack, both, 'spacing')).toBe(removed);
	expect(attr(effectiveEntry(object(removed, stack), landscape).el, 'spacing')).toBe('16');
	expect(attr(entry.el, 'hidden')).toBeUndefined();
});

test('constraint constants and Installed are stored on their IB owners without removing neighboring masks', () => {
	let text = set(story, constraint, height, 'constant', 0);
	text = set(text, constraint, 'default', 'installed', false);
	text = set(text, constraint, width, 'installed', true);
	text = set(text, label, height, 'installed', false);
	text = set(text, stack, height, 'installed', false);
	expect(text).toContain('constant="0.0"');
	expect(text).toContain('<exclude reference="Cn1-01-yza"/>');
	expect(text).toContain('<include reference="Cn1-01-yza"/>');
	const doc = openDocument(text);
	const c = doc.constraints.get(constraint)!;
	expect(effectiveConstraint(c, { heightClass: 'compact' })).toMatchObject({ constant: 0, isActive: false });
	expect(effectiveConstraint(c, landscape)).toMatchObject({ constant: 0, isActive: true });
	expect(effectiveEntry(doc.objects.get(label), landscape).installed).toBe(false);
	const fields = inspect(doc, view)!.size!.constraints.find(item => item.id === constraint)!.variationFields;
	expect(fields.find(f => f.id === 'installed')).toMatchObject({ type: 'bool', value: false, overrides: [{ key: width, value: true }] });
	expect(fields.find(f => f.id === 'constant')).toMatchObject({ type: 'number', value: 16, overrides: [{ key: height, value: 0 }] });
	text = remove(text, label, height, 'installed');
	expect(text).toContain('<exclude reference="Stk-01-mno"/>');
	expect(text).not.toContain('<exclude reference="Ttl-lb-001"/>');
	text = set(text, stack, height, 'installed', true);
	expect(text).toContain('<include reference="Stk-01-mno"/>');
	expect(remove(text, stack, height, 'installed')).not.toContain('<mask key="subviews"');
	expect(remove(text, constraint, 'default', 'installed')).not.toContain('<exclude reference="Cn1-01-yza"/>');
});

test('unknown metadata and comments survive selective removal, with no ambiguous or structural target allowed', () => {
	const source = fragment('<imageView id="item"><variation key="widthClass=regular" future="keep" hidden="YES"><!-- note --><future attr="a"/></variation></imageView>');
	expect(remove(source, 'item', width, 'hidden')).toBe(source.replace(' hidden="YES"', ''));
	const commented = fragment('<view id="item"><variation key="widthClass=regular"><!-- note --></variation></view>');
	expect(set(commented, 'item', width, 'backgroundColor', { kind: 'gray', w: 0, a: 1 })).toContain('<!-- note -->');
	const ambiguous = fragment('<view id="item"><variation key="widthClass=regular"/><variation key="widthClass=regular"/></view>');
	expect(() => set(ambiguous, 'item', width, 'hidden', true)).toThrow();
	const bad = fragment('<view id="item"><variation key="widthClass=regular"><color key="backgroundColor" id="other"/></variation></view>');
	expect(() => remove(bad, 'item', width, 'backgroundColor')).toThrow();
	const single = fragment(`<imageView id="item"><variation key="widthClass=regular" image='Before'/></imageView>`);
	expect(set(single, 'item', width, 'image', "A' quote")).toBe(single.replace('Before', 'A&apos; quote'));
});

test('the host rejects invalid classes, wrong targets, unsupported field names and invalid values', () => {
	expect(isVariationKey('default')).toBe(true);
	for (const key of ['widthClass=wide', 'widthClass=compact-widthClass=regular', 'default" x="pwned', 'heightClass=regular-other=x', 'constructor']) {
		expect(isVariationKey(key)).toBe(false);
		expect(() => set(story, label, key, 'hidden', true)).toThrow();
	}
	for (const [id, key, field, value] of [
		[label, 'default', 'hidden', true], [label, width, 'id', 'new'], [view, width, 'installed', false],
		[label, width, 'alpha', 0.5], [label, width, 'axis', 'horizontal'], [stack, both, 'axis', 'bad'],
		[constraint, height, 'priority', 700], [constraint, width, 'constant', NaN], [constraint, width, 'installed', 'NO'],
		['missing', width, 'hidden', false], [label, both, 'constructor', 1],
	] as const) expect(() => set(story, id, key, field, value)).toThrow();
	expect(() => remove(story, label, width, 'id')).toThrow();
});

test('ambiguous target IDs, broken mask entries and unsupported documents are never changed', () => {
	const duplicate = fragment('<view id="item"/><view id="item"/>');
	expect(() => set(duplicate, 'item', width, 'hidden', false)).toThrow(/ambiguous/);
	const unsupported = fragment('<view id="item"/>').replace('useTraitCollections="YES"', 'useTraitCollections="NO"');
	expect(inspect(openDocument(unsupported), 'item')!.variationKeys).toEqual([]);
	expect(() => set(unsupported, 'item', width, 'hidden', true)).toThrow();
	const malformed = fragment('<view id="item"><variation key="widthClass=regular" backgroundColor="unexpected"/></view>');
	expect(() => set(malformed, 'item', width, 'backgroundColor', { kind: 'default' })).toThrow();
	const masks = fragment('<view id="item"/>').replace('</subviews>', '</subviews><variation key="widthClass=regular"><mask key="subviews"><exclude reference="item"/><include reference="item"/></mask></variation>');
	expect(() => remove(masks, 'item', width, 'installed')).toThrow(/ambiguous/);
	const mixed = fragment('<view id="item"/>').replace('</subviews>', '</subviews><variation key="default"><mask key="subviews"><include reference="item"/></mask></variation>');
	expect(set(mixed, 'item', 'default', 'installed', true)).toBe(mixed);
	const linked = fragment('<label id="item"><variation key="widthClass=regular"><color key="textColor" reference="other"/></variation></label>');
	expect(() => remove(linked, 'item', width, 'textColor')).toThrow();
});

test('legacy and reversed size-class keys update in place and cannot collide with a canonical key', () => {
	for (const old of ['widthClass=regular-heightClass=compact', 'widthClass=regular heightClass=compact', 'heightClass=compact,widthClass=regular']) {
		const text = fragment(`<label id="item"><variation key="${old}" hidden="YES"/></label>`);
		expect(drawOf(effectiveEntry(object(text, 'item'), landscape)).hidden).toBe(true);
		expect(inspect(openDocument(text), 'item')!.variationFields.find(f => f.id === 'hidden')!.overrides).toEqual([{ key: both, value: true }]);
		expect(set(text, 'item', both, 'hidden', false)).toBe(text.replace('hidden="YES"', 'hidden="NO"'));
		const ambiguous = text.replace('</label>', `<variation key="${both}" hidden="NO"/></label>`);
		expect(() => set(ambiguous, 'item', both, 'hidden', false)).toThrow(/ambiguous/);
	}
});

test('bar item variations expose only fields retained by Interface Builder', () => {
	const text = fragment('<navigationBar id="bar"><items><barButtonItem id="button"/><tabBarItem id="tab"/></items></navigationBar>');
	const doc = openDocument(text);
	expect(inspect(doc, 'button')!.variationFields.map(field => field.id)).toEqual(['tintColor']);
	expect(inspect(doc, 'tab')!.variationFields).toEqual([]);
	expect(() => set(text, 'button', width, 'image', 'icon')).toThrow();
});

test('fixed margins stay physical across edits until a directional mode is explicitly selected', () => {
	const legacy = '<inset key="layoutMargins" minX="17" minY="13" maxX="7" maxY="8"/>';
	const regular = '<directionalEdgeInsets key="directionalLayoutMargins" top="1" leading="2" bottom="3" trailing="4"/>';
	const fixed = '<edgeInsets key="layoutMargins" top="13" left="17" bottom="8" right="7"/>';
	const original = fragment(`<view id="v">${fixed}<variation key="${width}">${fixed}</variation></view>`);
	const base = openDocument(original);
	const data = inspect(base, 'v')!;
	const value = { top: 13, leading: 17, bottom: 8, trailing: 7, mode: 'fixed' };
	expect(data.sections.flatMap(s => s.fields).filter(f => /layout margins/i.test(f.label))).toHaveLength(0);
	expect(data.size!.fields.find(f => f.id === 'layoutMargins')?.value).toEqual(value);
	expect(data.variationFields.find(f => f.id === 'layoutMargins')?.overrides).toEqual([{ key: width, value }]);
	expect(drawOf(object(original, 'v')).margins).toEqual({ left: 17, right: 7, top: 13, bottom: 8 });
	const next = { top: 1, leading: 2, bottom: 3, trailing: 4 };
	const edited = applyEdits(original, setField(base, base.objects.get('v'), 'layoutMargins', next));
	const physical = '<edgeInsets key="layoutMargins" top="1" left="2" bottom="3" right="4"/>';
	expect(edited).toBe(original.replace(fixed, physical));
	expect(drawOf(effectiveEntry(object(edited, 'v'), landscape)).margins?.left).toBe(17);
	expect(set(edited, 'v', width, 'layoutMargins', next)).toBe(edited.replace(fixed, physical));
	const directional = { ...next, mode: 'directional' };
	expect(set(edited, 'v', width, 'layoutMargins', directional)).toBe(edited.replace(fixed, regular));
	const changed = openDocument(edited);
	expect(applyEdits(edited, setField(changed, changed.objects.get('v'), 'layoutMargins', directional))).toBe(edited.replace(physical, regular));
	expect(remove(edited, 'v', width, 'layoutMargins')).toBe(fragment(`<view id="v">${physical}</view>`));
	const old = openDocument(fragment(`<view id="v">${legacy}</view>`));
	expect(applyEdits(old.text, setField(old, old.objects.get('v'), 'layoutMargins', next))).toContain(physical);
	expect(applyEdits(edited, setField(changed, changed.objects.get('v'), 'layoutMargins', ''))).toBe(edited.replace(physical, ''));
	expect(() => setField(base, base.objects.get('v'), 'layoutMargins', { ...next, mode: 'left' })).toThrow();
	for (const data of [legacy + regular, legacy + legacy, legacy.replace('/>', ' reserved="yes"/>')]) {
		const malformed = openDocument(fragment(`<view id="v">${data}</view>`));
		expect(() => setField(malformed, malformed.objects.get('v'), 'layoutMargins', { ...next, top: 23 })).toThrow();
	}
});

test('resetting button insets preserves unrelated content and refuses unknown metadata', () => {
	const inset = '<directionalEdgeInsets key="contentInsets" top="1" leading="2" bottom="3" trailing="4"/>';
	const text = fragment(`<button id="b"><buttonConfiguration key="configuration" style="plain" title="OK">${inset}</buttonConfiguration></button>`);
	const reset = (source: string) => {
		const doc = openDocument(source);
		return applyEdits(source, setField(doc, doc.objects.get('b'), 'configurationContentInsets', ''));
	};
	expect(reset(text)).toBe(text.replace(inset, ''));
	expect(reset(reset(text))).toBe(reset(text));
	expect(() => reset(text.replace('top="1"', 'top="1" vendor="raw"'))).toThrow();
	expect(() => reset(text.replace(inset, inset + inset))).toThrow();
});
