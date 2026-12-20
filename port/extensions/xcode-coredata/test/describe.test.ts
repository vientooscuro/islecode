import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe } from '../lib/describe.js';
import { open, plain } from '../lib/model.js';
import { compileAndDump, haveXcode } from './support/momc';

const fixtures = join(import.meta.dir, 'fixtures');
const read = (folder: string, version: string) => readFileSync(join(fixtures, `${folder}.xcdatamodeld`, `${version}.xcdatamodel`, 'contents'), 'utf8');

test.skipIf(!haveXcode)('what the editor shows equals what Core Data loads, for every fixture', () => {
	for (const [folder, versions] of [['simple', ['Simple']], ['all', ['All']], ['inherit', ['Inherit']], ['versioned', ['Shop', 'Shop 2', 'Shop 3']]] as const) {
		const { errors, dumps } = compileAndDump(join(fixtures, `${folder}.xcdatamodeld`));
		expect(errors).toBe('');
		for (const version of versions) {
			expect(describe(plain(open(read(folder, version))))).toBe(dumps[version]);
		}
	}
}, 120000);
