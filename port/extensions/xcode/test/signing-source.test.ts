import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { reset, state, vscode } from './vscode-mock';

mock.module('vscode', () => vscode);
const exec = require('../lib/exec');
const { signBuild } = require('../signing-source');
const originals = { ...exec };
const { executeCommand } = vscode.commands;
const folders = Object.getOwnPropertyDescriptor(vscode.workspace, 'workspaceFolders')!;

const UDID = '00008110-000A1C1234E8801E';
const CERTIFICATE = 'C3ABFA6149447DFA2D65CE68D5A4631A9F1B8AAA';
const uuid = '11111111-1111-1111-1111-111111111111';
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
	exec.capture = async (_file: string, given: string[]) => {
		printed.push(given);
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
	expect(asked).toEqual([{ team: 'TEAM123456', platform: 'iphoneos', device: { name: 'Phone', udid: UDID }, targets: [{ bundleId: 'com.example.GroupsApp', setting: 'com.example.GroupsApp', entitlements: join(root, 'GroupsApp.entitlements') }] }]);
	expect(signed.slice(2)).toEqual(args().filter(arg => !['-allowProvisioningUpdates', '-xcconfig', 'My.xcconfig'].includes(arg)));
	const text = readFileSync(signed[1], 'utf8');
	expect(text).toStartWith(`#include "${join(root, 'My.xcconfig')}"\nCODE_SIGN_STYLE = Manual\n`);
	expect(text).toContain(`RSCODE_PROFILE_com_example_GroupsApp = ${uuid}`);
	expect(printed[0]).toEqual(['-project', project, '-scheme', 'GroupsApp', '-configuration', 'Debug', '-destination', `id=${UDID}`, '-xcconfig', 'My.xcconfig', 'MODE=qa', '-showBuildSettings', '-json']);
	expect(printed[1]).toEqual(['-project', project, '-target', 'GroupsKit', '-configuration', 'Debug', '-sdk', 'iphoneos', '-xcconfig', 'My.xcconfig', '-showBuildSettings', '-json']);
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
	expect(asked).toHaveLength(2);
});
