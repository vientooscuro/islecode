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
	const ensured: string[] = [];
	const files = new Map<string, string>(Object.entries(overrides.files ?? {}));
	let project = load(overrides.text ?? text, PROJECT);
	const session = createSession({
		targetName: overrides.target ?? 'GroupsApp',
		deps: {
			project: async () => project,
			xcconfigs: async () => overrides.xcconfigs ?? {},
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
			accountTeams: async () => ({ supported: true, teams: [{ id: 'ABCDE12345', name: 'Example' }], complete: true }),
			openAccounts: async () => { posted.push({ type: 'opened' }); },
			ensureDir: async (dir: string) => { ensured.push(dir); },
			capabilityChanged: overrides.capabilityChanged,
			...('checkPath' in overrides ? { checkPath: overrides.checkPath } : { checkPath: async (file: string) => file.startsWith('/w/') }),
			post: (message: any) => posted.push(message),
			warn: (message: string) => posted.push({ type: 'warn', message }),
		},
	});
	return { session, posted, cli, written, files, ensured, setProject: (p: any) => { project = p; } };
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

test('Mac Catalyst rejects edits for other targets, disabled modes and invalid values before a write', async () => {
	for (const target of ['GroupsAppTests', 'GroupsKit', 'GroupsApp']) {
		const { session, cli, posted } = harness({ target });
		await session.onMessage({ type: 'setField', id: 'macCatalyst', value: target === 'GroupsApp' ? '1' : 'YES' });
		await session.onMessage({ type: 'setField', id: 'macCatalystInterface', value: '6' });
		expect(cli).toEqual([]);
		expect(posted.filter((m: any) => m.type === 'warn')).toHaveLength(2);
	}
	const { session, cli } = harness({ text: text.replaceAll('TARGETED_DEVICE_FAMILY = "1,2";', 'SUPPORTS_MACCATALYST = YES; TARGETED_DEVICE_FAMILY = "$(CUSTOM)";') });
	await session.onMessage({ type: 'setField', id: 'macCatalystInterface', value: '2' });
	expect(cli).toEqual([]);
});

test('conditional platform settings in a shared xcconfig prevent bulk Catalyst edits', async () => {
	const model = load(text, PROJECT);
	const configurations = model.configurations.bind(model);
	model.configurations = (id: string) => configurations(id).map((c: any) => ({ ...c, xcconfig: 'Base.xcconfig' }));
	const settings = new Map([['SUPPORTED_PLATFORMS[config=Debug]', 'iphoneos iphonesimulator']]);
	const { session, posted, cli, setProject } = harness({ xcconfigs: { 'Base.xcconfig': settings } });
	setProject(model);
	await session.load();
	expect(posted.at(-1).fields.some((f: any) => f.id === 'macCatalyst')).toBe(true);
	for (const [key, value] of [['SDKROOT[config=Release]', 'macosx'], ['SUPPORTED_PLATFORMS[config=Release]', 'watchos']]) {
		settings.clear();
		settings.set(key, value);
		await session.load();
		expect(posted.at(-1).fields.some((f: any) => f.id === 'macCatalyst')).toBe(false);
		await session.onMessage({ type: 'setField', id: 'macCatalyst', value: 'YES' });
		expect(cli).toEqual([]);
	}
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
	const offers: string[] = [];
	const withEnt = text.replaceAll('PRODUCT_BUNDLE_IDENTIFIER = dev.rscode.groups.app;', 'PRODUCT_BUNDLE_IDENTIFIER = dev.rscode.groups.app;\n\t\t\t\tCODE_SIGN_ENTITLEMENTS = App/App.entitlements;');
	const { session, written, cli, posted } = harness({ text: withEnt, capabilityChanged: (_: unknown, label: string) => offers.push(label), files: { '/w/App/App.entitlements': '<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0">\n<dict>\n\t<key>aps-environment</key>\n\t<string>development</string>\n</dict>\n</plist>\n' } });
	await session.load();
	expect(posted.at(-1).capabilities.find((c: any) => c.id === 'push').enabled).toBe(true);
	await session.onMessage({ type: 'setCapability', id: 'push', enabled: false, values: [] });
	expect([...written.keys()]).toEqual(['/w/App/App.entitlements']);
	expect(written.get('/w/App/App.entitlements')).not.toContain('aps-environment');
	expect(cli).toEqual([]);
	expect(offers).toHaveLength(0);
	await session.onMessage({ type: 'setCapability', id: 'push', enabled: true, values: [] });
	expect(offers).toHaveLength(1);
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

const hostile = (name: string) => text.replaceAll('/* GroupsApp */ = {\n\t\t\tisa = PBXNativeTarget', '/* x */ = {\n\t\t\tisa = PBXNativeTarget').replace(/name = GroupsApp;/, `name = "${name.replace('\0', '\\U0000')}";`);

test('a hostile target name never leaves the project folder: a checked single segment is used', async () => {
	for (const name of ['../../evil', 'a/b', '..', '-rf', '.hidden', 'x\0y']) {
		const { session, written, cli, ensured } = harness({ text: hostile(name), target: name });
		await session.onMessage({ type: 'setCapability', id: 'appGroups', enabled: true, values: ['group.dev.rscode.app'] });
		const files = [...written.keys()];
		expect(files.length).toBe(1);
		expect(files[0]).toBe('/w/Target/Target.entitlements');
		expect(ensured).toEqual(['/w/Target']);
		expect(cli[0].positionals).toEqual(['CODE_SIGN_ENTITLEMENTS=Target/Target.entitlements']);
	}
});

test('a path outside the workspace is neither read, nor created, nor written', async () => {
	const outside = text.replaceAll('PRODUCT_BUNDLE_IDENTIFIER = dev.rscode.groups.app;', 'PRODUCT_BUNDLE_IDENTIFIER = dev.rscode.groups.app;\n\t\t\t\tCODE_SIGN_ENTITLEMENTS = ../../outside/App.entitlements;');
	const h = harness({ text: outside, files: { '/outside/App.entitlements': '<plist><dict><key>aps-environment</key><string>development</string></dict></plist>' } });
	await h.session.load();
	expect(h.posted.at(-1).capabilities.find((c: any) => c.id === 'push').enabled).toBe(false);
	await h.session.onMessage({ type: 'setCapability', id: 'push', enabled: true, values: [] });
	expect(h.written.size).toBe(0);
	expect(h.ensured).toEqual([]);
	expect(h.posted.some((m: any) => m.type === 'warn' && /outside the workspace/.test(m.message))).toBe(true);
});

test('without a path check the session does not start', () => {
	expect(() => harness({ checkPath: undefined })).toThrow(/checkPath/);
});

test('a malformed entitlements file shows a message and stays untouched', async () => {
	const withEnt = text.replaceAll('PRODUCT_BUNDLE_IDENTIFIER = dev.rscode.groups.app;', 'PRODUCT_BUNDLE_IDENTIFIER = dev.rscode.groups.app;\n\t\t\t\tCODE_SIGN_ENTITLEMENTS = App/App.entitlements;');
	const h = harness({ text: withEnt, files: { '/w/App/App.entitlements': '<plist version="1.0"><dict><key>a</key><string>x</plist>' } });
	await h.session.onMessage({ type: 'setCapability', id: 'push', enabled: true, values: [] });
	expect(h.written.size).toBe(0);
	expect(h.posted.some((m: any) => m.type === 'warn' && /malformed/.test(m.message))).toBe(true);
});

test('draft writes acknowledge only their own successful request and refuse missing configuration names', async () => {
	const { session, posted, cli } = harness();
	const message = { type:'setBuildSetting', level:'target', configuration:'Release', key:'SWIFT_VERSION', value:'6.1' };
	await session.onMessage({ ...message, requestId:11 });
	await session.load();
	await session.onMessage({ ...message, requestId:12, configuration:'Staging' });
	await session.onMessage({ ...message, requestId:13, configuration:'' });
	await session.onMessage({ ...message, requestId:14, key:'invalid key' });
	await session.onMessage({ ...message, requestId:'bad' });
	await session.onMessage({ type:'ready', requestId:15 });
	expect(cli.map((item: any) => item.options)).toEqual([{ '--target':'GroupsApp', '--configuration':'Release' }]);
	expect(posted.filter(m => m.type === 'applied')).toEqual([{ type:'applied', requestId:11 }]);
});

test('the teams of the accounts come on request and change nothing', async () => {
	const { session, posted, cli } = harness();
	await session.onMessage({ type: 'listTeams' });
	expect(posted).toEqual([{ type: 'accountTeams', supported: true, teams: [{ id: 'ABCDE12345', name: 'Example' }], complete: true }]);
	await session.onMessage({ type: 'openAccounts' });
	expect(posted.at(-1)).toEqual({ type: 'opened' });
	expect(cli).toEqual([]);
});
