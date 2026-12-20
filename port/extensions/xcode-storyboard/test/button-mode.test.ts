import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { inspect } from '../lib/inspect.js';
import { openDocument } from '../lib/model.js';
import { setField } from '../lib/props.js';
import { applyEdits } from '../lib/xml.js';

const id = 'Btn-01-xyz';
const story = readFileSync(join(import.meta.dir, 'fixtures/Main.storyboard'), 'utf8');
const button = (children: string) => `<document targetRuntime="iOS.CocoaTouch"><objects><button id="${id}">${children}</button></objects></document>`;
const edit = (text: string, value: string, key = 'configurationMode') => {
	const doc = openDocument(text);
	return applyEdits(text, setField(doc, doc.objects.get(id), key, value));
};
const value = (text: string, key: string) => inspect(openDocument(text), id)!.sections.flatMap(s => s.fields).find(f => f.id === key)?.value;

test('legacy buttons enable configuration without losing state titles, images or connections', () => {
	const normal = '<state key="normal" title="Default" image="Icon"/>';
	const extra = '<state key="disabled" title="Unavailable"/><connections><action id="Act-01-abc" selector="go:" destination="target"/></connections>';
	const plain = button(normal + extra);
	expect(value(plain, 'configurationMode')).toBe('legacy');
	const configured = edit(plain, 'configured');
	expect(value(configured, 'configurationMode')).toBe('configured');
	expect(value(configured, 'configurationStyle')).toBe('plain');
	expect(configured).toContain(normal);
	expect(configured).toContain('<action id="Act-01-abc" selector="go:" destination="target"/>');
	expect(edit(configured, 'configured')).toBe(configured);
	expect(edit(configured, 'legacy')).toBe(plain);
	expect(() => edit(configured, '')).toThrow();
});

test('a classic button preserves the configured title, image, font and colors on their compatible keys', () => {
	const config = '<buttonConfiguration key="configuration" title="Save &amp; Close" style="filled">' +
		'<imageReference key="image" image="heart" catalog="system" symbolScale="large"/>' +
		'<fontDescription key="titleFontDescription" type="system" pointSize="14" weight="semibold"/>' +
		'<color key="baseForegroundColor" systemColor="labelColor"/><color key="baseBackgroundColor" systemColor="systemBlueColor"/>' +
		'</buttonConfiguration>';
	const text = edit(button(config), 'legacy');
	expect(text).not.toContain('<buttonConfiguration');
	expect(value(text, 'title')).toBe('Save & Close');
	expect(value(text, 'image')).toBe('heart');
	expect(value(text, 'imageSource')).toBe('system');
	expect(value(text, 'imageSymbolScale')).toBe('large');
	expect(value(text, 'font')).toEqual({ kind: 'system', size: 14, weight: 'semibold' });
	expect(value(text, 'titleColor')).toEqual({ kind: 'system', name: 'labelColor' });
	expect(value(text, 'backgroundColor')).toEqual({ kind: 'system', name: 'systemBlueColor' });
});

test('an attributed title moves intact into an existing state and the configuration background becomes a state image', () => {
	const run = '<attributedString key="attributedTitle"><fragment content="A &amp; B"><attributes><font key="NSFont" metaFont="system" size="18"/></attributes></fragment></attributedString>';
	const body = '<state key="normal" image="Logo"/><buttonConfiguration key="configuration" style="gray">' + run +
		'<backgroundConfiguration key="background" image="Backdrop"/></buttonConfiguration>';
	const text = edit(button(body), 'legacy');
	expect(text).toContain(run);
	expect(value(text, 'title')).toBe('A & B');
	expect(value(text, 'titleFormat')).toBe('attributed');
	expect(value(text, 'titleRun0FontSize')).toBe(18);
	expect(value(text, 'image')).toBe('Logo');
	expect(value(text, 'backgroundImage')).toBe('Backdrop');
});

test('configuration changes refuse conflicting state data, unsupported properties and object references', () => {
	expect(() => edit(story, 'legacy')).toThrow(/title/i);
	const keepConfigured = edit(edit(story, '', 'title'), 'legacy');
	expect(value(keepConfigured, 'title')).toBe('Go');
	const keepLegacy = edit(edit(story, '', 'configurationTitle'), 'legacy');
	expect(value(keepLegacy, 'title')).toBe('Button');
	for (const inner of [
		'<buttonConfiguration key="configuration" subtitle="Secondary"/>',
		'<buttonConfiguration key="configuration" future="keep"/>',
		'<buttonConfiguration key="configuration"><!-- preserve --></buttonConfiguration>',
		'<buttonConfiguration key="configuration"><backgroundConfiguration key="background" strokeWidth="4"/></buttonConfiguration>',
		'<buttonConfiguration key="configuration"><color key="baseForegroundColor" ref="outside"/></buttonConfiguration>',
		'<buttonConfiguration key="configuration"><object id="extra"/></buttonConfiguration>',
		'<buttonConfiguration key="configuration"/><buttonConfiguration key="configuration"/>',
		'<state key="normal" image="Old"/><buttonConfiguration key="configuration" image="New"/>',
		'<state key="normal"/><state key="normal"/><buttonConfiguration key="configuration" title="Go"/>',
	]) expect(() => edit(button(inner), 'legacy')).toThrow();
	expect(() => edit(button('<object key="configuration" id="outside"/>'), 'configured')).toThrow();
	expect(() => edit(button('<buttonConfiguration key="configuration" ref="outside"/>'), 'legacy')).toThrow();
});

test('empty normal-state values accept migrated attributes and keyed values without duplicate keys', () => {
	const state = '<state key="normal" title="" image=""/>';
	const body = '<buttonConfiguration key="configuration" title="New"><imageReference key="image" image="heart" catalog="system"/></buttonConfiguration>';
	const text = edit(button(state + body), 'legacy');
	expect(value(text, 'title')).toBe('New');
	expect(value(text, 'image')).toBe('heart');
	expect(text).not.toContain('image=""');
	expect(() => edit(button('<reference key="configuration" ref="other"/>'), 'Test', 'configurationTitle')).toThrow();
	const ref = '<buttonConfiguration key="configuration"><reference key="background" ref="other"/></buttonConfiguration>';
	expect(() => edit(button(ref), 'Icon', 'configurationBackgroundImage')).toThrow();
	const doc = openDocument(button(ref));
	expect(() => setField(doc, doc.objects.get(id), 'configurationStrokeWidth', 2)).toThrow(/ambiguous/);
});

test('configured attributed titles use the run font and keep plain subtitle typography independent', () => {
	const title = '<fontDescription key="titleFontDescription" type="system" pointSize="18" weight="medium"/>';
	const subtitle = '<fontDescription key="subtitleFontDescription" type="system" pointSize="14" weight="bold"/>';
	const plain = button('<buttonConfiguration key="configuration" style="plain" title="Edit" subtitle="Details">' + title + subtitle + '</buttonConfiguration>');
	const text = edit(plain, 'attributed', 'configurationTitleFormat');
	expect(value(text, 'configurationTitle')).toBe('Edit');
	expect(value(text, 'configurationTitleRun0FontName')).toBe('.AppleSystemUIFontMedium');
	expect(value(text, 'configurationTitleRun0FontSize')).toBe(18);
	expect(value(text, 'configurationTitleFont')).toBeUndefined();
	expect(value(text, 'configurationSubtitleFont')).toEqual({ kind: 'boldSystem', size: 14 });
	expect(value(text, 'configurationSubtitleFontWeight')).toBe('bold');
	const formatted = openDocument(text);
	expect(() => setField(formatted, formatted.objects.get(id), 'configurationTitleFont', { kind: 'system', size: 18 })).toThrow();
	const both = edit(text, 'attributed', 'configurationSubtitleFormat');
	expect(value(both, 'configurationSubtitleRun0FontName')).toBe('.AppleSystemUIFontBold');
	expect(value(edit(both, 'plain', 'configurationSubtitleFormat'), 'configurationSubtitleFont')).toEqual({ kind: 'boldSystem', size: 14 });
	const run = applyEdits(text, setField(formatted, formatted.objects.get(id), 'configurationTitleRun0FontSize', 22));
	expect(value(edit(run, 'plain', 'configurationTitleFormat'), 'configurationTitleFont')).toEqual({ kind: 'system', size: 22, weight: 'medium' });
	const colored = openDocument(both);
	const separate = applyEdits(both, setField(colored, colored.objects.get(id), 'configurationSubtitleRun0Color', { kind: 'system', name: 'systemBlueColor' }));
	expect(() => edit(separate, 'plain', 'configurationSubtitleFormat')).toThrow(/share.*color/i);
});
