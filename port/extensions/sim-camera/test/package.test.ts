import { expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
const manifest = require('../package.json');
const sibling = require('../../xcode-previews/package.json');

test('the manifest is a built-in of the port, like its siblings', () => {
	expect(manifest).toMatchObject({ name: 'sim-camera', publisher: 'rscode', main: './extension.js', license: sibling.license, engines: { vscode: '^1.148.0' }, extensionDependencies: ['rscode.xcode'] });
	expect(manifest.capabilities.untrustedWorkspaces.supported).toBe(false);
	for (const command of manifest.contributes.commands) {
		expect(command.command).toStartWith('rscode.simCamera.');
		expect(command.category).toBe('Xcode');
		// Title case, as upstream's labels: every word but short connectives starts with a capital.
		for (const word of command.title.replace(/\.\.\.$/, '').split(' ')) expect(/^[A-Z]/.test(word) || ['with', 'for', 'of'].includes(word)).toBe(true);
	}
});

test('what ships is the extension and the library sources, not the test fixtures', () => {
	const root = path.join(import.meta.dir, '..');
	expect(fs.readdirSync(root).sort()).toEqual(['README.md', 'extension.js', 'kit', 'lib', 'package.json', 'test']);
	expect(fs.readdirSync(path.join(root, 'kit')).every(name => /\.(m|h)$/.test(name))).toBe(true);
	const fixtures = fs.readdirSync(path.join(root, 'test', 'fixtures'), { recursive: true }) as string[];
	expect(fixtures.filter(name => /\.(dylib|app|mp4|mov|ipa|o)$/.test(name))).toEqual([]);
});
