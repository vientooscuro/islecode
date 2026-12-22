import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { readLinkMap, classify } = require('../lib/link-map');
const fixture = join(import.meta.dir, 'fixtures/link-map.txt');

test('every byte of the file is in one group, and zero-fill and dead code in none', async () => {
	const map = await readLinkMap(fixture);
	expect(map).toMatchObject({ arch: 'arm64', total: 0x4c0 });
	expect(map.path).toEndWith('/Binary/App');
	expect(map.groups.map((group: any) => [group.kind, group.name, group.size])).toEqual([
		['target', 'App', 0x1a0], ['library', 'Kit', 0x180], ['library', 'Networking', 0xc0],
		['linker', 'Linker', 0xa4], ['other', 'Other Object Files', 0x30], ['dynamic', 'Dynamic Libraries', 0xc],
	]);
	const sum = (list: any[]) => list.reduce((total, item) => total + item.size, 0);
	expect(sum(map.groups)).toBe(map.total);
	expect(sum(map.sections)).toBe(map.total);
	for (const group of map.groups) expect(sum(group.files)).toBe(group.size);
});

test('names that share their bytes count once and literals are never shown', async () => {
	const map = await readLinkMap(fixture);
	expect(map.groups[0].files[0]).toEqual({ name: 'Tally.o', size: 0x120, more: 0, symbols: [{ name: '-[Tally increment]', size: 0x100 }, { name: 'String Literals', size: 0x20 }] });
	expect(JSON.stringify(map)).not.toMatch(/secret|second line|_unused|_buffer/);
});

test('an object keeps its largest symbols and says how many are left out', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'link-map-'));
	try {
		const file = join(dir, 'map.txt');
		const count = 2000;
		let address = 0x1000;
		const symbols = Array.from({ length: count }, (_, i) => {
			const line = `0x${address.toString(16)}\t0x${(i + 1).toString(16)}\t[  0] _f${i + 1}`;
			address += i + 1;
			return line;
		});
		writeFileSync(file, `# Object files:\n[  0] /a/b.o\n# Sections:\n0x1000\t0x${(address - 0x1000).toString(16)}\t__TEXT\t__text\n# Symbols:\n${symbols.join('\n')}\n`);
		const [group] = (await readLinkMap(file)).groups;
		expect(group.size).toBe(count * (count + 1) / 2);
		expect(group.files[0].symbols).toHaveLength(100);
		expect(group.files[0].symbols[0]).toEqual({ name: '_f2000', size: 2000 });
		expect(group.files[0].more).toBe(count - 100);
		writeFileSync(file, 'not a map\n');
		expect(readLinkMap(file)).rejects.toThrow('cannot read');
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test('classify knows a framework that is a static library', () => {
	expect(classify('/w/Ads.framework/Ads[arm64][12](GADView.o)')).toEqual({ kind: 'library', group: 'Ads', name: 'GADView.o' });
	expect(classify('/w/libz.a(inflate.o)')).toMatchObject({ kind: 'library', group: 'z' });
	expect(classify('/System/Library/PrivateFrameworks/UIKitCore.framework/UIKitCore')).toMatchObject({ kind: 'dynamic', name: 'UIKitCore' });
});
