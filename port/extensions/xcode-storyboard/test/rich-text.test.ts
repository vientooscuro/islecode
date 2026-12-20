import { expect, test } from 'bun:test';
import { drawOf } from '../lib/draw.js';
import { inspect } from '../lib/inspect.js';
import { openDocument } from '../lib/model.js';
import { setField, textRuns, textValue } from '../lib/props.js';
import { applyEdits } from '../lib/xml.js';
import { validate } from '../messages.js';

const fixture = (object: string) => `<document targetRuntime="iOS.CocoaTouch"><objects>${object}</objects></document>`;
const entry = (text: string) => openDocument(text).objects.get('test');
const value = (text: string, key: string) => inspect(openDocument(text), 'test')!.sections.flatMap(s => s.fields).find(f => f.id === key)?.value;
const edit = (text: string, field: string, value: unknown) => {
	const doc = openDocument(text);
	const request = validate({ type: 'setField', id: 'test', field, value })!;
	return applyEdits(text, setField(doc, doc.objects.get('test'), request.field, request.value));
};
const runs = '<fragment content="One "><attributes><font key="NSFont" size="18" name="HelveticaNeue-Bold"/><color key="NSColor" red="1" green="0" blue="0" alpha="1" colorSpace="custom" customColorSpace="sRGB"/></attributes></fragment><fragment><string key="content">Two &amp; More</string><attributes><font key="NSFont" size="12" name="HelveticaNeue"/><future key="Tracking" data="A"/></attributes></fragment>';
const rich = (fragments = runs) => fixture(`<label id="test" usesAttributedText="YES"><attributedString key="attributedText">${fragments}</attributedString></label>`);

test('attributed text and individual runs expose the same text and preserve their storage', () => {
	const source = rich();
	expect(textValue(entry(source).el, source)).toBe('One Two & More');
	expect(textValue(undefined, source)).toBeUndefined();
	expect(textRuns(entry(source).el, source)).toMatchObject([
		{ text: 'One ', font: { kind: 'custom', size: 18, name: 'HelveticaNeue-Bold' }, color: { r: 1, g: 0, b: 0 } },
		{ text: 'Two & More', font: { kind: 'custom', size: 12, name: 'HelveticaNeue' } },
	]);
	expect(value(source, 'textFormat')).toBe('attributed');
	expect(value(source, 'text')).toBe('One Two & More');
	expect(value(source, 'textRun1Text')).toBe('Two & More');
	expect(edit(source, 'text', 'One Two & More')).toBe(source);
	expect(edit(source, 'text', 'One Three & More')).toBe(source.replace('Two', 'Three'));
	expect(edit(source, 'textRun0Text', 'First & ')).toBe(source.replace('One ', 'First &amp; '));
	expect(edit(source, 'textRun1Text', 'Next\nLine <B>')).toBe(source.replace('Two &amp; More', 'Next\nLine &lt;B&gt;'));
});

test('replacing text across style boundaries keeps runs valid and never splits an emoji surrogate pair', () => {
	const text = rich('<fragment content="A💡"/><fragment content="B⭐"/>');
	const changed = edit(text, 'text', '😃🔥🎯🎉');
	expect(value(changed, 'textRun0Text')).toBe('😃🔥');
	expect(value(changed, 'textRun1Text')).toBe('🎯🎉');
	expect(value(edit(changed, 'text', '😃🔥⚡🎯🎉'), 'textRun1Text')).toBe('🎯🎉');
	expect(value(edit(changed, 'text', '🔥🎯'), 'text')).toBe('🔥🎯');
});

test('changing the color or font of one run retains every unknown property and an unchanged edit is empty', () => {
	const source = rich();
	const resized = edit(source, 'textRun1FontSize', 22);
	expect(resized).toBe(source.replace('size="12"', 'size="22"'));
	expect(value(resized, 'textRun0FontSize')).toBe(18);
	const renamed = edit(resized, 'textRun0FontName', 'HelveticaNeue-Medium');
	expect(renamed).toBe(resized.replace('HelveticaNeue-Bold', 'HelveticaNeue-Medium'));
	const color = { kind: 'system', name: 'systemGreenColor' };
	const colored = edit(source, 'textRun1Color', color);
	expect(value(colored, 'textRun1Color')).toEqual(color);
	expect(edit(colored, 'textRun1Color', color)).toBe(colored);
	expect(colored).toContain('<future key="Tracking" data="A"/>');
	expect(() => edit(source, 'textRun1FontName', '" bad')).toThrow();
	expect(() => edit(source, 'textRun1FontSize', -1)).toThrow();
	expect(() => edit(source, 'textFormat', 'plain')).toThrow();
});

test('plain and attributed conversions work on text attributes, keyed strings and separate button states', () => {
	for (const [object, key, text] of [
		['<label id="test" text="A &amp; B"/>', 'text', 'A & B'],
		['<textView id="test"><string key="text">Line 1\nLine 2</string></textView>', 'text', 'Line 1\nLine 2'],
		['<button id="test"><state key="normal" title="Main"/><state key="selected" title="Chosen"/></button>', 'selectedTitle', 'Chosen'],
	]) {
		const original = fixture(object);
		const rich = edit(original, key + 'Format', 'attributed');
		expect(value(rich, key)).toBe(text);
		expect(value(rich, key + 'Format')).toBe('attributed');
		const plain = edit(rich, key + 'Format', 'plain');
		expect(value(plain, key)).toBe(text);
		expect(value(plain, key + 'Format')).toBe('plain');
		expect(plain).not.toContain('<attributedString');
		if (key === 'selectedTitle') expect(value(plain, 'title')).toBe('Main');
	}
});

const red = { kind: 'rgb', r: 1, g: 0, b: 0, a: 1, space: 'sRGB' };
const semibold = { kind: 'system', size: 23, weight: 'semibold' };
const font = '<fontDescription key="fontDescription" type="system" weight="semibold" pointSize="23"/>';
const color = '<color key="textColor" red="1" green="0" blue="0" alpha="1" colorSpace="custom" customColorSpace="sRGB"/>';

test('a styled label transfers its font, color, alignment and line break in both directions', () => {
	const source = fixture(`<label id="test" textAlignment="right" lineBreakMode="headTruncation" text="One &amp; Two">${font}${color}<nil key="highlightedColor"/></label>`);
	const styled = edit(source, 'textFormat', 'attributed');
	expect(value(styled, 'textRun0FontSize')).toBe(23);
	expect(value(styled, 'textRun0FontName')).toBe('.AppleSystemUIFontDemi');
	expect(value(styled, 'textRun0Color')).toEqual(red);
	expect(value(styled, 'textRun0Alignment')).toBe('right');
	expect(value(styled, 'textRun0LineBreakMode')).toBe('truncatingHead');
	expect(textRuns(entry(styled).el, styled)).toEqual([{ text: 'One & Two', font: semibold, color: red, alignment: 'right' }]);
	expect(drawOf(entry(styled)).align).toBe('right');
	expect(styled).not.toContain('fontDescription');
	expect(styled).not.toContain('key="textColor"');
	expect(edit(styled, 'textFormat', 'attributed')).toBe(styled);
	const plain = edit(edit(styled, 'textRun0Split', 3), 'textFormat', 'plain');
	expect(value(plain, 'text')).toBe('One & Two');
	expect(value(plain, 'font')).toEqual(semibold);
	expect(value(plain, 'textColor')).toEqual(red);
	expect(value(plain, 'textAlignment')).toBe('right');
	expect(value(plain, 'lineBreakMode')).toBe('headTruncation');
	expect(plain).toContain('<nil key="highlightedColor"/>');
	expect(plain).not.toContain('usesAttributedText');
});

test('text inputs carry a custom font, a named color and multiline edits back to plain text', () => {
	for (const tag of ['textView', 'textField']) {
		const source = fixture(`<${tag} id="test" textAlignment="center"><string key="text">About &amp; Help</string><fontDescription key="fontDescription" name="HelveticaNeue-Bold" family="Helvetica Neue" pointSize="21"/><color key="textColor" name="Ink"/><textInputTraits key="textInputTraits"/></${tag}>`);
		let styled = edit(source, 'textFormat', 'attributed');
		expect(value(styled, 'textRun0FontName')).toBe('HelveticaNeue-Bold');
		expect(value(styled, 'textRun0Color')).toEqual({ kind: 'named', name: 'Ink' });
		styled = edit(styled, 'textRun0Alignment', 'right');
		styled = edit(styled, 'textRun0FontSize', 20);
		styled = edit(styled, 'textRun0Text', 'One\nTwo & More');
		const plain = edit(styled, 'textFormat', 'plain');
		expect(value(plain, 'text')).toBe('One\nTwo & More');
		expect(value(plain, 'font')).toEqual({ kind: 'custom', name: 'HelveticaNeue-Bold', size: 20 });
		expect(value(plain, 'textAlignment')).toBe('right');
		expect(value(plain, 'textColor')).toEqual({ kind: 'named', name: 'Ink' });
		expect(plain).toContain('<textInputTraits key="textInputTraits"/>');
	}
});

test('button states share a font but retain separate title colors across format changes', () => {
	const normal = '<state key="normal" title="Main"/>';
	const source = fixture(`<button id="test">${font}${normal}<state key="selected" title="Select">${color.replace('textColor', 'titleColor')}</state></button>`);
	const styled = edit(source, 'selectedTitleFormat', 'attributed');
	expect(value(styled, 'selectedTitleRun0Color')).toEqual(red);
	expect(value(styled, 'selectedTitleRun0FontSize')).toBe(23);
	expect(styled).toContain(font + normal);
	const plain = edit(styled, 'selectedTitleFormat', 'plain');
	expect(value(plain, 'selectedTitleColor')).toEqual(red);
	expect(value(plain, 'font')).toEqual(semibold);
	expect(plain).toContain(normal);
	expect(() => edit(edit(styled, 'selectedTitleRun0FontSize', 16), 'selectedTitleFormat', 'plain')).toThrow(/share.*font/i);
	const single = fixture('<button id="test"><state key="normal" title="Save"/></button>');
	const rendered = edit(edit(single, 'titleFormat', 'attributed'), 'titleRun0FontSize', 21);
	expect(value(edit(rendered, 'titleFormat', 'plain'), 'font')).toEqual({ kind: 'system', size: 21 });
});

test('plain text rejects independent run styles, unsupported typography, effects and metadata', () => {
	const styled = edit(fixture(`<label id="test" text="One Two">${font}${color}</label>`), 'textFormat', 'attributed');
	const split = edit(styled, 'textRun0Split', 4);
	for (const [field, next, reason] of [
		['FontSize', 19, /different.*font/i], ['Color', { kind: 'system', name: 'systemRedColor' }, /different.*color/i],
		['Alignment', 'center', /different.*alignment/i], ['Underline', true, /underline/i], ['LineSpacing', 3, /line spacing/i],
	] as const) expect(() => edit(edit(split, 'textRun1' + field, next), 'textFormat', 'plain')).toThrow(reason);
	for (const fragment of [
		'<fragment content="A"><attributes><font key="NSFont" metaFont="system"/><font key="NSFont" metaFont="systemBold"/></attributes></fragment>',
		'<fragment content="A"><attributes><font key="NSFont" metaFont="future"/></attributes></fragment>',
		'<fragment content="A"><attributes><color key="NSColor" id="external"/></attributes></fragment>',
		'<fragment content="A"><font key="NSFont" metaFont="system"/></fragment>',
		'<fragment content="A"><!--keep--></fragment>',
	]) expect(() => edit(rich(fragment), 'textFormat', 'plain')).toThrow();
});

test('converting fonts and traits with no lossless run representation explains what must change', () => {
	for (const [style, reason] of [
		['<fontDescription key="fontDescription" style="UICTFontTextStyleTitle2"/>', /dynamic type/i],
		['<fontDescription key="fontDescription" type="italicSystem" pointSize="16"/>', /italic/i],
		['<fontDescription key="fontDescription" type="system" pointSize="0.0"/>', /size/i],
		[font + font, /ambiguous/i], [color.replace('red=', 'ref="other" red='), /color/i],
		['<variation key="heightClass=compact">' + font + '</variation>', /size.class/i],
	] as const) expect(() => edit(fixture(`<label id="test" text="Title">${style}</label>`), 'textFormat', 'attributed')).toThrow(reason);
	expect(() => edit(fixture(`<label id="test" text="">${font}</label>`), 'textFormat', 'attributed')).toThrow(/empty/i);
});

test('legacy attributed XML can restore an untouched plain style but cannot overwrite a conflicting one', () => {
	const legacy = '<fontDescription key="fontDescription" style="UICTFontTextStyleTitle2"/>';
	const original = rich('<fragment content="Title"/>').replace('<attributedString', legacy + '<attributedString');
	expect(edit(original, 'textFormat', 'plain')).toContain(legacy);
	const aligned = rich('<fragment content="Title"><attributes><paragraphStyle key="NSParagraphStyle" alignment="center"/></attributes></fragment>')
		.replace('<label ', '<label textAlignment="right" ');
	expect(() => edit(aligned, 'textFormat', 'plain')).toThrow(/alignment/i);
	const duplicate = fixture('<button id="test"><state key="normal" title="A"/><state key="normal" title="B"/></button>');
	expect(() => edit(duplicate, 'titleFormat', 'attributed')).toThrow(/ambiguous/i);
});

test('reopened runs retain Display P3 and normalize equivalent numeric encodings', () => {
	const p3 = color.replace('textColor', 'NSColor').replace('sRGB', 'displayP3');
	const part = (text: string, style: string) => `<fragment content="${text}"><attributes>${style}<font key="NSFont" metaFont="systemBold"/></attributes></fragment>`;
	const source = rich(part('A', p3) + part('B', p3.replace('red="1"', 'red="1.0"')));
	const plain = edit(source, 'textFormat', 'plain');
	expect(value(plain, 'textColor')).toEqual({ ...red, space: 'displayP3' });
	expect(value(plain, 'font')).toEqual({ kind: 'boldSystem', size: 13 });
	expect(value(plain, 'text')).toBe('AB');
});

test('a missing font descriptor uses the plain control default that Interface Builder writes', () => {
	for (const [tag, size] of [['label', 17], ['textField', 12], ['textView', 17]] as const) {
		const styled = edit(fixture(`<${tag} id="test" text="Title"/>`), 'textFormat', 'attributed');
		expect(value(styled, 'textRun0FontSize')).toBe(size);
		expect(value(styled, 'textRun0FontName')).toBe('.AppleSystemUIFont');
	}
});

test('splitting a run duplicates its formatting and keeps both fragments independently editable', () => {
	const source = rich('<fragment content="A💡BC"><attributes><font key="NSFont" size="18" name="HelveticaNeue"/></attributes></fragment>');
	const split = edit(source, 'textRun0Split', 2);
	expect(value(split, 'textRun0Text')).toBe('A💡');
	expect(value(split, 'textRun1Text')).toBe('BC');
	expect(value(split, 'textRun1FontSize')).toBe(18);
	expect(value(edit(split, 'textRun1FontSize', 13), 'textRun0FontSize')).toBe(18);
	expect(() => edit(source, 'textRun0Split', 4)).toThrow();
	expect(() => edit(source, 'textRun0Split', 0)).toThrow();
});

test('unknown or ambiguous rich text cannot redirect edits to other objects', () => {
	for (const source of [
		rich('<fragment content="A"><string key="content">Another</string></fragment>'),
		rich('<fragment content="A" id="owner"/>'),
		rich('<future><fragment content="A"/></future>'),
		rich().replace('usesAttributedText="YES"', 'text="Conflicting"'),
		rich().replace('</label>', '<attributedString key="attributedText"/></label>'),
	]) expect(() => edit(source, 'text', 'Changed')).toThrow();
	expect(() => edit(rich('<fragment content="Test"><attributes><future id="abc" key="opaque"/></attributes></fragment>'), 'textRun0Split', 2)).toThrow();
	expect(() => edit(rich('<fragment content="Text"><attributes><color key="NSColor" ref="outside"/></attributes></fragment>'), 'textRun0Color', { kind: 'system', name: 'systemRedColor' })).toThrow();
	expect(() => edit(rich('<fragment content="Text"><attributes><font key="FutureFont" size="12" name="Arial"/></attributes></fragment>'), 'textFormat', 'plain')).toThrow();
	expect(() => edit(rich(), 'textRun1Target', 'other')).toThrow();
	expect(() => edit(fixture('<view id="test"/>'), 'textFormat', 'attributed')).toThrow();
});

test('the canvas can read a keyed title, a plain string and the active fragment without guessing another key', () => {
	const source = fixture('<label id="test"><string key="text"><![CDATA[A & B]]></string></label>');
	expect(textValue(entry(source).el, source)).toBe('A & B');
	expect(value(source, 'text')).toBe('A & B');
	expect(edit(source, 'text', 'A & B')).toBe(source);
	expect(textRuns(entry(source).el, source)).toBeUndefined();
	expect(textValue(entry(source).el, source, 'constructor')).toBeUndefined();
	const button = fixture(`<button id="test"><state key="normal"><attributedString key="attributedTitle">${runs}</attributedString></state></button>`);
	const state = entry(button).el.kids[0];
	expect(textValue(state, button, 'title')).toBe('One Two & More');
	expect(textRuns(state, button, 'title')![1].text).toBe('Two & More');
	expect(textValue(state, button, 'text')).toBeUndefined();
});

test('a 13 pt system font reopens after IB omits its default size and preserves the stored form', () => {
	const source = rich('<fragment content="Body"><attributes><font key="NSFont" metaFont="system"/></attributes></fragment>');
	expect(value(source, 'textRun0FontSize')).toBe(13);
	expect(textRuns(entry(source).el, source)![0].font).toEqual({ kind: 'system', size: 13 });
	expect(edit(source, 'textRun0FontSize', 13)).toBe(source);
	expect(edit(source, 'textRun0FontSize', 15)).toContain('metaFont="system" size="15"');
	const named = edit(source, 'textRun0FontName', 'HelveticaNeue');
	expect(value(named, 'textRun0FontSize')).toBe(13);
	expect(named).not.toContain('metaFont');
});

test('a run stores stroke and decoration colors, spacing, ligature and slant without affecting adjacent runs', () => {
	let text = rich('<fragment content="A"/><fragment content="B"/>');
	const red = { kind: 'system', name: 'systemRedColor' };
	const changes = {
		StrokeColor: red, UnderlineColor: red, StrikethroughColor: red, StrokeWidth: -2.5,
		Expansion: 0.2, Obliqueness: 0.4, Ligature: false,
	};
	for (const [key, next] of Object.entries(changes)) {
		text = edit(text, 'textRun1' + key, next);
		expect(value(text, 'textRun1' + key)).toEqual(next);
		expect(edit(text, 'textRun1' + key, next)).toBe(text);
	}
	expect(text).toContain('<fragment content="A"/>');
	expect(text).toContain('<integer key="NSLigature" value="0"/>');
	expect(textRuns(entry(text).el, text)![1]).toMatchObject({
		strokeColor: red, underlineColor: red, strikethroughColor: red, strokeWidth: -2.5, expansion: 0.2, obliqueness: 0.4, ligature: false,
	});
	expect(() => edit(text, 'textFormat', 'plain')).toThrow(/stroke color/i);
});

test('IB system fonts, kern, baseline, text decorations and paragraph attributes remain editable', () => {
	const source = rich('<fragment content="Intro"><attributes><font key="NSFont" metaFont="system" size="17"/><real key="NSKern" value="0.75"/><paragraphStyle key="NSParagraphStyle" alignment="left" lineBreakMode="wordWrapping" baseWritingDirection="natural" future="keep"/></attributes></fragment>');
	expect(textRuns(entry(source).el, source)![0].font).toEqual({ kind: 'system', size: 17 });
	expect(value(source, 'textRun0FontName')).toBe('.AppleSystemUIFont');
	expect(value(source, 'textRun0Kern')).toBe(0.75);
	const replaced = edit(source, 'textRun0FontName', 'HelveticaNeue-Bold');
	expect(replaced).not.toContain('metaFont=');
	let text = edit(replaced, 'textRun0Alignment', 'right');
	text = edit(text, 'textRun0Kern', 2);
	text = edit(text, 'textRun0BaselineOffset', -3);
	text = edit(text, 'textRun0Underline', true);
	text = edit(text, 'textRun0Strikethrough', true);
	text = edit(text, 'textRun0LineSpacing', 8);
	text = edit(text, 'textRun0MinimumLineHeight', 14);
	expect(value(text, 'textRun0BaselineOffset')).toBe(-3);
	expect(value(text, 'textRun0Underline')).toBe(true);
	expect(value(edit(text, 'textRun0Underline', false), 'textRun0Underline')).toBe(false);
	expect(value(text, 'textRun0LineSpacing')).toBe(8);
	expect(text.match(/<paragraphStyle /g)).toHaveLength(1);
	expect(text).toContain('future="keep"');
	expect(() => edit(text, 'textRun0MaximumLineHeight', 10)).toThrow();
	expect(() => edit(text, 'textRun0LineBreakMode', 'unknown')).toThrow();
	expect(() => edit(text, 'textRun0LineSpacing', -1)).toThrow();
});

test('a formatted label uses its runs, creates absent attributes and cannot make an attributed placeholder', () => {
	const label = fixture('<label id="test"><fontDescription key="fontDescription" type="system" pointSize="12"/><attributedString key="attributedText"><fragment content="A"/></attributedString></label>');
	expect(() => edit(label, 'font', { kind: 'system', size: 22 })).toThrow();
	expect(() => edit(label, 'textAlignment', 'center')).toThrow();
	const created = edit(label, 'textRun0Alignment', 'center');
	expect(created).toContain('usesAttributedText="YES"');
	expect(value(created, 'textRun0Alignment')).toBe('center');
	expect(value(created, 'textRun0LineBreakMode')).toBe('wordWrapping');
	const input = fixture('<textField id="test" placeholder="Name"/>');
	expect(() => edit(input, 'placeholderFormat', 'attributed')).toThrow();
	expect(value(edit(input, 'textFormat', 'attributed'), 'placeholder')).toBe('Name');
});
