import { expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { baseProduct, darwinProduct, mergeProduct, portProduct } from './product.ts';

const root = join(import.meta.dir, '../../..');

// New files too; a file deleted in the working tree is still listed.
function sources(...folders: string[]) {
	const listed = Bun.spawnSync(['git', 'ls-files', '--cached', '--others', '--exclude-standard', ...folders], { cwd: root }).stdout.toString().trim().split('\n');
	expect(listed.length).toBeGreaterThan(100);
	return listed.filter(file => existsSync(join(root, file)));
}

test('only macOS takes the darwin overlay, whose null removes a key', () => {
	expect(portProduct('linux')).toEqual(baseProduct());
	expect(portProduct('win32')).toEqual(baseProduct());
	const darwin = portProduct('darwin');
	for (const [key, value] of Object.entries(darwinProduct())) {
		if (value === null) {
			expect(key in darwin).toBe(false);
		} else {
			expect(darwin[key]).toBe(value);
		}
	}
	expect(darwin.release).toBe(baseProduct().release);
	expect(mergeProduct({ a: 1, b: 2 }, { b: null, c: 3 })).toEqual({ a: 1, c: 3 });
});

// A rename is an edit of port/product.darwin.json alone. Comments and tests may name the products, code that a user
// sees reads them from the product.
test('no display name is written in code, outside the product files', () => {
	const names = [...new Set([baseProduct(), darwinProduct()].flatMap(product => [product.nameShort, product.nameLong]))];
	const name = new RegExp(`\\b(${names.join('|')})\\b`);
	// Never shown: the HTTP user agent of the Windows proxy lookup.
	const allowed = new Set(['native/crates/exthost/src/request/windows.rs: let agent = wide("RSCode");']);
	const found = [];
	for (const file of sources('native/crates').filter(file => /\.(rs|json|md|html|js|mjs)$/.test(file) && !/(^|\/)(tests?\.rs$|tests\/)/.test(file))) {
		const text = readFileSync(join(root, file), 'utf8');
		// Inline test modules close the file.
		const code = file.endsWith('.rs') ? text.split(/^#\[cfg\((?:all\()?test\b[^\n]*\]\n(?:#\[[^\n]*\]\n)*mod \w+ \{/m)[0] : text;
		for (const line of code.split('\n').map(line => line.trim())) {
			if (!line.startsWith('//') && name.test(line.replace(/\s\/\/.*$/, '')) && !allowed.has(`${file}: ${line}`)) {
				found.push(`${file}: ${line.slice(0, 160)}`);
			}
		}
	}
	expect(found).toEqual([]);
});

test('the macOS names are in no other tool or workflow', () => {
	const { nameShort, applicationName, darwinBundleIdentifier, dataFolderName } = darwinProduct();
	const name = new RegExp([`\\b${nameShort}\\b`, `\\b${applicationName}\\b`, darwinBundleIdentifier, dataFolderName].map(value => value.replaceAll('.', '\\.')).join('|'));
	const files = sources('native/crates', 'port/tools', 'port/extensions', 'port/patches', '.github');
	expect(files.filter(file => /\.(rs|ts|json|md|yml|toml|py|sh|js|patch)$|\/[\w-]+$/.test(file) && name.test(readFileSync(join(root, file), 'utf8')))).toEqual([]);
});
