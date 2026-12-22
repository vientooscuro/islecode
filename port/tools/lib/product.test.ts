import { expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildProduct } from '../package/app-files.ts';
import { baseProduct, portProduct } from './product.ts';

const root = join(import.meta.dir, '../../..');

// New files too; a file deleted in the working tree is still listed.
function sources(...folders: string[]) {
	const listed = Bun.spawnSync(['git', 'ls-files', '--cached', '--others', '--exclude-standard', ...folders], { cwd: root }).stdout.toString().trim().split('\n');
	expect(listed.length).toBeGreaterThan(100);
	return listed.filter(file => existsSync(join(root, file)));
}

const platforms = ['darwin', 'linux', 'win32'];
const urls = ['updateUrl', 'downloadUrl', 'releaseNotesUrl'];

function expectReleaseUrls(product: object, platform: string) {
	if (platform === 'darwin') {
		expect(product).toHaveProperty('updateUrl', 'https://github.com/vientooscuro/islecode/releases');
	} else {
		expect(product).not.toHaveProperty('updateUrl');
	}
	expect(product).not.toHaveProperty('downloadUrl');
	expect(product).not.toHaveProperty('releaseNotesUrl');
}

test.skipIf(!existsSync(join(root, 'upstream/package.json')))('each package has an independent identity, profile and protocol', async () => {
	for (const platform of platforms) {
		const product = await buildProduct(platform);
		expect(product).toMatchObject({
			nameShort: 'IsleCode', nameLong: 'IsleCode', applicationName: 'islecode', urlProtocol: 'islecode',
			dataFolderName: '.islecode', sharedDataFolderName: '.islecode-shared', release: baseProduct().release,
		});
		if (platform === 'darwin') {
			expect(product.darwinBundleIdentifier).toBe('com.vientooscuro.islecode');
		} else if (platform === 'linux') {
			expect(product.linuxDesktopName).toBe('com.vientooscuro.islecode');
			expect(product.linuxIconName).toBe('islecode');
		} else {
			expect(product.win32AppUserModelId).toBe('com.vientooscuro.islecode');
			expect(product.win32RegValueName).toBe(product.nameShort);
			expect(product.win32MutexName).toBe(product.applicationName);
			expect(product.target).toBeUndefined();
			for (const key of ['win32x64AppId', 'win32arm64AppId', 'win32x64UserAppId', 'win32arm64UserAppId']) {
				expect(product).not.toHaveProperty(key);
			}
		}
		expectReleaseUrls(product, platform);
	}
});

test('the overlay removes inherited feeds and preserves unrelated upstream properties', () => {
	const upstream = { ...Object.fromEntries(urls.map(key => [key, 'https://example.org/releases'])), builtInExtensions: [{ name: 'test.extension' }] };
	for (const platform of platforms) {
		const product = portProduct(platform, upstream);
		expect(product.builtInExtensions).toEqual(upstream.builtInExtensions);
		expectReleaseUrls(product, platform);
	}
});

// The previous product may still be named in migration comments and test fixtures.
test('native code does not display the previous product name', () => {
	const name = /\bRSCode\b/;
	const found = [];
	for (const file of sources('native/crates').filter(file => /\.(rs|json|md|html|js|mjs)$/.test(file) && !/(^|\/)(tests?\.rs$|tests\/)/.test(file))) {
		const text = readFileSync(join(root, file), 'utf8');
		// Inline test modules close the file.
		const code = file.endsWith('.rs') ? text.split(/^#\[cfg\((?:all\()?test\b[^\n]*\]\n(?:#\[[^\n]*\]\n)*mod \w+ \{/m)[0] : text;
		for (const line of code.split('\n').map(line => line.trim())) {
			if (!line.startsWith('//') && name.test(line.replace(/\s\/\/.*$/, ''))) {
				found.push(`${file}: ${line.slice(0, 160)}`);
			}
		}
	}
	expect(found).toEqual([]);
});
