import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { reset, state, vscode } from './vscode-mock';

mock.module('vscode', () => vscode);
const exec = require('../lib/exec');
const { signBuild: signFull } = require('../signing-source');
const PHONE = { type: 'iOSDevice', id: 'iosdevice-00008110-000A1C1234E8801E', name: 'Phone' };
const signBuild = async (env: any, args: string[], options: any = {}) => (await signFull(env, args, { destination: PHONE, ...options })).args;
const originals = { ...exec };
const { executeCommand } = vscode.commands;
const folders = Object.getOwnPropertyDescriptor(vscode.workspace, 'workspaceFolders')!;

const UDID = '00008110-000A1C1234E8801E';
const CERTIFICATE = 'C3ABFA6149447DFA2D65CE68D5A4631A9F1B8AAA';
const uuid = '11111111-1111-1111-1111-111111111111';
let environments: any[];
let root: string, project: string, logs: string[], asked: any[], printed: string[][], source: string, answer: any, style: string;
let env: any;
const args = () => ['-project', project, '-scheme', 'GroupsApp', '-configuration', 'Debug', '-destination', `id=${UDID}`, '-allowProvisioningUpdates', '-xcconfig', 'My.xcconfig', '-resultBundlePath', '/r', 'MODE=qa', 'build'];
const settings = (target: string, type: string) => ({ target, buildSettings: { PROJECT_FILE_PATH: project, SRCROOT: root, CONFIGURATION: 'Debug', PLATFORM_NAME: 'iphoneos', PRODUCT_TYPE: `com.apple.product-type.${type}`, PRODUCT_BUNDLE_IDENTIFIER: `com.example.${target}`, DEVELOPMENT_TEAM: 'TEAM123456', CODE_SIGN_STYLE: style, CODE_SIGN_ENTITLEMENTS: `${target}.entitlements` } });

beforeEach(() => {
	reset();
	root = realpathSync(mkdtempSync(join(tmpdir(), 'rscode-source-')));
	project = join(root, 'GroupsApp.xcodeproj');
	cpSync(resolve(import.meta.dir, '../../../fixtures/swift/ios-groups/GroupsApp.xcodeproj'), project, { recursive: true });
	Object.defineProperty(vscode.workspace, 'workspaceFolders', { configurable: true, value: [{ uri: { fsPath: root } }] });
	[logs, asked, printed, source, style] = [[], [], [], 'account', 'Automatic'];
	answer = { source: 'account', team: 'TEAM123456', certificate: CERTIFICATE, targets: [{ setting: 'com.example.GroupsApp', bundleId: 'com.example.GroupsApp', uuid }] };
	env = { root, output: { appendLine: (line: string) => logs.push(line) }, context: { globalStorageUri: { fsPath: join(root, 'storage') } } };
	(vscode.commands as any).executeCommand = async (id: string, argument: any) => {
		if (id === '_rscode.xcode.signingSource') return source;
		if (id === '_rscode.xcode.prepareSigning') return asked.push(argument), answer;
	};
	environments = [];
	exec.capture = async (_file: string, given: string[], options: any) => {
		printed.push(given);
		environments.push(options.env);
		return { code: 0, stderr: '', stdout: JSON.stringify(given.includes('-scheme') ? [settings('GroupsApp', 'application')] : [settings('GroupsKit', 'framework')]) };
	};
});
afterEach(() => {
	Object.assign(exec, originals);
	(vscode.commands as any).executeCommand = executeCommand;
	Object.defineProperty(vscode.workspace, 'workspaceFolders', folders);
	rmSync(root, { recursive: true, force: true });
});

test('without an account and a key nothing runs and no argument changes', async () => {
	source = 'none';
	expect(await signBuild(env, args())).toEqual(args());
	(vscode.commands as any).executeCommand = async () => { throw new Error("command not found"); };
	expect(await signBuild(env, args())).toEqual(args());
	const simulator = ['-scheme', 'A', 'build'];
	expect(await signBuild(env, simulator)).toEqual(simulator);
	expect([printed, asked, logs]).toEqual([[], [], Array(2).fill('Signing with the Xcode account.')]);
	expect(existsSync(join(root, 'storage'))).toBe(false);
});

test('a complete key comes before the account', async () => {
	const key = 'rscode.xcode.distribution.';
	Object.assign(state.config, { [key + 'apiKeyPath']: '/k', [key + 'apiKeyId']: 'K', [key + 'apiKeyIssuerId']: 'I' });
	expect(await signBuild(env, args())).toContain('-authenticationKeyPath');
	expect([printed, asked]).toEqual([[], []]);
	delete state.config[key + 'apiKeyId'];
	await expect(signBuild(env, args())).rejects.toThrow('apiKeyId');
});

test('the account signs through an xcconfig over the user\'s own, and Xcode gets no leave to change anything', async () => {
	const signed = await signBuild(env, args(), { device: { name: 'Phone', udid: 'other' } });
	expect(asked).toEqual([{ team: 'TEAM123456', platform: 'iphoneos', device: { name: 'Phone', udid: UDID }, targets: [{ bundleId: 'com.example.GroupsApp', setting: 'com.example.GroupsApp', entitlements: join(root, 'GroupsApp.entitlements'), appClip: false }] }]);
	expect(signed.slice(2)).toEqual(args().filter(arg => !['-allowProvisioningUpdates', '-xcconfig', 'My.xcconfig'].includes(arg)));
	const text = readFileSync(signed[1], 'utf8');
	expect(text).toStartWith(`#include "${join(root, 'My.xcconfig')}"\nCODE_SIGN_STYLE = Manual\n`);
	expect(text).toContain(`RSCODE_PROFILE_com_example_GroupsApp = ${uuid}`);
	expect(printed[0]).toEqual(['-project', project, '-scheme', 'GroupsApp', '-configuration', 'Debug', '-destination', `id=${UDID}`, '-xcconfig', 'My.xcconfig', 'MODE=qa', 'build', '-showBuildSettings', '-json']);
	expect(printed[1]).toEqual(['-project', project, '-target', 'GroupsKit', '-configuration', 'Debug', '-sdk', 'iphoneos', '-xcconfig', 'My.xcconfig', 'MODE=qa', '-showBuildSettings', '-json']);
	await signBuild(env, args());
	expect([readdirSync(join(root, 'storage/signing')).length, asked[1].device]).toEqual([1, undefined]);
	expect(logs).toEqual(Array(2).fill('Signing with the signed-in Apple Account.'));
});

test('Cancel ends the build, Xcode\'s account goes on with the first arguments, and a manual project is not asked about', async () => {
	answer = { canceled: true };
	await expect(signBuild(env, args())).rejects.toMatchObject({ name: 'AbortError' });
	answer = { source: 'xcode' };
	expect(await signBuild(env, args())).toEqual(args());
	style = 'Manual';
	expect(await signBuild(env, args())).toEqual(args());
	style = 'Automatic';
	answer = { failed: true };
	await expect(signBuild(env, args())).rejects.toMatchObject({ name: 'AbortError' });
	answer = { source: 'xcode', reason: 'team' };
	expect(await signBuild(env, args())).toEqual(args());
	expect(logs.at(-2)).toBe('The signed-in Apple Account is not in the team of the project.');
	expect(asked).toHaveLength(4);
});

test('a simulator, a Mac and a clean ask nobody: no account, no key and no question, also with half a key', async () => {
	const commands: string[] = [];
	const { executeCommand: before } = vscode.commands;
	(vscode.commands as any).executeCommand = async (id: string, argument: any) => (commands.push(id), before(id, argument));
	state.config['rscode.xcode.distribution.apiKeyPath'] = '/k';
	// A simulator has an id like a device, so only the picker tells them apart.
	const simulator = args().map(arg => arg === `id=${UDID}` ? 'id=8A2B4C1D-1111-2222-3333-444455556666' : arg);
	for (const destination of [{ type: 'iOSSimulator', id: 'iossimulator-8A2B' }, { type: 'generic', id: 'generic-ios-simulator' }, { type: 'watchOSSimulator', id: 'x' }]) {
		expect(await signFull(env, simulator, { destination })).toEqual({ args: simulator, env: {} });
	}
	const clean = [...args().slice(0, -1), 'clean'];
	expect(await signFull(env, clean, { destination: PHONE })).toEqual({ args: clean, env: {} });
	expect([commands, printed, asked, logs]).toEqual([[], [], [], []]);
	await expect(signBuild(env, args())).rejects.toThrow('apiKeyId');
	delete state.config['rscode.xcode.distribution.apiKeyPath'];
	for (const destination of [{ type: 'macOS', id: 'local' }, { type: 'macCatalyst', id: 'local' }, { type: 'generic', id: 'generic-macos' }, { type: 'visionOSHeadset', id: 'x' }, undefined]) {
		expect(await signFull(env, args(), { destination })).toEqual({ args: args(), env: {} });
	}
	expect([commands, printed, asked]).toEqual([[], [], []]);
	expect(new Set(logs)).toEqual(new Set(['Signing with the Xcode account.']));
	expect((await signFull(env, args(), { destination: { type: 'generic', id: 'generic-ios' } })).args[0]).toBe('-xcconfig');
});

test('an archive is asked for its own settings, and no simulator or Mac target is signed', async () => {
	await signBuild(env, [...args().slice(0, -1), 'archive']);
	expect(printed[0].slice(-3)).toEqual(['archive', '-showBuildSettings', '-json']);
	const { signedTargets } = require('../lib/signing-build');
	for (const PLATFORM_NAME of ['iphonesimulator', 'watchsimulator', 'xrsimulator', 'macosx']) {
		const entry = settings('App', 'application');
		expect(signedTargets(JSON.stringify([{ ...entry, buildSettings: { ...entry.buildSettings, PLATFORM_NAME } }]))).toEqual([]);
	}
});

test('XCODE_XCCONFIG_FILE stands over -xcconfig, so it is taken in and names our file', async () => {
	const both = (list: string[]) => list.map(file => `#include "${join(root, file)}"`);
	const includes = (file: string) => readFileSync(file, 'utf8').split('\n').filter(line => line.startsWith('#include'));
	const only = args().filter(arg => !['-xcconfig', 'My.xcconfig'].includes(arg));
	const environment = { PATH: '/bin', XCODE_XCCONFIG_FILE: join(root, 'Env.xcconfig') };
	const asOption = await signFull(env, args(), { destination: PHONE, environment: { PATH: '/bin' } });
	expect([asOption.env, includes(asOption.args[1])]).toEqual([{}, both(['My.xcconfig'])]);
	for (const [given, files] of [[only, ['Env.xcconfig']], [args(), ['My.xcconfig', 'Env.xcconfig']]] as const) {
		const signed = await signFull(env, given, { destination: PHONE, environment });
		expect(signed.args).not.toContain('-xcconfig');
		// The variable's own file comes last, as it had the last word.
		expect(includes(signed.env.XCODE_XCCONFIG_FILE)).toEqual(both([...files]));
	}
	expect(environments.at(-1)).toBe(environment);
	source = 'none';
	expect(await signFull(env, args(), { destination: PHONE, environment })).toEqual({ args: args(), env: {} });
	source = 'account';
	asked.length = 0;
	expect(await signFull(env, args(), { destination: PHONE, environment, fixedEnvironment: true })).toEqual({ args: args(), env: {} });
	expect([asked, logs.at(-2)]).toEqual([[], expect.stringContaining('XCODE_XCCONFIG_FILE is set')]);
});

test('an extension that another project makes leaves the build to Xcode', async () => {
	const file = join(project, 'project.pbxproj');
	const loaded = require('../lib/pbxproj').load(readFileSync(file, 'utf8'), project);
	const app = loaded.targets.find((target: any) => target.name === 'GroupsApp');
	const { foreignProducts } = require('../lib/signing-build');
	expect(foreignProducts(loaded, ['GroupsApp'])).toEqual([]);
	loaded.objects.REFERENCE = { isa: 'PBXReferenceProxy', path: 'Share.appex' };
	loaded.objects.FILE = { isa: 'PBXBuildFile', fileRef: 'REFERENCE' };
	loaded.objects.PHASE = { isa: 'PBXCopyFilesBuildPhase', files: ['FILE'] };
	loaded.objects[app.id].buildPhases.push('PHASE');
	expect(foreignProducts(loaded, ['GroupsApp'])).toEqual(['Share.appex']);
	expect(foreignProducts(loaded, ['GroupsKit'])).toEqual([]);
});
