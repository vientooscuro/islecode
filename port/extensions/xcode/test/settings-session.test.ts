import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

const { createSession } = require('../lib/settings-session');
const { load } = require('../lib/pbxproj');
const text = readFileSync(`${import.meta.dir}/fixtures/pbx/groups.pbxproj`, 'utf8');
const PROJECT = '/w/GroupsApp.xcodeproj';

function harness(overrides: any = {}) {
	const posted: any[] = [];
	const cli: any[] = [];
	const written = new Map<string, string>();
	const files = new Map<string, string>(Object.entries(overrides.files ?? {}));
	let project = load(overrides.text ?? text, PROJECT);
	const session = createSession({
		targetName: overrides.target ?? 'GroupsApp',
		deps: {
			project: async () => project,
			xcconfigs: async () => ({}),
			readText: async (file: string) => files.get(file),
			edit: async (work: any) => {
				const ctx = {
					cli: async (command: string[], options: any, positionals: string[]) => (cli.push({ command, options, positionals }), { refs: [{ address: 'REF' }] }),
					editText: async () => {},
					writeExtra: async (file: string, content: string) => { written.set(file, content); files.set(file, content); },
					project,
				};
				return { value: await work(ctx) };
			},
			resolve: async () => ({ ARCHS_STANDARD: 'arm64', PRODUCT_NAME: 'GroupsApp' }),
			identities: async () => ['1) ABCDEF "Apple Development: Someone (XYZ)"'],
			ensureDir: async () => {},
			post: (message: any) => posted.push(message),
			warn: (message: string) => posted.push({ type: 'warn', message }),
		},
	});
	return { session, posted, cli, written, files, setProject: (p: any) => { project = p; } };
}

test('load posts the state of the target: fields, configurations, settings per configuration, packages', async () => {
	const { session, posted } = harness();
	await session.load();
	const state = posted.at(-1);
	expect(state.type).toBe('state');
	expect(state.target).toMatchObject({ name: 'GroupsApp', productType: 'Application' });
	expect(state.configurations).toEqual(['Debug', 'Release']);
	expect(state.fields.find((f: any) => f.id === 'bundleId').value).toBe('dev.rscode.groups.app');
	const rows = state.settings.Debug;
	expect(rows.find((r: any) => r.key === 'PRODUCT_BUNDLE_IDENTIFIER')).toMatchObject({ source: 'target', level: 'target' });
	expect(rows.find((r: any) => r.key === 'SWIFT_VERSION')).toMatchObject({ source: 'project', level: 'project' });
	expect(state.packages.map((p: any) => p.name)).toEqual(['Helpers']);
	expect(state.targets).toEqual(['GroupsApp', 'GroupsAppTests', 'GroupsKit']);
});

test('setField writes through the CLI, then the page gets fresh state', async () => {
	const { session, posted, cli } = harness();
	await session.onMessage({ type: 'setField', id: 'version', value: '2.0' });
	expect(cli[0]).toEqual({ command: ['pbxproj', 'settings', 'set'], options: { '--target': 'GroupsApp' }, positionals: ['MARKETING_VERSION=2.0'] });
	expect(posted.at(-1).type).toBe('state');
});

test('a bad message or a bad value is refused and says so; nothing is written', async () => {
	const { session, posted, cli } = harness();
	await session.onMessage({ type: 'nope' });
	await session.onMessage({ type: 'setField', id: 'bundleId', value: 'bad id' });
	expect(cli).toEqual([]);
	expect(posted.filter((m: any) => m.type === 'warn').length).toBe(2);
});

test('resolved values are loaded on request and listed as such', async () => {
	const { session, posted } = harness();
	await session.onMessage({ type: 'loadResolved', configuration: 'Debug' });
	const state = posted.at(-1);
	expect(state.settings.Debug.find((r: any) => r.key === 'ARCHS_STANDARD')).toMatchObject({ source: 'resolved', value: 'arm64' });
	expect(state.resolvedLoaded).toEqual(['Debug']);
});

test('Build Settings edits: project level and one configuration', async () => {
	const { session, cli } = harness();
	await session.onMessage({ type: 'setBuildSetting', key: 'SWIFT_VERSION', value: '6.0', level: 'project', configuration: null });
	await session.onMessage({ type: 'unsetBuildSetting', key: 'OTHER_LDFLAGS', level: 'target', configuration: 'Debug' });
	expect(cli.map((c: any) => [c.command[2], c.options, c.positionals])).toEqual([
		['set', {}, ['SWIFT_VERSION=6.0']],
		['unset', { '--target': 'GroupsApp', '--configuration': 'Debug' }, ['OTHER_LDFLAGS']],
	]);
});

test('a capability creates the entitlements file, names it in the target and adds the reference', async () => {
	const { session, cli, written } = harness();
	await session.onMessage({ type: 'setCapability', id: 'appGroups', enabled: true, values: ['group.dev.rscode.app'] });
	const [file, content] = [...written][0];
	expect(file).toBe('/w/GroupsApp/GroupsApp.entitlements');
	expect(content).toContain('<string>group.dev.rscode.app</string>');
	expect(cli[0]).toEqual({ command: ['pbxproj', 'settings', 'set'], options: { '--target': 'GroupsApp' }, positionals: ['CODE_SIGN_ENTITLEMENTS=GroupsApp/GroupsApp.entitlements'] });
});

test('an existing entitlements file is edited in place', async () => {
	const withEnt = text.replaceAll('PRODUCT_BUNDLE_IDENTIFIER = dev.rscode.groups.app;', 'PRODUCT_BUNDLE_IDENTIFIER = dev.rscode.groups.app;\n\t\t\t\tCODE_SIGN_ENTITLEMENTS = App/App.entitlements;');
	const { session, written, cli, posted } = harness({ text: withEnt, files: { '/w/App/App.entitlements': '<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0">\n<dict>\n\t<key>aps-environment</key>\n\t<string>development</string>\n</dict>\n</plist>\n' } });
	await session.load();
	expect(posted.at(-1).capabilities.find((c: any) => c.id === 'push').enabled).toBe(true);
	await session.onMessage({ type: 'setCapability', id: 'push', enabled: false, values: [] });
	expect([...written.keys()]).toEqual(['/w/App/App.entitlements']);
	expect(written.get('/w/App/App.entitlements')).not.toContain('aps-environment');
	expect(cli).toEqual([]);
});

test('Info keys: generated Info.plist keys are build settings', async () => {
	const { session, cli, posted } = harness();
	await session.load();
	expect(posted.at(-1).info.mode).toBe('build-settings');
	await session.onMessage({ type: 'setInfoKey', key: 'NSCameraUsageDescription', value: 'To scan' });
	expect(cli[0].positionals).toEqual(['INFOPLIST_KEY_NSCameraUsageDescription=To scan']);
	await session.onMessage({ type: 'removeInfoKey', key: 'NSCameraUsageDescription' });
	expect(cli[1]).toMatchObject({ command: ['pbxproj', 'settings', 'unset'], positionals: ['INFOPLIST_KEY_NSCameraUsageDescription'] });
});

test('packages: add, update and remove go to the CLI', async () => {
	const { session, cli } = harness();
	await session.onMessage({ type: 'addPackage', url: 'https://github.com/a/b.git', requirement: { kind: 'from', version: '1.0.0' }, products: ['B'], targets: ['GroupsApp'] });
	await session.onMessage({ type: 'updatePackage', package: 'b', requirement: { kind: 'exact', version: '1.1.0' } });
	await session.onMessage({ type: 'removePackage', package: 'b' });
	expect(cli.map((c: any) => c.command.join(' '))).toEqual(['dependency add', 'dependency update', 'dependency remove']);
});

test('signing identities only on request', async () => {
	const { session, posted } = harness();
	await session.load();
	expect(posted.some((m: any) => m.type === 'identities')).toBe(false);
	await session.onMessage({ type: 'listIdentities' });
	expect(posted.at(-1)).toEqual({ type: 'identities', lines: ['1) ABCDEF "Apple Development: Someone (XYZ)"'] });
});
