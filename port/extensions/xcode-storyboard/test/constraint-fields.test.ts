import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { openDocument } from '../lib/model.js';
import { applyEdits, attr } from '../lib/xml.js';
import { constraintFields, setConstraintField } from '../lib/constraint-fields.js';

const source = readFileSync(join(import.meta.dir, 'fixtures/Main.storyboard'), 'utf8');
const main = openDocument(source);
const top = 'Cn1-01-yza';
const leading = 'Cn2-01-bcd';
const title = 'Ttl-lb-001';
const safe = 'Saf-01-vwx';
const root = 'Hvw-01-abc';
const button = 'Btn-01-xyz';
const field = (doc: any, id: string, key: string) => constraintFields(doc, id).find((f: any) => f.id === key);
const change = (doc: any, id: string, key: string, value: any) => openDocument(applyEdits(doc.text, setConstraintField(doc, id, key, value)));
const extra = (attrs: string, content = '') => openDocument(source.replace('<constraints>', '<constraints><constraint id="extra" ' + attrs + '>' + content + '</constraint>'));
const size = 'firstItem="Ttl-lb-001" firstAttribute="width" secondItem="Btn-01-xyz" secondAttribute="height"';

test('identifier and placeholder touch only the selected constraint and restore implicit defaults', () => {
	expect(field(main, top, 'identifier').value).toBe('');
	expect(field(main, top, 'placeholder').value).toBe(false);
	const renamed = change(main, top, 'identifier', 'A & "B"');
	const marked = change(renamed, top, 'placeholder', true);
	expect(marked.text).toBe(source.replace('id="Cn1-01-yza"', 'identifier="A &amp; &quot;B&quot;" placeholder="YES" id="Cn1-01-yza"'));
	expect(setConstraintField(marked, top, 'placeholder', true)).toEqual([]);
	expect(change(change(marked, top, 'identifier', ''), top, 'placeholder', false).text).toBe(source);
	for (const bad of ['\u0001', '\ud800', 'a'.repeat(257), null, {}]) expect(() => change(main, top, 'identifier', bad)).toThrow();
	expect(() => change(main, top, 'placeholder', 'NO')).toThrow();
	expect(() => change(main, top, 'constant', '80')).toThrow();
	expect(() => change(main, 'gone', 'identifier', 'abc')).toThrow();
});

test('only descendants sharing the installation view, its guides and the view itself are reachable', () => {
	const first = field(main, top, 'firstItem');
	expect(first.value).toBe(title);
	expect(first.values).toContain('Lb1-01-pqr');
	expect(first.values).toContain(root);
	expect(first.values).not.toContain('Cl1-01-mno');
	expect(first.values).not.toContain('Hom-e1-vc1');
	expect(first.values).not.toContain(safe);
	expect(field(main, top, 'secondItem').choices.some((item: any) => item.value === safe && item.label.includes('Safe Area'))).toBe(true);
	const nested = change(change(main, top, 'firstItem', 'Lb1-01-pqr'), top, 'secondItem', 'Lb2-01-stu');
	expect(nested.constraints.get(top).owner.id).toBe(root);
	expect(nested.constraints.get(top).second).toBe('Lb2-01-stu');
	for (const id of [title, 'Cl1-01-mno', 'Hom-e1-vc1', 'gone', '', {}]) expect(() => change(main, top, 'secondItem', id)).toThrow();
	const xib = openDocument(readFileSync(join(import.meta.dir, 'fixtures/Cell.xib'), 'utf8').replace('</objects>', '<view id="other"><rect key="frame" width="1" height="1"/></view></objects>'));
	expect(() => change(xib, 'Xc1-01-mno', 'firstItem', 'other')).toThrow();
});

test('attribute choices keep positions, dimensions, directional edges and guide capabilities distinct', () => {
	const item = change(main, top, 'firstAttribute', 'firstBaseline');
	expect(field(item, top, 'firstAttribute').values).toContain('baseline');
	expect(field(item, top, 'secondAttribute').values).not.toContain('baseline');
	expect(field(item, top, 'secondAttribute').values).not.toContain('topMargin');
	for (const value of ['lastBaseline', 'width', 'centerX', 'leftMargin']) expect(() => change(item, top, 'firstAttribute', value)).toThrow();
	expect(() => change(item, top, 'firstItem', safe)).toThrow();
	expect(() => change(main, leading, 'firstAttribute', 'leftMargin')).toThrow();
	const centered = change(main, leading, 'secondAttribute', 'centerX');
	const absolute = change(centered, leading, 'firstAttribute', 'rightMargin');
	expect(field(absolute, leading, 'firstAttribute').choices).toContainEqual({ value: 'centerXWithinMargins', label: 'Center X Within Margins' });
	expect(field(absolute, leading, 'secondAttribute').values).toContain('left');
	expect(() => change(absolute, leading, 'secondAttribute', 'trailing')).toThrow();
	expect(() => change(absolute, leading, 'secondAttribute', 'centerXWithinMargins')).toThrow();
	expect(change(change(absolute, leading, 'secondItem', root), leading, 'secondAttribute', 'centerXWithinMargins').constraints.get(leading).secondAttribute).toBe('centerXWithinMargins');
});

test('content views belong to their cell, but a table cannot constrain its prototype contents', () => {
	const doc = openDocument(source
		.replace('</tableViewCell>', '<constraints><constraint firstItem="Cl1-01-mno" firstAttribute="top" secondItem="Ctv-01-stu" secondAttribute="top" id="cell"/></constraints></tableViewCell>')
		.replace('</tableView>', '<constraints><constraint firstAttribute="height" constant="320" id="table"/></constraints></tableView>'));
	expect(field(doc, 'cell', 'firstItem').values).toContain('Cl1-01-mno');
	expect(field(doc, 'cell', 'secondItem').value).toBe('Ctv-01-stu');
	expect(field(doc, 'table', 'firstItem').values).not.toContain('Cl1-01-mno');
});

test('resolves controller layout guides to the controller root and keeps them out of nested owners', () => {
	const legacy = openDocument(source.replace('<view key="view"', '<layoutGuides><viewControllerLayoutGuide type="top" id="oldTop"/></layoutGuides><view key="view"')
		.replace('secondItem="Saf-01-vwx" secondAttribute="top"', 'secondItem="oldTop" secondAttribute="bottom"')
		.replace('</stackView>', '<constraints><constraint id="inside" firstItem="Lb1-01-pqr" firstAttribute="top" secondItem="Lb2-01-stu" secondAttribute="bottom"/></constraints></stackView>'));
	expect(field(legacy, top, 'secondItem').value).toBe('oldTop');
	expect(field(legacy, top, 'secondAttribute').values).toContain('top');
	expect(field(legacy, top, 'secondAttribute').values).not.toContain('firstBaseline');
	for (const id of ['oldTop', safe, title, root]) expect(() => change(legacy, 'inside', 'secondItem', id)).toThrow();
});

test('one-item sizes and self aspect ratios keep their different forms', () => {
	const fixed = extra('firstAttribute="height" constant="64"');
	expect(field(fixed, 'extra', 'firstItem').value).toBe(root);
	expect(field(fixed, 'extra', 'secondItem')).toBeUndefined();
	expect(field(fixed, 'extra', 'swapItems')).toBeUndefined();
	expect(setConstraintField(fixed, 'extra', 'firstItem', root)).toEqual([]);
	expect(change(fixed, 'extra', 'firstAttribute', 'width').constraints.get('extra').constant).toBe(64);
	expect(() => change(fixed, 'extra', 'firstAttribute', 'top')).toThrow();
	const ratio = extra('firstAttribute="width" secondItem="Hvw-01-abc" secondAttribute="height" multiplier="16:9"');
	expect(() => change(ratio, 'extra', 'secondAttribute', 'width')).toThrow();
	const inverse = change(ratio, 'extra', 'swapItems', true).constraints.get('extra');
	expect(inverse.firstAttribute).toBe('height');
	expect(inverse.second).toBe(root);
	expect(inverse.multiplier).toBe('9:16');
});

test('swap inverts inequalities, ratios and every size-class constant without changing placement masks', () => {
	const variations = '<variation key="widthClass=compact" constant="8"/><variation key="heightClass=regular" constant="0"/>';
	const doc = extra(size + ' relation="greaterThanOrEqual" multiplier="2:3" constant="-12" priority="752" custom="keep"', variations);
	const mask = '<variation key="default"><mask key="constraints"><exclude reference="extra"/></mask></variation>';
	const masked = openDocument(doc.text.replace('</constraints>', '</constraints>' + mask));
	const result = change(masked, 'extra', 'swapItems', true);
	const c = result.constraints.get('extra');
	expect([c.first, c.firstAttribute, c.second, c.secondAttribute]).toEqual([button, 'height', title, 'width']);
	expect([c.priority, c.relation, c.multiplier, c.constant]).toEqual([752, 'lessThanOrEqual', '3:2', 18]);
	expect(c.variations.map((v: any) => attr(v.el, 'constant'))).toEqual(['-12', '0']);
	expect(result.text).toContain(mask);
	expect(change(result, 'extra', 'swapItems', true).text).toBe(masked.text);
	const decimal = change(extra(size + ' multiplier="2.5" constant="10"'), 'extra', 'swapItems', true).constraints.get('extra');
	expect([decimal.multiplier, decimal.constant]).toEqual(['1:2.5', -4]);
	const swapped = change(main, top, 'swapItems', true).constraints.get(top);
	expect([swapped.first, swapped.second, swapped.relation, swapped.constant]).toEqual([safe, title, 'equal', -16]);
	expect(() => change(main, top, 'swapItems', false)).toThrow();
});

test('broken references, external XML, invalid equations and unknown overrides cannot be inverted', () => {
	for (const doc of [
		extra(size.replace(button, 'gone')), extra(size.replace(button, 'Cl1-01-mno')), extra(size.replace('height', 'baseline')),
		extra(size + ' multiplier="0"'), extra(size + ' multiplier="4:0"'), extra(size + ' multiplier="1e400"'),
		extra(size + ' constant="auto"'), extra(size + ' relation="unknown"'), extra(size + ' symbolic="YES"'),
		extra(size, '<variation key="widthClass=compact" constant="bad"/>'), extra(size, '<variation key="widthClass=compact" multiplier="3"/>'),
		extra(size, '<real key="constant" value="2"/>'), extra('firstItem="Ttl-lb-001" firstAttribute="top" secondAttribute="bottom"'),
		extra(size.replace('width', 'top').replace('height', 'top') + ' multiplier="2"'),
	]) {
		expect(field(doc, 'extra', 'swapItems')).toBeUndefined();
		expect(() => change(doc, 'extra', 'swapItems', true)).toThrow();
	}
	const duplicate = openDocument(source.replace('id="Cn2-01-bcd"', 'id="Cn1-01-yza"'));
	expect(constraintFields(duplicate, top)).toEqual([]);
	const shadowed = openDocument(source.replace('<objects>', '<objects><view><constraints><constraint firstAttribute="height" id="Cn1-01-yza"/></constraints></view>'));
	expect(constraintFields(shadowed, top)).toEqual([]);
	const ambiguous = openDocument(source.replace('id="Btn-01-xyz"', 'id="Ttl-lb-001"'));
	expect(() => change(ambiguous, top, 'swapItems', true)).toThrow();
	expect(constraintFields(openDocument(source.replace('iOS.CocoaTouch', 'MacOSX.Cocoa')), top)).toEqual([]);
});
