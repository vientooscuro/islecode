import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { open } from '../lib/model.js';
import { locate, parseDiagnostics, validate } from '../lib/momc.js';
import { haveXcode } from './support/momc';

const fixtures = join(import.meta.dir, 'fixtures');

test('momc lines become diagnostics with the entity and property', () => {
	const output = [
		'/p/Bad.xcdatamodeld/Bad.xcdatamodel:Book.title: error: Book.title must have a derivation expression [2]',
		'/p/Bad.xcdatamodeld/Bad.xcdatamodel:Author: warning: Author has more than 100 properties [7]',
		'Bad.xcdatamodel: note: Model Bad version checksum: abc',
		'noise',
	].join('\n');
	expect(parseDiagnostics(output)).toEqual([
		{ entity: 'Book', property: 'title', severity: 'error', text: 'Book.title must have a derivation expression' },
		{ entity: 'Author', property: undefined, severity: 'warning', text: 'Author has more than 100 properties' },
	]);
});

test('a diagnostic points at the name of its property, its entity or the model', () => {
	const text = readFileSync(join(fixtures, 'simple.xcdatamodeld/Simple.xcdatamodel/contents'), 'utf8');
	const parsed = open(text);
	const at = (item: any) => {
		const range = locate(parsed, item);
		return text.slice(range.start, range.end);
	};
	expect(at({ entity: 'Book', property: 'title' })).toBe('name="title"');
	expect(at({ entity: 'Book' })).toBe('name="Book"');
	expect(at({})).toStartWith('<model type=');
	expect(at({ entity: 'Gone', property: 'x' })).toStartWith('<model type=');
});

test.skipIf(!haveXcode)('validate runs momc and reports the errors of a bad model', async () => {
	const good = await validate(join(fixtures, 'simple.xcdatamodeld/Simple.xcdatamodel'));
	expect(good.code).toBe(0);
	expect(good.items).toEqual([]);
	const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = require('node:fs');
	const dir = mkdtempSync(join(process.env.TMPDIR ?? '/tmp', 'coredata-bad-'));
	try {
		mkdirSync(join(dir, 'Bad.xcdatamodel'));
		const text = readFileSync(join(fixtures, 'simple.xcdatamodeld/Simple.xcdatamodel/contents'), 'utf8').replace('<attribute name="title" attributeType="String"/>', '<attribute name="title" attributeType="String" derived="YES"/>');
		writeFileSync(join(dir, 'Bad.xcdatamodel/contents'), text);
		const bad = await validate(join(dir, 'Bad.xcdatamodel'));
		expect(bad.code).not.toBe(0);
		expect(bad.items.some(item => item.severity === 'error' && item.entity === 'Book' && item.property === 'title')).toBe(true);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}, 60000);
