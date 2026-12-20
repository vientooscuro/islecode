// The container tree: folder listings with sizes, and the check that keeps every action inside the app's containers.
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const fs = require('node:fs/promises');
const files = require('../lib/files');
const { capture } = require('../lib/exec');

const root = mkdtempSync(join(tmpdir(), 'app-state-files-'));
const data = join(root, 'Data');
beforeAll(() => {
	mkdirSync(join(data, 'Documents', 'deep'), { recursive: true });
	mkdirSync(join(data, 'Library', 'Preferences'), { recursive: true });
	writeFileSync(join(data, 'Documents', 'deep', 'big.bin'), Buffer.alloc(64 * 1024));
	writeFileSync(join(data, 'Documents', 'store.sqlite'), 'x');
	writeFileSync(join(data, 'Documents', 'store.sqlite-wal'), 'x');
	writeFileSync(join(data, 'Documents', 'default.realm'), 'x');
	writeFileSync(join(data, files.METADATA), 'x');
	writeFileSync(join(data, 'b.txt'), 'hello');
	symlinkSync('/etc', join(data, 'link'));
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

test('a folder lists folders first, then files by name, with sizes, times and what each file is', async () => {
	const listing = await files.addSizes(data, await files.listFolder(data, fs), capture);
	expect(listing.entries.map((entry: any) => [entry.name, entry.kind])).toEqual([
		['Documents', 'dir'], ['Library', 'dir'], [files.METADATA, 'file'], ['b.txt', 'file'], ['link', 'link'],
	]);
	const documents = listing.entries[0];
	expect(documents.size).toBeGreaterThanOrEqual(64 * 1024);
	expect(listing.entries[3]).toMatchObject({ size: 5, path: join(data, 'b.txt') });
	expect(typeof listing.entries[3].mtime).toBe('number');
	expect(listing.entries[2].system).toBe(true);
	const inner = await files.listFolder(join(data, 'Documents'), fs);
	expect(inner.entries.map((entry: any) => [entry.name, !!entry.store, !!entry.realm])).toEqual([
		['deep', false, false], ['default.realm', false, true], ['store.sqlite', true, false], ['store.sqlite-wal', false, false],
	]);
	const cut = await files.listFolder(data, fs, 2);
	expect(cut.entries).toHaveLength(2);
	expect(cut.truncated).toBe(3);
	expect(files.fingerprint(cut)).not.toBe(files.fingerprint(listing));
});

test('only a path inside one of the containers passes, not one that climbs out of it', () => {
	const roots = [data, join(root, 'Group')];
	expect(files.inside(join(data, 'b.txt'), roots)).toBe(true);
	expect(files.inside(data, roots)).toBe(true);
	expect(files.inside(data, roots, { strict: true })).toBe(false);
	expect(files.inside(join(data, '..', 'Data2', 'x'), roots)).toBe(false);
	expect(files.inside(join(data, 'Documents', '..', '..', 'outside'), roots)).toBe(false);
	expect(files.inside(`${data}x/y`, roots)).toBe(false);
	expect(files.inside('relative/path', roots)).toBe(false);
	expect(files.inside(join(data, 'a\u0000b'), roots)).toBe(false);
	expect(files.inside(undefined, roots)).toBe(false);
});

test('du output gives each subfolder\u2019s size; the roots are the data and app group containers', () => {
	const sizes = files.parseDu(`8\t${data}/Documents\n4\t${data}/Library\n16\t${data}\n`);
	expect(sizes.get(join(data, 'Documents'))).toBe(8192);
	expect(files.roots({ data: '/d', groups: [{ id: 'group.x', path: '/g' }] })).toEqual([
		{ kind: 'dir', name: 'Data', path: '/d', root: true, detail: 'Data container' },
		{ kind: 'dir', name: 'group.x', path: '/g', root: true, detail: 'App group container' },
	]);
});
