import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createAssetLoader } from '../lib/assets.js';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const webp = Buffer.from('UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA', 'base64');
const url = (mime: string, data: Buffer) => `data:image/${mime};base64,${data.toString('base64')}`;
const day = url('png', png);
const night = url('webp', webp);
const dark = [{ appearance: 'luminosity', value: 'dark' }];
const empty = { images: [], colors: [] };
const uri = (fsPath: string) => ({ scheme: 'file', fsPath });

let temp: string;
let root: string;
let document: string;
let trusted: boolean;

function write(name: string, value: string | Buffer | object) {
	const file = join(root, name);
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, typeof value === 'string' || Buffer.isBuffer(value) ? value : JSON.stringify(value));
	return file;
}

function create(config = {}) {
	return createAssetLoader({ root: uri(root), document: uri(document), isTrusted: () => trusted, ...config });
}

beforeEach(() => {
	temp = realpathSync(mkdtempSync(join(tmpdir(), 'ib-assets-')));
	root = join(temp, 'App');
	document = write('Views/Base.lproj/Main.storyboard', '<document/>');
	trusted = true;
});
afterEach(() => rmSync(temp, { recursive: true, force: true }));

test('nested catalog namespaces, explicit dark overrides, scale fallback and only requested names', async () => {
	const catalog = 'UI/Art.xcassets';
	const set = `${catalog}/UI/Shapes/Filled/Star.imageset`;
	for (const sub of ['UI', 'UI/Shapes/Filled']) write(`${catalog}/${sub}/Contents.json`, { properties: { 'provides-namespace': true } });
	write(`${catalog}/UI/Shapes/Contents.json`, { properties: { 'provides-namespace': false } });
	write(`${set}/Contents.json`, { images: [
		{ idiom: 'universal', filename: 'small.png', scale: '1x' },
		{ idiom: 'universal', filename: 'unused.pdf', scale: '2x' },
		{ idiom: 'universal', filename: 'large.png', scale: '3x' },
		{ idiom: 'universal', filename: 'night.webp', scale: '2x', appearances: dark },
		{ idiom: 'watch', filename: 'night.webp', scale: '2x' },
	] });
	write(`${set}/small.png`, png);
	write(`${set}/large.png`, png);
	write(`${set}/night.webp`, webp);
	write('NotRequested.png', png);
	const loader = create();
	const name = 'UI/Filled/Star';
	expect(await loader.load({ images: [name, name, 'Star', 'large', 'UI/Shapes/Filled/Star'] })).toEqual({
		images: [{ name, scale: 3, light: day, dark: night, darkScale: 2 }], colors: [],
	});
	expect((await loader.load({ images: new Set([name]), scale: 1 })).images[0]).toMatchObject({ scale: 1, light: day, dark: night });
});

test('named colors keep alpha, hex components, grayscale, system variants and an independent image of the same name', async () => {
	write('Art.xcassets/Accent.colorset/Contents.json', { colors: [
		{ idiom: 'universal', color: { 'color-space': 'srgb', components: { red: '0xFF', green: '0x80', blue: '0.25', alpha: 0.5 } } },
		{ idiom: 'universal', appearances: dark, color: { 'color-space': 'gray-gamma-22', components: { white: '0.1' } } },
	] });
	write('Art.xcassets/Label.colorset/Contents.json', { colors: [{ color: { reference: 'labelColor' } }] });
	write('Art.xcassets/Bad.colorset/Contents.json', { colors: [{ color: { components: { white: 'invalid' } } }] });
	write('Art.xcassets/Huge.colorset/Contents.json', { colors: [{ color: { components: { white: '0'.repeat(100000) + '!' } } }] });
	write('Accent.png', png);
	expect(await create().load({ images: ['Accent'], colors: ['Accent', 'Label', 'Bad', 'Huge', 'Missing'] })).toEqual({
		images: [{ name: 'Accent', light: day, scale: 1 }],
		colors: [
			{ name: 'Accent', light: [1, 128 / 255, .25, .5], dark: [.1, .1, .1, 1] },
			{ name: 'Label', light: [0, 0, 0, 1], dark: [1, 1, 1, 1] },
		],
	});
});

test('standalone images accept @Nx suffixes and file extensions, never guess between colliding sources', async () => {
	write('Art/Hero@2x.png', png);
	write('Art/Hero@3x.png', png);
	write('Art/Duplicate.webp', webp);
	write('Other/Duplicate.webp', webp);
	for (const path of ['A', 'B']) {
		write(`${path}.xcassets/Icon.imageset/Contents.json`, { images: [{ filename: 'icon.png' }] });
		write(`${path}.xcassets/Icon.imageset/icon.png`, png);
	}
	write('Pods/Ignore.png', png);
	write('DerivedData/Ignore.png', png);
	const result = await create().load({ images: ['Hero', 'Hero.png', 'Hero@3x.png', 'Duplicate', 'Icon', 'Ignore'] });
	expect(result.images).toEqual([
		{ name: 'Hero', light: day, scale: 2 }, { name: 'Hero.png', light: day, scale: 2 }, { name: 'Hero@3x.png', light: day, scale: 3 },
	]);
});

test('restricted, external, non-file and symlinked documents cannot load resources, even from cache', async () => {
	write('Art/Hero.png', png);
	const external = write('../App-copy/External.xib', '<document/>');
	const link = join(root, 'Link.xib');
	symlinkSync(external, link);
	const request = { images: ['Hero'] };
	for (const options of [
		{ root: undefined }, { document: uri(link) }, { document: uri(external) }, { document: { scheme: 'untitled', fsPath: document } },
		{ root: { scheme: 'file', authority: 'other', fsPath: root } }, { isTrusted: undefined },
	]) expect(await create(options).load(request)).toEqual(empty);
	const loader = create();
	trusted = false;
	expect(await loader.load(request)).toEqual(empty);
	trusted = true;
	expect((await loader.load(request)).images).toHaveLength(1);
	trusted = false;
	expect(await loader.load(request)).toEqual(empty);
});

test('rejects traversals, links, lookalike formats, oversized files and implausible decoded dimensions', async () => {
	const outside = write('../secret.png', png);
	symlinkSync(outside, join(root, 'link.png'));
	symlinkSync(temp, join(root, 'escape'));
	for (const [name, filename] of [['Parent', '../../../secret.png'], ['Absolute', outside], ['Linked', 'local.png']]) {
		write(`Art.xcassets/${name}.imageset/Contents.json`, { images: [{ filename }] });
	}
	symlinkSync(outside, join(root, 'Art.xcassets/Linked.imageset/local.png'));
	write('Broken.png', '<svg onload=alert(1) />');
	write('NotJpeg.jpg', png);
	write('Script.svg', '<svg/>');
	write('Large.png', png);
	truncateSync(join(root, 'Large.png'), 8 * 1024 * 1024);
	const huge = Buffer.from(png);
	huge.writeUInt32BE(100000, 16);
	write('Bomb.png', huge);
	write('Art.xcassets/Z.colorset/Contents.json', '{');
	write('Ok.png', png);
	const result = await create().load({ images: ['../secret', 'escape/secret', 'secret', 'link', 'Parent', 'Absolute', 'Linked', 'Broken', 'NotJpeg', 'Script', 'Large', 'Bomb', 'Ok'], colors: ['Z'] });
	expect(result).toEqual({ images: [{ name: 'Ok', light: day, scale: 1 }], colors: [] });
});

test('a cached index and decoded results are reused until invalidation; disposing cancels work', async () => {
	const file = write('Cached.png', png);
	const loader = create();
	const names = { images: ['Cached', 'New'] };
	const previous = await loader.load(names);
	expect(previous.images).toHaveLength(1);
	renameSync(file, join(root, 'New.png'));
	expect(await loader.load(names)).toEqual(previous);
	loader.invalidate();
	expect((await loader.load(names)).images).toEqual([{ name: 'New', light: day, scale: 1 }]);
	loader.invalidate();
	const pending = loader.load(names);
	loader.dispose();
	expect(await pending).toEqual(empty);
	expect(await loader.load(names)).toEqual(empty);
});

test('equal-rank conflicting slots and oversized metadata cannot silently select the first resource', async () => {
	const set = 'Art.xcassets/Icon.imageset';
	write(`${set}/Contents.json`, { images: [{ filename: 'one.png', scale: '2x' }, { filename: 'two.webp', scale: '2x' }] });
	write(`${set}/one.png`, png);
	write(`${set}/two.webp`, webp);
	write('Art.xcassets/Oversized.colorset/Contents.json', { colors: [{ color: { components: { white: 1 } } }], padding: 'x'.repeat(256 * 1024) });
	expect(await create().load({ images: ['Icon'], colors: ['Oversized'] })).toEqual(empty);
});

test('caps names per request and never returns a potentially ambiguous partial inventory', async () => {
	const names = Array.from({ length: 52 }, (_, i) => `image${i}`);
	for (const name of names) write(`${name}.png`, png);
	const result = await create().load({ images: names });
	expect(result.images.map((image: any) => image.name)).toEqual(names.slice(0, 48));
	write(`${'Folder/'.repeat(26)}image0.png`, png);
	expect(await create().load({ images: ['image0'] })).toEqual(empty);
});

test('a linked ancestor substituted after the index was built never exposes a new image', async () => {
	write('Original.png', png);
	write('Assets/Unloaded.png', png);
	const outside = dirname(write('../Elsewhere/Unloaded.png', png));
	const loader = create();
	expect((await loader.load({ images: ['Original'] })).images[0].light).toBe(day);
	renameSync(join(root, 'Assets'), join(root, 'Moved'));
	symlinkSync(outside, join(root, 'Assets'));
	expect(await loader.load({ images: ['Unloaded'] })).toEqual(empty);
});
