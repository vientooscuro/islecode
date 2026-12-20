import { expect, test } from 'bun:test';
import { open, plain } from '../lib/model.js';
import { isModelName, newModelFiles, newModelText } from '../lib/new-model.js';
import { currentVersion } from '../lib/versions.js';
import { compileAndDump, haveXcode, writeModel } from './support/momc';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';

test('a new model reads as empty and names its current version', () => {
	const files = newModelFiles('Store', { language: 'Swift', toolsVersion: '25533', systemVersion: '25A354' });
	expect(Object.keys(files)).toEqual(['Store.xcdatamodeld/Store.xcdatamodel/contents', 'Store.xcdatamodeld/.xccurrentversion']);
	const model = plain(open(files['Store.xcdatamodeld/Store.xcdatamodel/contents']));
	expect(model.entities).toEqual([]);
	expect(model.attrs.sourceLanguage).toBe('Swift');
	expect(currentVersion(files['Store.xcdatamodeld/.xccurrentversion'])).toBe('Store.xcdatamodel');
});

test('names and settings are checked', () => {
	expect(isModelName('My Model')).toBe(true);
	for (const bad of ['', '../x', 'a/b', '.hidden', '1 ', 'x'.repeat(100), 'a\0b']) expect(isModelName(bad)).toBe(false);
	expect(() => newModelText({ language: 'Rust' })).toThrow();
	expect(() => newModelText({ toolsVersion: '"><x' })).toThrow();
});

test.skipIf(!haveXcode)('a new model compiles', () => {
	const dir = mkdtempSync(join(process.env.TMPDIR ?? '/tmp', 'coredata-new-'));
	try {
		const files = newModelFiles('Store');
		const folder = writeModel(dir, 'unused', {});
		void folder;
		const model = writeModel(dir, 'Store', Object.fromEntries(Object.entries(files).map(([key, value]) => [key.replace('Store.xcdatamodeld/', ''), value])));
		expect(compileAndDump(model).errors).toBe('');
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}, 60000);
