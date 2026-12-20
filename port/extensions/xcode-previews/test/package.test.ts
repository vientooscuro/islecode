import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { reset, state, vscode } from '../../xcode/test/vscode-mock';
mock.module('vscode', () => ({ ...vscode, Uri: Object.assign(class {}, vscode.Uri) }));
const { create } = require('../../xcode/api');
const { load } = require('../../xcode/lib/pbxproj');
const ui = require('../../xcode/ui');
const { PreviewSession } = require('../lib/session');
const { cacheKey } = require('../lib/kit-build');

const badges = resolve(import.meta.dir, '../../../fixtures/swift/ios-previews/Packages/Badges');
const source = join(badges, 'Sources/Badges/StarBadge.swift');
const product = { name: 'Badges', type: { library: ['automatic'] }, targets: ['Badges'] };
const manifest = { platforms: [{ platformName: 'ios', version: '17.0' }], targets: [{ name: 'Badges', type: 'regular' }], products: [product] };
const devices = { devices: {
	'com.apple.CoreSimulator.SimRuntime.iOS-17-5': [{ name: 'Phone', udid: 'U', state: 'Booted' }],
	'com.apple.CoreSimulator.SimRuntime.iOS-16-0': [{ name: 'Too old', udid: 'S' }],
	'com.apple.CoreSimulator.SimRuntime.tvOS-17-5': [{ name: 'TV', udid: 'T' }],
} };
const destination = { type: 'iOSSimulator', name: 'Phone', id: 'U' };
let scratch: string, api: any, runner: any, dump: string, manifestDir: string, calls: string[][];

beforeEach(() => {
	reset();
	state.folders = [badges];
	state.pick = (items: any[]) => items[0];
	scratch = mkdtempSync(join(tmpdir(), 'rsp-test-'));
	calls = [];
	dump = JSON.stringify(manifest);
	manifestDir = '';
	api = create({ context: { workspaceState: { get: () => undefined } } });
	runner = spyOn(ui, 'runner').mockReturnValue({
		capture: async (file: string, args: string[], options: any) => {
			calls.push([file, ...args]);
			if (args.includes('dump-package')) {
				manifestDir = options.cwd;
				expect(readFileSync(join(manifestDir, 'Package.swift'))).toEqual(readFileSync(join(badges, 'Package.swift')));
				return { code: 0, stdout: dump };
			}
			return { code: 0, stdout: args[0] === 'simctl' ? JSON.stringify(devices) : 'fake' };
		},
		stream: async () => ({ code: 65 }),
	});
});

afterEach(() => {
	runner.mockRestore();
	rmSync(scratch, { recursive: true, force: true });
});

test('a standalone package activates previews and links its product in a disposable Debug simulator host', async () => {
	expect(require('../package.json').activationEvents).toContain('workspaceContains:Package.swift');
	const kitDir = join(scratch, 'kit');
	const cached = join(kitDir, await cacheKey({ files: [], xcodeBuild: 'fake', sdkVersion: 'fake' }));
	mkdirSync(cached, { recursive: true });
	writeFileSync(join(cached, 'RSPreviewKit.dylib'), '');
	const before = readdirSync(badges, { recursive: true });
	const session = new PreviewSession({ api, previewFile: source, kitDir, storageDir: scratch });
	try {
		await expect(session.start()).rejects.toThrow('build failed');
		const { selection } = session;
		expect(selection).toMatchObject({ configuration: 'Debug', destination, container: { kind: 'project' } });
		expect(selection.derivedDataPath).toBeUndefined();
		expect(selection.root).toBe(session.workDir);
		expect(selection.root.startsWith(badges)).toBe(false);
		const file = selection.container.path;
		const project = load(readFileSync(join(file, 'project.pbxproj'), 'utf8'), file);
		const objects = project.objects;
		const local = objects[project.root.packageReferences[0]];
		expect(local.isa).toBe('XCLocalSwiftPackageReference');
		expect(resolve(selection.root, local.relativePath)).toBe(badges);
		const target = objects[project.root.targets[0]];
		const ref = target.packageProductDependencies[0];
		expect(objects[ref].productName).toBe('Badges');
		const phase = target.buildPhases.map((id: string) => objects[id]).find((item: any) => item.isa === 'PBXFrameworksBuildPhase');
		expect(objects[phase.files[0]].productRef).toBe(ref);
		const debug = objects[target.buildConfigurationList].buildConfigurations.map((id: string) => objects[id]).find((item: any) => item.name === 'Debug');
		expect(debug.buildSettings.DEAD_CODE_STRIPPING).toBe('NO');
		expect(debug.buildSettings.OTHER_LDFLAGS).toContain('-all_load');
		expect(readFileSync(join(selection.root, selection.scheme, 'AppDelegate.swift'), 'utf8')).not.toContain('Badges');
		expect(manifestDir).not.toBe(badges);
		expect(existsSync(manifestDir)).toBe(false);
	} finally {
		await session.stop();
	}
	expect(existsSync(session.workDir)).toBe(false);
	expect(readdirSync(badges, { recursive: true })).toEqual(before);
});

test('an untrusted package and the inspector never execute the manifest', async () => {
	const commands = require('../package.json').contributes.menus.commandPalette;
	expect(commands.find((item: any) => item.command.endsWith('.viewHierarchy')).when).toContain('rscode.xcode.active');
	state.trusted = false;
	expect(await api.selection({ previewFile: source })).toBeUndefined();
	state.trusted = true;
	expect(await api.selection()).toBeUndefined();
	expect(calls).toEqual([]);
});

test('a file outside a trusted workspace cannot select a package', async () => {
	state.folders = [scratch];
	await expect(api.selection({ previewFile: source })).rejects.toThrow('workspace');
	expect(calls).toEqual([]);
});

test('a malformed or unsupported product stops before simulator selection', async () => {
	for (const text of ['invalid', '{}', JSON.stringify({ ...manifest, products: [{ ...product, type: { executable: null } }] }),
		JSON.stringify({ ...manifest, products: [{ ...product, name: undefined }] }),
		JSON.stringify({ ...manifest, products: [{ ...product, name: 'Badges"; import AnotherModule' }] }),
		JSON.stringify({ ...manifest, platforms: [{ platformName: 'macos', version: '14.0' }] }),
		JSON.stringify({ ...manifest, targets: [{ name: 'Badges', type: 'regular', exclude: ['StarBadge.swift'] }] })]) {
		dump = text;
		await expect(api.selection({ previewFile: source })).rejects.toThrow();
		expect(existsSync(manifestDir)).toBe(false);
	}
	expect(calls.some(args => args.includes('simctl'))).toBe(false);
});

test('cancelling the iOS simulator picker leaves no workspace or host changes', async () => {
	state.pick = () => undefined;
	const session = new PreviewSession({ api, previewFile: source });
	try {
		await expect(session.start()).rejects.toThrow('Choose');
		expect(calls.map(args => args[1])).toEqual(['swift', 'simctl']);
		expect(session.workDir).toBeUndefined();
		expect(existsSync(manifestDir)).toBe(false);
	} finally {
		await session.stop();
	}
});

test('the selected device must meet the target deployment version and the file can belong to an internal target', async () => {
	dump = JSON.stringify({
		...manifest, targets: [{ name: 'Library', type: 'regular', dependencies: [{ target: ['Inner', null] }] }, { name: 'Inner', type: 'regular', path: 'Sources/Badges', sources: ['StarBadge.swift'] }],
		products: [{ ...product, targets: ['Library'] }],
	});
	state.config['sweetpad.build.destination'] = { id: 'iossimulator-U', type: 'iOSSimulator' };
	state.pick = () => { throw new Error('Unexpected picker'); };
	const selection = await api.selection({ previewFile: source });
	expect(selection.packageProduct).toBe('Badges');
	expect(selection.destination).toEqual(destination);
	expect(selection.includesFile(source)).toBe(true);
	expect(selection.includesFile(join(badges, 'Sources/Badges/Other.swift'))).toBe(false);
	dump = dump.replace('17.0', '18.0');
	await expect(api.selection({ previewFile: source })).rejects.toThrow('18.0');
});

test('only libraries containing the active source and compatible iOS simulators are offered', async () => {
	dump = JSON.stringify({ ...manifest, products: [product, { ...product, name: 'More' }, { ...product, name: 'Other', targets: ['Unrelated'] }] });
	const picks: string[][] = [];
	state.pick = (items: any[]) => { picks.push(items.map(item => item.label)); return items.at(-1); };
	const selection = await api.selection({ previewFile: source });
	expect(picks).toEqual([['Badges', 'More'], ['Phone']]);
	expect(selection.destination).toEqual(destination);
	expect(selection.packageProduct).toBe('More');
	state.pick = () => undefined;
	expect(await api.selection({ previewFile: source })).toBeUndefined();
	expect(existsSync(manifestDir)).toBe(false);
});

test('an existing project still goes through the Xcode picker', async () => {
	const container = { kind: 'project', path: '/w/A.xcodeproj' };
	const choose = spyOn(ui, 'resolveSelection').mockResolvedValue({ missing: [], configuration: 'Debug', scheme: 'A', destination });
	try {
		expect(await create({ container }).selection({ previewFile: source })).toMatchObject({ container, scheme: 'A' });
		expect(calls).toEqual([]);
	} finally {
		choose.mockRestore();
	}
});
