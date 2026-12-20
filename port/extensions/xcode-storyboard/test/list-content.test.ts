import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { listContentOf } from '../lib/cell-fields.js';
import { inspect } from '../lib/inspect.js';
import { brokenConnections, openDocument } from '../lib/model.js';
import { setField } from '../lib/props.js';
import { addScene, changeTableMode, tableModes } from '../lib/structure.js';
import { newStoryboard, newXib } from '../lib/templates.js';
import { applyEdits, attr, child } from '../lib/xml.js';

const initial = newStoryboard();
const scene = addScene(openDocument(initial), 'tableViewController');
const prototypes = applyEdits(initial, scene.edits);
const doc = openDocument(prototypes);
const table = doc.objects.get(scene.id)!.children.find(item => item.tag === 'tableView')!;
const id = table.children.find(item => item.tag === 'tableViewCell')!.id;
const source = applyEdits(prototypes, changeTableMode(doc, table.id, 'static').edits);
const basic = 'IBUITableViewCellStyleDefault';
const subtitle = 'IBUITableViewCellStyleSubtitle';

function edit(text: string, key: string, value: unknown) {
	const current = openDocument(text);
	return applyEdits(text, setField(current, current.objects.get(id)!, key, value));
}
function change(text: string, values: Record<string, unknown>) {
	for (const [key, value] of Object.entries(values)) text = edit(text, key, value);
	return text;
}
const field = (text: string, key: string) => inspect(openDocument(text), id)!.sections.flatMap(s => s.fields).find(f => f.id === key);
const cell = (text: string) => openDocument(text).objects.get(id)!.el;
const config = (text: string) => listContentOf(cell(text), text);

test('a static table row exposes twelve list styles and keeps editable content across style changes', () => {
	const styles = field(source, 'style')!;
	expect(styles.values).toEqual(expect.arrayContaining(['cell', 'subtitleCell', 'valueCell', 'plainHeader', 'plainFooter',
		'groupedHeader', 'groupedFooter', 'sidebarCell', 'sidebarSubtitleCell', 'sidebarHeader', 'accompaniedSidebarCell', 'accompaniedSidebarSubtitleCell']));
	expect(styles.labels[subtitle]).toBe('Subtitle');
	const ready = edit(source, 'style', 'subtitleCell');
	expect(config(ready)).toMatchObject({ style: 'subtitleCell', text: 'Title', secondaryText: 'Subtitle' });
	expect(field(ready, 'cellText')).toBeUndefined();
	const filled = change(ready, {
		configurationText: 'New & Noteworthy', configurationSecondaryText: 'Both\nlines',
		configurationImageSystemName: 'heart.fill', configurationImageSymbolScale: 'large',
		prefersSideBySideTextAndSecondaryText: true, imageToTextPadding: 14,
		textToSecondaryTextHorizontalPadding: 7.5, textToSecondaryTextVerticalPadding: -2,
	});
	expect(config(filled)).toEqual({
		style: 'subtitleCell', text: 'New & Noteworthy', secondaryText: 'Both\nlines',
		image: { image: 'heart.fill', symbol: true, symbolScale: 'large' },
		prefersSideBySideTextAndSecondaryText: true, imageToTextPadding: 14,
		textToSecondaryTextHorizontalPadding: 7.5, textToSecondaryTextVerticalPadding: -2,
	});
	const next = edit(filled, 'style', 'cell');
	expect(config(next)).toEqual({ ...config(filled), style: 'cell' });
	expect(attr(cell(next), 'style')).toBeUndefined();
	expect(attr(child(cell(next), 'listContentConfiguration')!, 'style')).toBeUndefined();
	expect(field(next, 'style')!.value).toBe('cell');
	const asset = change(next, { configurationImageSource: 'asset', configurationImage: 'Cart' });
	expect(config(asset).image).toEqual({ image: 'Cart', symbol: false });
	expect(config(edit(asset, 'configurationImage', '')).image).toBeUndefined();
	expect(() => edit(next, 'imageToTextPadding', Infinity)).toThrow();
	expect(() => edit(next, 'style', 'unlisted')).toThrow();
});

test('prototypes cannot silently lose a list configuration and existing standalone XIB content stays editable', () => {
	expect(field(prototypes, 'style')!.values).not.toContain('cell');
	expect(() => edit(prototypes, 'style', 'valueCell')).toThrow();
	const text = edit(source, 'style', 'sidebarHeader');
	const current = openDocument(text);
	expect(tableModes(current, table.id)?.modes).toEqual(['static']);
	expect(() => changeTableMode(current, table.id, 'prototypes')).toThrow(/style/i);
	const row = cell(text);
	const xib = newXib().replace('</objects>', text.slice(row.s, row.e) + '</objects>');
	expect(config(edit(xib, 'configurationText', 'Changed')).text).toBe('Changed');
	const blank = newXib().replace('</objects>', `<tableViewCell id="${id}"/></objects>`);
	expect(field(blank, 'style')!.values).not.toContain('cell');
	expect(() => edit(blank, 'style', 'cell')).toThrow();
	expect(() => edit(text.replace('<document ', '<document launchScreen="YES" '), 'configurationText', 'Changed')).toThrow();
});

test('switching between compatible styles moves both labels and the image in one document edit', () => {
	const original = change(source, {
		userLabel: 'Pinned', style: subtitle, cellText: 'Read & Discuss', cellDetailText: 'A "quote"',
		cellImageSystemName: 'book.fill', cellImageSymbolScale: 'small',
	});
	const configured = edit(original, 'style', 'sidebarSubtitleCell');
	expect(config(configured)).toMatchObject({
		text: 'Read & Discuss', secondaryText: 'A "quote"', image: { image: 'book.fill', symbol: true, symbolScale: 'small' },
	});
	expect(attr(cell(configured), 'userLabel')).toBe('Pinned');
	for (const key of ['style', 'textLabel', 'detailTextLabel', 'imageView']) expect(attr(cell(configured), key)).toBeUndefined();
	expect(child(child(cell(configured), 'tableViewCellContentView')!, 'subviews')).toBeUndefined();
	expect(() => edit(configured, 'style', basic)).toThrow(/secondary/i);
	expect(() => edit(configured, 'style', 'IBUITableViewCellStyleValue2')).toThrow(/image/i);
	expect(() => edit(configured, 'style', '')).toThrow(/clear/i);
	const restored = edit(configured, 'style', subtitle);
	expect(child(cell(restored), 'listContentConfiguration')).toBeUndefined();
	for (const key of ['cellText', 'cellDetailText', 'cellImage', 'cellImageSource', 'cellImageSymbolScale']) {
		expect(field(restored, key)?.value).toBe(field(original, key)?.value);
	}
	expect(openDocument(restored).duplicates).toBeUndefined();
	expect(brokenConnections(openDocument(restored))).toEqual([]);
	expect(tableModes(openDocument(restored), table.id)?.modes).toContain('prototypes');
});

test('a style change never discards label formatting, referenced views or unrelated siblings', () => {
	const original = change(source, { style: basic, cellText: 'Favourite' });
	const label = attr(cell(original), 'textLabel')!;
	for (const styled of [
		original.replace('text="Favourite"', 'text="Favourite" customClass="Heading"'),
		original.replace('type="system" pointSize="0.0"', 'type="boldSystem" pointSize="18"'),
		original.replace('</label>', '<color key="textColor" red="1" green="0" blue="0"/></label>'),
		original.replace('</label>', '<!-- metadata --></label>'),
	]) expect(() => edit(styled, 'style', 'valueCell')).toThrow(/label/i);
	const referenced = original.replace('</document>', `<future ref="${label}"/></document>`);
	expect(() => edit(referenced, 'style', 'cell')).toThrow(/referenc/i);
	const sibling = '<!-- retain --><label text="Sibling" id="Jkl-00-xyz"/>';
	const migrated = edit(original.replace('</subviews>', sibling + '</subviews>'), 'style', 'cell');
	expect(migrated).toContain(sibling);
	expect(config(migrated).text).toBe('Favourite');
});

test('keyed text stays keyed, metadata is preserved and unsupported conversions explain what to reset', () => {
	const plain = edit(source, 'style', 'subtitleCell');
	const tagged = plain.replace(' text="Title"', '').replace(/(<listContentConfiguration [^>]+)\/>/,
		'$1 future="keep"><string key="text">A &amp; B</string><!-- preserve --></listContentConfiguration>');
	expect(config(tagged).text).toBe('A & B');
	expect(edit(tagged, 'configurationText', 'C < D')).toBe(tagged.replace('A &amp; B', 'C &lt; D'));
	expect(() => edit(tagged, 'style', subtitle)).toThrow(/metadata|properties/i);
	const spacing = edit(plain, 'imageToTextPadding', 5);
	expect(() => edit(spacing, 'style', subtitle)).toThrow(/padding/i);
	expect(edit(edit(spacing, 'imageToTextPadding', 0), 'style', subtitle)).not.toContain('listContentConfiguration');
	const empty = change(plain, { configurationText: '', configurationSecondaryText: '', style: '' });
	expect(child(cell(empty), 'listContentConfiguration')).toBeUndefined();
	expect(attr(cell(empty), 'style')).toBeUndefined();
	const repeated = plain.replace('</tableViewCell>', '<listContentConfiguration key="contentConfiguration"/></tableViewCell>');
	expect(() => edit(repeated, 'configurationText', 'Ambiguous')).toThrow();
	expect(() => edit(repeated, 'style', basic)).toThrow();
});

test('the archived system font and nil colors of an Interface Builder cell can be migrated as plain text', () => {
	const original = readFileSync(join(import.meta.dir, 'fixtures/Main.storyboard'), 'utf8');
	const text = applyEdits(original, changeTableMode(openDocument(original), 'Tbl-01-jkl', 'static').edits);
	const current = openDocument(text);
	const selected = 'Cel-01-pqr';
	const updated = applyEdits(text, setField(current, current.objects.get(selected)!, 'style', 'sidebarCell'));
	const row = openDocument(updated).objects.get(selected)!;
	expect(listContentOf(row.el, updated)).toMatchObject({ style: 'sidebarCell', text: 'Title', secondaryText: '' });
	expect(attr(row.el, 'userLabel')).toBe('Cell');
	expect(updated).not.toContain('Cl1-01-mno');
});

test('unrecognized style encodings cannot be overwritten by a conversion', () => {
	const modern = edit(source, 'style', 'cell');
	const unknown = modern.replace('<listContentConfiguration ', '<listContentConfiguration style="future" ');
	expect(() => edit(unknown, 'style', subtitle)).toThrow();
	const conflicting = modern.replace('</tableViewCell>', '<reference key="style" ref="other"/></tableViewCell>');
	expect(() => edit(conflicting, 'style', 'valueCell')).toThrow();
	const keyed = source.replace('</tableViewCell>', '<string key="style">external</string></tableViewCell>');
	expect(() => edit(keyed, 'style', 'valueCell')).toThrow();
	const missing = modern.replace(' text="Title"', '').replace(/(<listContentConfiguration [^>]+)\/>/, '$1><reference key="text" ref="external"/></listContentConfiguration>');
	expect(() => edit(missing, 'configurationText', 'Changed')).toThrow();
});
