import { afterAll, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { capture } from '../lib/exec.js';
import { readReport } from '../lib/ibtool.js';
import { inspect } from '../lib/inspect.js';
import { openDocument } from '../lib/model.js';
import { parsePlist } from '../lib/plistread.js';
import { setField } from '../lib/props.js';
import { addObject } from '../lib/structure.js';
import { newStoryboard, newXib } from '../lib/templates.js';
import { applyEdits } from '../lib/xml.js';
import { hasIbtool, scratch, warmUp } from './helpers';

warmUp();
const work = scratch();
afterAll(() => work.remove());

const fixture = (element: string, runtime = 'iOS.CocoaTouch') =>
	`<document targetRuntime="${runtime}"><objects>${element}</objects></document>`;
function fields(text: string, id = 'test') {
	return inspect(openDocument(text), id)!.sections.flatMap(section => section.fields);
}
const value = (text: string, key: string) => fields(text).find(field => field.id === key)?.value;
function change(text: string, key: string, next: unknown, id = 'test') {
	const doc = openDocument(text);
	return applyEdits(text, setField(doc, doc.objects.get(id), key, next));
}

test('a label has one autoshrink mode and only its current numerical limit is editable', () => {
	const fixed = fixture('<label id="test" text="Title" adjustsFontSizeToFit="NO" future="keep"/>');
	expect(value(fixed, 'autoshrink')).toBe('fixed');
	expect(fields(fixed).some(field => ['adjustsFontSizeToFit', 'minimumFontSize', 'minimumScaleFactor'].includes(field.id))).toBe(false);
	expect(() => change(fixed, 'minimumFontSize', 10)).toThrow();
	expect(() => change(fixed, 'adjustsFontSizeToFit', true)).toThrow();
	const scale = change(fixed, 'autoshrink', 'minimumScale');
	expect(value(scale, 'minimumScaleFactor')).toBe(0.5);
	expect(scale).not.toContain('adjustsFontSizeToFit');
	expect(() => change(scale, 'minimumScaleFactor', 0)).toThrow();
	expect(() => change(scale, 'minimumScaleFactor', 1.01)).toThrow();
	expect(() => change(scale, 'minimumFontSize', 9)).toThrow();
	const edited = change(scale, 'minimumScaleFactor', 0.75);
	expect(change(edited, 'autoshrink', 'minimumScale')).toBe(edited);
	const size = change(edited, 'autoshrink', 'minimumSize');
	expect(size).not.toContain('minimumScaleFactor');
	expect(value(size, 'minimumFontSize')).toBe(9);
	expect(() => change(size, 'minimumFontSize', 0)).toThrow();
	const restored = change(change(size, 'minimumFontSize', 10.5), 'autoshrink', 'fixed');
	expect(restored).toContain('adjustsFontSizeToFit="NO"');
	expect(restored).not.toContain('minimumFontSize');
	expect(restored).toContain('future="keep"');
	expect(change(restored, 'autoshrink', 'fixed')).toBe(restored);
});

test('IB gives the active scale precedence and a sizing edit repairs conflicting legacy attributes', () => {
	const old = fixture('<label id="test" minimumFontSize="7" minimumScaleFactor="0.4"/>');
	expect(value(old, 'autoshrink')).toBe('minimumScale');
	expect(change(old, 'numberOfLines', 3)).toContain('minimumFontSize="7" minimumScaleFactor="0.4"');
	expect(change(old, 'minimumScaleFactor', 0.4)).not.toContain('minimumFontSize');
	expect(change(old, 'autoshrink', 'minimumScale')).not.toContain('minimumFontSize');
	const off = old.replace('<label ', '<label adjustsFontSizeToFit="NO" ');
	expect(value(off, 'autoshrink')).toBe('fixed');
	expect(change(off, 'autoshrink', 'fixed')).not.toContain('minimum');
	expect(value(old.replace('0.4', '0'), 'autoshrink')).toBe('minimumSize');
	expect(value(fixture('<label id="test"/>'), 'autoshrink')).toBe('fixed');
});

test('sizing rule, text layout and text field sizing use distinct IB properties and restore their defaults', () => {
	for (const tag of ['label', 'textField']) {
		const text = fixture(`<${tag} id="test"/>`);
		expect(value(text, 'sizingRule')).toBe('typographic');
		const oversize = change(text, 'sizingRule', 'oversize');
		expect(oversize).toContain('sizingRule="oversize"');
		expect(change(oversize, 'sizingRule', 'typographic')).toBe(text);
		expect(() => change(text, 'textLayout', 'textKit1')).toThrow();
	}
	const field = fixture('<textField id="test" minimumFontSize="13"/>');
	expect(value(change(field, 'adjustsFontSizeToFit', false), 'minimumFontSize')).toBe(13);
	expect(() => change(field, 'autoshrink', 'minimumScale')).toThrow();
	const view = fixture('<textView id="test"/>');
	expect(value(view, 'textLayout')).toBe('default');
	const modern = change(change(view, 'textLayout', 'textKit1'), 'textLayout', 'textKit2');
	expect(modern).toContain('layoutManager="textKit2"');
	expect(change(modern, 'textLayout', 'default')).toBe(view);
	expect(() => change(view, 'textLayout', 'textKit3')).toThrow();
	expect(() => change(view, 'sizingRule', 'oversize')).toThrow();
});

test('marquee is a tvOS setting and a new tvOS label cannot use the obsolete point-size limit', () => {
	const tv = fixture('<label id="test"/>', 'tvOS.CocoaTouch');
	expect(change(tv, 'enablesMarqueeWhenAncestorFocused', true)).toContain('enablesMarqueeWhenAncestorFocused="YES"');
	expect(() => change(tv, 'autoshrink', 'minimumSize')).toThrow();
	expect(() => change(fixture('<label id="test"/>'), 'enablesMarqueeWhenAncestorFocused', true)).toThrow();
	const legacy = tv.replace('<label ', '<label minimumFontSize="10" ');
	expect(value(legacy, 'minimumFontSize')).toBe(10);
	expect(change(legacy, 'autoshrink', 'minimumScale')).not.toContain('minimumFontSize');
});

test('tvOS allows repairing editable legacy text views but never enables editing on a read-only view', () => {
	for (const attr of ['', ' editable="YES"']) {
		const old = fixture(`<textView id="test"${attr} future="keep"/>`, 'AppleTV');
		expect(value(old, 'editable')).toBe(true);
		expect(() => change(old, 'editable', true)).toThrow(/tvOS/);
		const repaired = change(old, 'editable', false);
		expect(repaired).toContain('editable="NO"');
		expect(repaired).toContain('future="keep"');
		expect(value(repaired, 'editable')).toBeUndefined();
		expect(fields(repaired).some(field => field.label === 'Editable')).toBe(false);
		expect(() => change(repaired, 'editable', true)).toThrow();
	}
	const ios = fixture('<textView id="test" editable="NO"/>');
	expect(value(change(ios, 'editable', true), 'editable')).toBe(true);
});

test.skipIf(!hasIbtool)('ibtool reopens tvOS read-only text views, marquee and sizing rules without warnings', async () => {
	let text = newStoryboard().replace('com.apple.InterfaceBuilder3.CocoaTouch.Storyboard.XIB', 'com.apple.InterfaceBuilder.AppleTV.Storyboard')
		.replace('iOS.CocoaTouch', 'AppleTV').replace('identifier="iOS"', 'identifier="tvOS"')
		.replace(/<device [^>]+\/>/, '').replace('width="393" height="852"', 'width="1920" height="1080"');
	const root = openDocument(text).initialViewController!;
	function add(tag: string, edits: Record<string, unknown>) {
		const next = addObject(openDocument(text), root, tag);
		text = applyEdits(text, next.edits);
		for (const [key, value] of Object.entries(edits)) text = change(text, key, value, next.id);
		return next.id;
	}
	const label = add('label', { enablesMarqueeWhenAncestorFocused: true, sizingRule: 'oversize' });
	const field = add('textField', { sizingRule: 'oversize' });
	const layouts = ['default', 'textKit1', 'textKit2'];
	const views = layouts.map(textLayout => add('textView', { textLayout }));
	const written = join(work.dir, 'Reopened.storyboard');
	const compiled = join(work.dir, 'TV.storyboardc');
	const result = await capture('xcrun', ['ibtool', '--errors', '--warnings', '--notices', '--write', written,
		'--compile', compiled, work.write('TV.storyboard', text)]);
	expect(result.code, result.stdout + result.stderr).toBe(0);
	expect(readReport(result.stdout).issues).toEqual([]);
	expect(existsSync(compiled)).toBe(true);
	const reopened = readFileSync(written, 'utf8');
	const get = (id: string, key: string) => fields(reopened, id).find(f => f.id === key)?.value;
	expect(get(label, 'enablesMarqueeWhenAncestorFocused')).toBe(true);
	expect(get(label, 'sizingRule')).toBe('oversize');
	expect(get(field, 'sizingRule')).toBe('oversize');
	expect(views.map(id => get(id, 'textLayout'))).toEqual(layouts);
	for (const id of views) expect(() => change(reopened, 'editable', true, id)).toThrow();
}, 30000);

test.skipIf(!hasIbtool)('ibtool compiles and exports label limits, sizing rules and text layout modes after reopening', async () => {
	let text = newXib();
	const root = openDocument(text).topLevel.find(el => el.tag === 'view').id;
	const changes = new Map<string, Record<string, unknown>>();
	function add(tag: string, edits: Record<string, unknown>) {
		const next = addObject(openDocument(text), root, tag);
		text = applyEdits(text, next.edits);
		for (const [key, value] of Object.entries(edits)) text = change(text, key, value, next.id);
		changes.set(next.id, edits);
		return next.id;
	}
	const fixed = add('label', { autoshrink: 'fixed', sizingRule: 'typographic' });
	const scale = add('label', { autoshrink: 'minimumScale', minimumScaleFactor: 0.75 });
	const size = add('label', { autoshrink: 'minimumSize', minimumFontSize: 11.5, sizingRule: 'oversize' });
	const field = add('textField', { adjustsFontSizeToFit: true, minimumFontSize: 12, sizingRule: 'oversize' });
	const views = ['default', 'textKit1', 'textKit2'].map(textLayout => add('textView', { textLayout }));
	const file = work.write('Text.xib', text);
	const written = join(work.dir, 'Reopened.xib');
	const compiled = join(work.dir, 'Text.nib');
	const result = await capture('xcrun', ['ibtool', '--errors', '--warnings', '--notices', '--write', written, '--compile', compiled, file]);
	expect(result.code, result.stdout + result.stderr).toBe(0);
	expect(existsSync(compiled)).toBe(true);
	expect(readReport(result.stdout).issues).toEqual([]);
	const reopened = readFileSync(written, 'utf8');
	for (const [id, edits] of changes) {
		const actual = fields(reopened, id);
		for (const [key, value] of Object.entries(edits)) expect(actual.find(f => f.id === key)?.value, key).toEqual(value);
	}
	const properties = work.write('Properties.plist', `<plist version="1.0"><dict>
		<key>IBUILabel</key><array><string>ibInspectedAutoshrinkMode</string><string>sizingRule</string><string>minimumScaleFactor</string><string>minimumFontSize</string></array>
		<key>IBUITextField</key><array><string>sizingRule</string><string>minimumFontSize</string></array>
		<key>IBUITextView</key><array><string>ibShadowedEncodedTextKitFlavor</string></array>
	</dict></plist>`);
	const exported = await capture('xcrun', ['ibtool', '--export', properties, written]);
	expect(exported.code, exported.stdout + exported.stderr).toBe(0);
	const data = parsePlist(exported.stdout)['com.apple.ibtool.document.export'];
	expect(data[fixed]).toEqual({ ibInspectedAutoshrinkMode: 0, sizingRule: 0, minimumScaleFactor: 0, minimumFontSize: 0 });
	expect(data[scale]).toEqual({ ibInspectedAutoshrinkMode: 1, sizingRule: 0, minimumScaleFactor: 0.75, minimumFontSize: 0 });
	expect(data[size]).toEqual({ ibInspectedAutoshrinkMode: 2, sizingRule: 1, minimumScaleFactor: 0, minimumFontSize: 11.5 });
	expect(data[field]).toEqual({ sizingRule: 1, minimumFontSize: 12 });
	expect(views.map(id => data[id].ibShadowedEncodedTextKitFlavor)).toEqual([0, 1, 2]);
}, 30000);
