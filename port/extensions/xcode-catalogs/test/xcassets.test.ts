import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { applyEdits } from '../json.js';
import { assetKind, assetNameError, newContents, open, operations, safeFileName, uniqueName, viewOf } from '../xcassets.js';

const fixture = (name: string) => readFileSync(join(import.meta.dir, 'fixtures', name), 'utf8');
const image = fixture('image.imageset.json');
const icon = fixture('app.appiconset.json');
const color = fixture('color.colorset.json');

function run(text: string, kind: string, name: string, args: object) {
	return applyEdits(text, (operations as Record<string, Function>)[name](open(text, kind), args));
}
const lines = (a: string, b: string) => {
	const x = a.split('\n');
	const y = b.split('\n');
	let head = 0;
	while (head < x.length && head < y.length && x[head] === y[head]) head++;
	let tail = 0;
	while (tail < x.length - head && tail < y.length - head && x[x.length - 1 - tail] === y[y.length - 1 - tail]) tail++;
	return { removed: x.slice(head, x.length - tail), added: y.slice(head, y.length - tail) };
};

test('the kind comes from the folder of Contents.json', () => {
	expect(assetKind('/p/Assets.xcassets/Logo.imageset/Contents.json')).toBe('imageset');
	expect(assetKind('/p/A.xcassets/AppIcon.appiconset/Contents.json')).toBe('appiconset');
	expect(assetKind('/p/A.xcassets/Tint.colorset/Contents.json')).toBe('colorset');
	expect(assetKind('/p/A.xcassets/Contents.json')).toBeUndefined();
	expect(assetKind('/p/A.xcassets/Ref.brandassets/Contents.json')).toBeUndefined();
	expect(assetKind('/p/A.xcassets/Logo.imageset/Other.json')).toBeUndefined();
});

test('an image set reads slots, appearances and properties', () => {
	const view = viewOf(open(image, 'imageset'));
	expect(view.images.map((slot: any) => [slot.idiom, slot.scale, slot.ap, slot.filename])).toEqual([
		['universal', '1x', [], 'logo.png'],
		['universal', '2x', [], 'logo@2x.png'],
		['universal', '3x', [], undefined],
		['universal', '2x', ['dark'], 'logo-dark.png'],
		['iphone', undefined, [], 'vector.pdf'],
	]);
	expect(view.template).toBe('template');
	expect(view.vector).toBe(true);
});

test('an app icon separates the 1024 slots from the sizes list', () => {
	const view = viewOf(open(icon, 'appiconset'));
	expect(view.images.map((slot: any) => [slot.size, slot.ap.join(',')])).toEqual([['1024x1024', ''], ['1024x1024', 'dark'], ['1024x1024', 'tinted'], ['20x20', '']]);
});

test('a color set reads components, spaces and hex forms', () => {
	const colors = viewOf(open(color, 'colorset')).colors;
	expect(colors[0]).toMatchObject({ space: 'srgb', ap: [], comps: { red: 0, green: 0.478, blue: 1, alpha: 1 }, hex: '#007AFF' });
	expect(colors[1]).toMatchObject({ space: 'display-p3', ap: ['dark'], comps: { red: 1, green: 128 / 255, blue: 0, alpha: 0.5 }, hex: '#FF800080' });
	expect(colors[2]).toMatchObject({ space: 'gray-gamma-22', comps: { white: 0.25, alpha: 1 } });
});

test('reading never changes the text, and a bad file is an error', () => {
	for (const [text, kind] of [[image, 'imageset'], [icon, 'appiconset'], [color, 'colorset']]) {
		const doc = open(text, kind);
		viewOf(doc);
		expect(doc.text).toBe(text);
	}
	expect(() => open('{"images": [}', 'imageset')).toThrow(/line 1/);
	expect(() => open('[]', 'imageset')).toThrow(/not an asset/i);
	expect(() => open('{"images": 1}', 'imageset')).toThrow(/not an asset/i);
	expect(viewOf(open('{"info":{"version":1}}', 'imageset')).images).toEqual([]);
});

test('setting and clearing a file changes one line', () => {
	const set = run(image, 'imageset', 'setFile', { index: 2, filename: 'logo@3x.png' });
	expect(lines(image, set)).toEqual({ removed: [], added: ['      "filename" : "logo@3x.png",'] });
	const cleared = run(image, 'imageset', 'clearFile', { index: 0 });
	expect(lines(image, cleared)).toEqual({ removed: ['      "filename" : "logo.png",'], added: [] });
	const replaced = run(image, 'imageset', 'setFile', { index: 1, filename: 'new.png' });
	expect(lines(image, replaced)).toEqual({ removed: ['      "filename" : "logo@2x.png",'], added: ['      "filename" : "new.png",'] });
});

test('adding and removing slots', () => {
	const added = run(image, 'imageset', 'addSlot', { idiom: 'universal', scale: '3x', ap: ['dark'] });
	expect(viewOf(open(added, 'imageset')).images.at(-1)).toMatchObject({ idiom: 'universal', scale: '3x', ap: ['dark'] });
	expect(added).toContain('"appearance" : "luminosity"');
	const removed = run(image, 'imageset', 'removeSlot', { index: 2 });
	expect(viewOf(open(removed, 'imageset')).images.length).toBe(4);
	expect(lines(image, removed).added).toEqual([]);
	const icon2 = run(icon, 'appiconset', 'addSlot', { idiom: 'iphone', scale: '3x', size: '60x60', platform: undefined, ap: [] });
	expect(viewOf(open(icon2, 'appiconset')).images.at(-1)).toMatchObject({ size: '60x60', scale: '3x' });
	expect(() => run(image, 'imageset', 'removeSlot', { index: 40 })).toThrow(/no such/i);
});

test('properties are created and removed with their object', () => {
	expect(lines(image, run(image, 'imageset', 'setProp', { name: 'template-rendering-intent', value: 'original' }))).toEqual({ removed: ['    "template-rendering-intent" : "template"'], added: ['    "template-rendering-intent" : "original"'] });
	const bare = '{\n  "images" : [\n\n  ],\n  "info" : {\n    "author" : "xcode",\n    "version" : 1\n  }\n}';
	const withProp = run(bare, 'imageset', 'setProp', { name: 'preserves-vector-representation', value: true });
	expect(withProp).toContain('  "properties" : {\n    "preserves-vector-representation" : true\n  }');
	expect(run(withProp, 'imageset', 'setProp', { name: 'preserves-vector-representation', value: false })).toBe(bare.replace('[\n\n  ]', '[\n\n  ]'));
	const one = run(image, 'imageset', 'setProp', { name: 'template-rendering-intent', value: 'default' });
	expect(one).not.toContain('template-rendering-intent');
	expect(one).toContain('preserves-vector-representation');
});

test('editing one color component changes one line and keeps the layout', () => {
	const out = run(color, 'colorset', 'setColor', { index: 0, space: 'srgb', comps: { red: 0, green: 0.5, blue: 1, alpha: 1 } });
	expect(lines(color, out)).toEqual({ removed: ['          "green" : "0.478",'], added: ['          "green" : "0.500",'] });
	const hexForm = run(color, 'colorset', 'setColor', { index: 1, space: 'display-p3', comps: { red: 1, green: 0, blue: 0, alpha: 0.5 } });
	expect(lines(color, hexForm)).toEqual({ removed: ['          "green" : "0x80",'], added: ['          "green" : "0x00",'] });
	const space = run(color, 'colorset', 'setColor', { index: 0, space: 'display-p3', comps: { red: 0, green: 0.478, blue: 1, alpha: 1 } });
	expect(lines(color, space)).toEqual({ removed: ['        "color-space" : "srgb",'], added: ['        "color-space" : "display-p3",'] });
	const gray = run(color, 'colorset', 'setColor', { index: 0, space: 'gray-gamma-22', comps: { white: 0.5, alpha: 1 } });
	expect(viewOf(open(gray, 'colorset')).colors[0].comps).toEqual({ white: 0.5, alpha: 1 });
});

test('adding a dark color and removing one', () => {
	const added = run(color, 'colorset', 'addColor', { ap: ['high'] });
	expect(viewOf(open(added, 'colorset')).colors.at(-1)).toMatchObject({ ap: ['high'], space: 'srgb' });
	const removed = run(color, 'colorset', 'removeColor', { index: 1 });
	expect(viewOf(open(removed, 'colorset')).colors.length).toBe(2);
});

test('an empty color slot can get a color', () => {
	const text = '{\n  "colors" : [\n    {\n      "idiom" : "universal"\n    }\n  ],\n  "info" : {\n    "author" : "xcode",\n    "version" : 1\n  }\n}';
	expect(viewOf(open(text, 'colorset')).colors[0].comps).toBeUndefined();
	const out = run(text, 'colorset', 'setColor', { index: 0, space: 'srgb', comps: { red: 1, green: 0, blue: 0, alpha: 1 } });
	expect(out).toContain('"color" : {\n        "color-space" : "srgb"');
	expect(viewOf(open(out, 'colorset')).colors[0].hex).toBe('#FF0000');
});

test('new assets use Xcode defaults and a hand written file keeps its style', () => {
	expect(newContents('imageset')).toBe('{\n  "images" : [\n    {\n      "idiom" : "universal",\n      "scale" : "1x"\n    },\n    {\n      "idiom" : "universal",\n      "scale" : "2x"\n    },\n    {\n      "idiom" : "universal",\n      "scale" : "3x"\n    }\n  ],\n  "info" : {\n    "author" : "xcode",\n    "version" : 1\n  }\n}\n');
	expect(JSON.parse(newContents('appiconset')).images[0]).toEqual({ idiom: 'universal', platform: 'ios', size: '1024x1024' });
	expect(JSON.parse(newContents('colorset')).colors).toEqual([{ idiom: 'universal' }]);
	const crlf = image.replace(/\n/g, '\r\n');
	expect(run(crlf, 'imageset', 'addSlot', { idiom: 'ipad', scale: '1x', ap: [] }).replace(/\r\n/g, '')).not.toContain('\n');
});

test('file names are safe and never collide', () => {
	expect(safeFileName('logo.png')).toBe('logo.png');
	expect(safeFileName('Logo @2x.PNG')).toBe('Logo @2x.PNG');
	for (const bad of ['', '..', '../x.png', 'a/b.png', 'a\\b.png', '.hidden.png', 'x.exe', 'x', 'a\0.png', 'x'.repeat(300) + '.png', 'Contents.json']) {
		expect(safeFileName(bad), bad).toBeUndefined();
	}
	expect(uniqueName(new Set(['a.png', 'a 2.png']), 'a.png')).toBe('a 3.png');
	expect(uniqueName(new Set(['A.PNG']), 'a.png')).toBe('a 2.png');
	expect(uniqueName(new Set(), 'a.png')).toBe('a.png');
});

test('a new asset name is one folder name that is free', () => {
	expect(assetNameError('Logo', ['Other'])).toBeUndefined();
	expect(assetNameError('App Icon 2', [])).toBeUndefined();
	expect(assetNameError('logo', ['Logo.imageset'], 'imageset')).toMatch(/exists/);
	expect(assetNameError('Logo', ['Logo.imageset'], 'imageset')).toMatch(/exists/);
	for (const bad of ['', ' ', '.x', 'a/b', 'a\\b', '..', 'a:b', 'x'.repeat(200), 'a\0b', ' x', 'x ']) {
		expect(assetNameError(bad, []), JSON.stringify(bad)).toBeDefined();
	}
});
