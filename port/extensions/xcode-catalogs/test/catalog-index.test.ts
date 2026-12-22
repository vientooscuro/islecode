import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { indexCatalog, previewOf, validateEntry } from '../catalog-index.js';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
let temp: string;
let root: string;
let catalog: string;

beforeEach(() => {
	temp = mkdtempSync(join(tmpdir(), 'asset-index-'));
	root = join(temp, 'Project');
	catalog = join(root, 'Art.xcassets');
	mkdirSync(catalog, { recursive: true });
});
afterEach(() => rmSync(temp, { recursive: true, force: true }));

function write(name: string, value: object | string = {}) {
	const file = join(catalog, name, 'Contents.json');
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
	return file;
}

test('the index keeps physical groups and duplicate names and skips group metadata', async () => {
	write('');
	write('UI', { properties: { 'provides-namespace': true } });
	const color = write('UI/Buttons/Tint.colorset');
	const image = write('UI/Tint.imageset');
	const icon = write('Logo.appiconset');
	const other = write('Samples.dataset');
	write('.hidden/Ignore.colorset');
	write('Nested.xcassets/Ignore.imageset');
	expect(await indexCatalog(catalog, root)).toEqual({
		entries: [
			{ name: 'Logo', group: '', kind: 'appiconset', file: icon },
			{ name: 'Samples', group: '', kind: 'other', file: other },
			{ name: 'Tint', group: 'UI', kind: 'imageset', file: image },
			{ name: 'Tint', group: 'UI/Buttons', kind: 'colorset', file: color },
		],
		truncated: false,
	});
});

test('previews use both appearances and preserve alpha in hexadecimal', async () => {
	write('Tint.colorset', readFileSync(join(import.meta.dir, 'fixtures/color.colorset.json'), 'utf8'));
	const { entries } = await indexCatalog(catalog, root);
	expect(await previewOf(entries[0], root)).toEqual({ light: '#007AFF', dark: '#FF800080', count: 3 });
});

test('an app icon previews by its smallest sharp slot, not by its smallest one', async () => {
	const dir = dirname(write('AppIcon.appiconset', { images: [
		{ filename: '29.png', idiom: 'iphone', scale: '1x', size: '29x29' },
		{ filename: '1024.png', idiom: 'ios-marketing', scale: '1x', size: '1024x1024' },
		{ filename: '80.png', idiom: 'iphone', scale: '2x', size: '40x40' },
	] }));
	for (const name of ['29.png', '80.png', '1024.png']) writeFileSync(join(dir, name), png);
	const { entries } = await indexCatalog(catalog, root);
	expect(await previewOf(entries[0], root)).toEqual({ count: 3, image: join(dir, '80.png') });
});

test('raster previews prefer regular 1x and fall back to another valid slot without serving oversized or mislabeled files', async () => {
	const dir = dirname(write('Badge.imageset', { images: [
		{ filename: 'alternate.png', scale: '2x' },
		{ filename: 'badge.png', scale: '1x' },
		{ filename: 'drawing.svg' },
	] }));
	const first = join(dir, 'badge.png');
	const second = join(dir, 'alternate.png');
	writeFileSync(first, png);
	writeFileSync(second, png);
	const { entries } = await indexCatalog(catalog, root);
	expect(await previewOf(entries[0], root)).toEqual({ count: 3, image: first });
	const oversized = Buffer.from(png);
	oversized.writeUInt32BE(4096, 16);
	oversized.writeUInt32BE(4096, 20);
	writeFileSync(first, oversized);
	expect(await previewOf(entries[0], root)).toEqual({ count: 3, image: second });
	writeFileSync(second, '<svg></svg>');
	expect(await previewOf(entries[0], root)).toEqual({ count: 3, error: expect.any(String) });
	truncateSync(first, 3 * 1024 * 1024);
	expect((await previewOf(entries[0], root)).image).toBeUndefined();
});

test('bad data, unbounded lists and invalid filenames stay local to the affected row', async () => {
	const file = write('Art.appiconset', '{');
	const { entries } = await indexCatalog(catalog, root);
	const preview = () => previewOf(entries[0], root);
	expect((await preview()).error).toBeTruthy();
	truncateSync(file, 256 * 1024);
	expect((await preview()).error).toBeTruthy();
	for (const images of [[null], Array(500).fill({}), [{ filename: '../secret.png' }]]) {
		write('Art.appiconset', { images });
		const result = await preview();
		expect(result.error).toBeTruthy();
		expect(result.image).toBeUndefined();
	}
	write('Art.appiconset', { images: [{ size: '1024x1024' }] });
	expect(await preview()).toEqual({ count: 1 });
});

test('catalog and preview both reject links, even when the set is replaced after scanning', async () => {
	const file = write('UI/Logo.imageset', { images: [{ filename: 'logo.png' }] });
	const outside = join(temp, 'outside');
	writeFileSync(outside, png);
	symlinkSync(outside, join(dirname(file), 'logo.png'));
	symlinkSync(dirname(file), join(catalog, 'Alias.imageset'));
	mkdirSync(join(catalog, 'Other.colorset'));
	symlinkSync(file, join(catalog, 'Other.colorset', 'Contents.json'));
	const { entries } = await indexCatalog(catalog, root);
	expect(entries).toHaveLength(1);
	expect((await previewOf(entries[0], root)).image).toBeUndefined();
	renameSync(dirname(file), join(temp, 'Moved'));
	writeFileSync(join(temp, 'Moved', 'Contents.json'), '{"images":[]}');
	symlinkSync(join(temp, 'Moved'), dirname(file));
	expect((await previewOf(entries[0], root)).error).toBeTruthy();
	expect((await indexCatalog(catalog, root)).entries).toEqual([]);
	expect((await previewOf({ ...entries[0], file: outside }, root)).error).toBeTruthy();
	await expect(indexCatalog(catalog, join(root, 'UI'))).rejects.toThrow();
});

test('opening a text-only set rechecks its file after indexing', async () => {
	const file = write('Samples.dataset');
	const { entries } = await indexCatalog(catalog, root);
	expect(await validateEntry(entries[0], root)).toBe(file);
	const moved = join(temp, 'Moved.json');
	renameSync(file, moved);
	symlinkSync(moved, file);
	await expect(validateEntry(entries[0], root)).rejects.toThrow('no longer available');
	expect((await previewOf(entries[0], root)).error).toBeTruthy();
});

test('deep catalogs return a partial inventory and cancellation propagates through both APIs', async () => {
	write('Logo.imageset', { images: [] });
	write('A/'.repeat(30) + 'Hidden.imageset');
	const { entries, truncated } = await indexCatalog(catalog, root);
	expect(truncated).toBeTrue();
	expect(entries).toHaveLength(1);
	const controller = new AbortController();
	const scan = indexCatalog(catalog, root, controller.signal);
	const preview = previewOf(entries[0], root, controller.signal);
	controller.abort();
	for (const result of await Promise.allSettled([scan, preview])) {
		expect(result).toMatchObject({ status: 'rejected', reason: { name: 'AbortError' } });
	}
});
