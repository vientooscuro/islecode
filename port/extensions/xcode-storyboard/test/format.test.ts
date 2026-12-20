import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ibNumber, isId, newId, rectAttrs } from '../lib/format.js';
import { openDocument } from '../lib/model.js';

test('numbers follow Interface Builder: 0.0, integers bare, fractions shortest', () => {
	expect([0, -0, 20, 43.5, -8, 0.1 + 0.2, NaN, Infinity].map(ibNumber)).toEqual(['0.0', '0.0', '20', '43.5', '-8', '0.30000000000000004', undefined, undefined]);
	expect(rectAttrs({ x: 0, y: 64, width: 414, height: 43.5 })).toEqual([['x', '0.0'], ['y', '64'], ['width', '414'], ['height', '43.5']]);
});

test('ids look like abc-de-fgh and are unique', () => {
	const used = new Set<string>();
	const ids = Array.from({ length: 500 }, () => newId(used));
	expect(new Set(ids).size).toBe(500);
	expect(ids.every(isId)).toBe(true);
	expect(isId('abc-de-fg')).toBe(false);
	expect(isId('-1')).toBe(false);
	let n = 0;
	const first = newId(new Set(), () => n++ % 62);
	expect(first).toBe('abc-de-fgh'.replace(/./g, c => (c === '-' ? '-' : c)));
});

test('every id of the fixture has the shape', () => {
	const doc = openDocument(readFileSync(join(import.meta.dir, 'fixtures/Main.storyboard'), 'utf8'));
	for (const id of doc.ids) expect(isId(id), id).toBe(true);
});
