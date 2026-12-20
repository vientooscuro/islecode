import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

const { parseXcconfig, loadXcconfig, layers, effective, rows } = require('../lib/build-settings');
const { load } = require('../lib/pbxproj');
const text = readFileSync(`${import.meta.dir}/fixtures/pbx/groups.pbxproj`, 'utf8');
const project = load(text, '/w/GroupsApp.xcodeproj');
const app = project.targets.find((t: any) => t.name === 'GroupsApp');

test('configurations of the project and of a target', () => {
	expect(project.configurations().map((c: any) => c.name)).toEqual(['Debug', 'Release']);
	const debug = project.configurations(app.id)[0];
	expect(debug.settings.PRODUCT_BUNDLE_IDENTIFIER).toBe('dev.rscode.groups.app');
});

test('xcconfig: assignments, comments, conditions, includes', async () => {
	const files: Record<string, string> = {
		'/w/a.xcconfig': '// comment\n#include "b.xcconfig"\nFOO = 1 // trailing\nBAR[sdk=iphoneos*] = two\n',
		'/w/b.xcconfig': 'FOO = 0\nBAZ = $(inherited) x\n',
	};
	expect([...parseXcconfig('A = 1\n// x\nB=2 // y\n#include "c.xcconfig"\n').entries.entries()]).toEqual([['A', '1'], ['B', '2']]);
	const map = await loadXcconfig('/w/a.xcconfig', async (file: string) => files[file]);
	expect(Object.fromEntries(map)).toEqual({ FOO: '1', 'BAR[sdk=iphoneos*]': 'two', BAZ: '$(inherited) x' });
});

test('an include loop and a missing file do not hang or throw', async () => {
	const map = await loadXcconfig('/w/a.xcconfig', async (file: string) => (file === '/w/a.xcconfig' ? '#include "a.xcconfig"\n#include "gone.xcconfig"\nX = 1\n' : undefined));
	expect(Object.fromEntries(map)).toEqual({ X: '1' });
});

test('effective values name the layer that wins', () => {
	const stack = layers(project, app.id, 'Debug', { '/w/t.xcconfig': new Map([['MARKETING_VERSION', '9']]), '/w/p.xcconfig': new Map([['SWIFT_VERSION', '4'], ['ONLY_PROJECT_XC', 'y']]) });
	const values = effective(stack);
	expect(values.get('PRODUCT_BUNDLE_IDENTIFIER')).toMatchObject({ value: 'dev.rscode.groups.app', source: 'target' });
	expect(values.get('SWIFT_VERSION')).toMatchObject({ source: 'project' });
});

test('rows: stored settings per level, filtered by a search text, resolved values appended', () => {
	const stack = layers(project, app.id, 'Debug', {});
	const all = rows(effective(stack), undefined, '');
	expect(all.find((r: any) => r.key === 'PRODUCT_BUNDLE_IDENTIFIER')).toMatchObject({ value: 'dev.rscode.groups.app', source: 'target' });
	expect(rows(effective(stack), undefined, 'bundle_ident').map((r: any) => r.key)).toEqual(['PRODUCT_BUNDLE_IDENTIFIER']);
	const withResolved = rows(effective(stack), { ARCHS_STANDARD: 'arm64', PRODUCT_BUNDLE_IDENTIFIER: 'x' }, 'archs');
	expect(withResolved).toEqual([{ key: 'ARCHS_STANDARD', value: 'arm64', source: 'resolved', level: undefined }]);
});
