import { afterAll, beforeAll, beforeEach, expect, mock, test } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { reset, state, vscode } from './vscode-mock';

mock.module('vscode', () => vscode);
// As in exec.test.ts: the first child of bun test can go unreported.
beforeAll(async () => {
	const child = require('node:child_process').spawn('/usr/bin/true');
	await Promise.race([new Promise(resolve => child.on('close', resolve)), Bun.sleep(500)]);
});

const fixtures = `${import.meta.dir}/fixtures`;
let dir: string;
let log: string;
let archivePath: string;
const realHome = process.env.HOME;

// A stub xcodebuild that records its arguments, and the export options file it was given; the archive is a folder with
// the two plists the commands read, written with the real layout.
beforeAll(() => {
	dir = mkdtempSync(join(tmpdir(), 'xcode-distribution-'));
	process.env.HOME = join(dir, 'home');
	log = join(dir, 'calls.log');
	writeFileSync(join(dir, 'xcodebuild'), `#!/bin/sh
echo "$@" >> ${log}
case "$*" in
*-list*) cat ${fixtures}/xcodebuild-list-project.json;;
*-exportOptionsPlist*) prev=; for a in "$@"; do [ "$prev" = -exportOptionsPlist ] && cat "$a" >> ${log}; prev=$a; done;;
*) echo "/w/A.swift:3:7: error: broken"; echo "** ARCHIVE SUCCEEDED **";;
esac
`);
	chmodSync(join(dir, 'xcodebuild'), 0o755);
	require('../ui').TOOLS.xcodebuild = join(dir, 'xcodebuild');
	archivePath = join(dir, 'home/Library/Developer/Xcode/Archives/2026-12-20/App 12-20-26, 1.00 AM.xcarchive');
	mkdirSync(join(archivePath, 'Products/Applications/App.app'), { recursive: true });
	const plist = (body: string) => `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict>${body}</dict></plist>\n`;
	writeFileSync(join(archivePath, 'Info.plist'), plist('<key>Name</key><string>App</string><key>SchemeName</key><string>ProbePlan</string><key>CreationDate</key><date>2026-12-20T01:00:00Z</date><key>ApplicationProperties</key><dict><key>ApplicationPath</key><string>Applications/App.app</string><key>CFBundleIdentifier</key><string>dev.example.app</string><key>Team</key><string>TEAM123</string></dict>'));
	writeFileSync(join(archivePath, 'Products/Applications/App.app/Info.plist'), plist('<key>CFBundleShortVersionString</key><string>1.2.3</string><key>CFBundleVersion</key><string>45</string><key>DTPlatformName</key><string>iphoneos</string>'));
});
afterAll(() => {
	process.env.HOME = realHome;
	rmSync(dir, { recursive: true, force: true });
});

const warnings: { text: string; options: any }[] = [];
let answer: string | undefined;

function environment() {
	const store = new Map<string, unknown>();
	return {
		context: { globalStorageUri: { fsPath: join(dir, 'storage') }, workspaceState: { get: (key: string) => store.get(key), update: async (key: string, value: unknown) => void store.set(key, value) } },
		container: { kind: 'project', path: '/w/Probe.xcodeproj' },
		root: tmpdir(),
		running: new Set(),
		output: { appendLine() {}, show() {} },
	};
}

beforeEach(() => {
	reset();
	writeFileSync(log, '');
	warnings.length = 0;
	answer = undefined;
	state.config['sweetpad.build.destination'] = { id: 'iossimulator-U', type: 'iOSSimulator' };
	(vscode.window as any).showWarningMessage = async (text: string, options: any) => (warnings.push({ text, options }), answer);
});

const calls = () => readFileSync(log, 'utf8').split('\n').filter(Boolean);
const distribution = () => require('../distribution');

test('the scheme the user chose is the scheme that is archived, for the platform of the chosen destination', async () => {
	state.config['sweetpad.build.scheme'] = 'ProbePlan';
	await distribution().archiveCommand(environment());
	const archive = calls().find(line => line.endsWith(' archive'))!;
	expect(archive).toContain('-scheme ProbePlan');
	expect(archive).toContain('-destination generic/platform=iOS');
	expect(archive).not.toContain('-configuration');
	expect(archive).toMatch(/-archivePath \S+Library\/Developer\/Xcode\/Archives\/\d{4}-\d{2}-\d{2}\/ProbePlan /);
	expect(state.diagnostics).toEqual([['/w/A.swift', [expect.objectContaining({ message: 'broken' })]]]);
});

test('a configuration the user set goes to the archive', async () => {
	state.config['sweetpad.build.scheme'] = 'Probe';
	state.config['rscode.xcode.distribution.configuration'] = 'Staging';
	await distribution().archiveCommand(environment());
	expect(calls().find(line => line.endsWith(' archive'))).toContain('-configuration Staging');
});

test.skipIf(process.platform !== 'darwin')('an upload asks first, in a modal that names app, version, build, team and destination, and a no uploads nothing', async () => {
	await distribution().uploadCommand(environment(), archivePath);
	expect(warnings).toHaveLength(1);
	expect(warnings[0].options.modal).toBe(true);
	for (const part of ['App (dev.example.app)', 'Version 1.2.3', 'Build 45', 'Team TEAM123', 'App Store Connect', 'Xcode account']) expect(warnings[0].options.detail).toContain(part);
	expect(calls().filter(line => line.includes('-exportArchive'))).toEqual([]);
});

test.skipIf(process.platform !== 'darwin')('a yes uploads with generated export options and the Xcode account', async () => {
	answer = 'Upload';
	await distribution().uploadCommand(environment(), archivePath);
	const [call] = calls().filter(line => line.includes('-exportArchive'));
	expect(call).toContain(`-archivePath ${archivePath}`);
	expect(call).toContain('-allowProvisioningUpdates');
	expect(call).not.toContain('-authenticationKeyPath');
	const text = readFileSync(log, 'utf8');
	expect(text).toContain('<string>app-store-connect</string>');
	expect(text).toContain('<key>destination</key>\n\t<string>upload</string>');
	expect(text).toContain('<string>TEAM123</string>');
});

test.skipIf(process.platform !== 'darwin')('an API key the user configured is passed as a path and ids, and never opened', async () => {
	answer = 'Upload';
	state.config['rscode.xcode.distribution.apiKeyPath'] = '/nonexistent/AuthKey_K1.p8';
	state.config['rscode.xcode.distribution.apiKeyId'] = 'K1';
	state.config['rscode.xcode.distribution.apiKeyIssuerId'] = 'I1';
	await distribution().uploadCommand(environment(), archivePath);
	const [call] = calls().filter(line => line.includes('-exportArchive'));
	expect(call).toContain('-authenticationKeyPath /nonexistent/AuthKey_K1.p8 -authenticationKeyID K1 -authenticationKeyIssuerID I1');
	expect(warnings[0].options.detail).toContain('App Store Connect API key');
});

test('a half-set key explains what to set and stops before the modal', async () => {
	answer = 'Upload';
	state.config['rscode.xcode.distribution.apiKeyPath'] = '/k/AuthKey.p8';
	await distribution().uploadCommand(environment(), archivePath);
	expect(state.messages.join('\n')).toMatch(/apiKeyId and rscode\.xcode\.distribution\.apiKeyIssuerId/);
	expect(warnings).toEqual([]);
	expect(calls().filter(line => line.includes('-exportArchive'))).toEqual([]);
});

test.skipIf(process.platform !== 'darwin')('validation exports with the validation method and uploads nothing', async () => {
	await distribution().validateCommand(environment(), archivePath);
	const text = readFileSync(log, 'utf8');
	expect(text).toContain('<string>validation</string>');
	expect(text).toContain('<key>destination</key>\n\t<string>export</string>');
	expect(warnings).toEqual([]);
});

test.skipIf(process.platform !== 'darwin')('Show Archives lists the archives folder and the one picked is read for its version', async () => {
	let shown: any[] = [];
	(vscode.window as any).showQuickPick = async (items: any[]) => ((shown = shown.length ? shown : items), items[0]);
	const { readArchive } = distribution();
	expect(await readArchive(environment(), archivePath)).toMatchObject({ name: 'App', scheme: 'ProbePlan', version: '1.2.3', build: '45', team: 'TEAM123', platform: 'iphoneos' });
	(vscode.window as any).showQuickPick = async (items: any[]) => items[0];
});

// The app's commands. It runs xcodebuild itself, so the stub must stay quiet.
const asked: any[] = [];
async function withAccount(answer: any, run: (output: string[]) => Promise<void>) {
	const { executeCommand } = vscode.commands;
	const output: string[] = [];
	asked.length = 0;
	(vscode.commands as any).executeCommand = async (id: string, argument: any) => {
		if (id === '_rscode.xcode.signingSource') return 'account';
		if (id === '_rscode.xcode.distributionProgress') return { sent: 5, total: 10, lines: ['one', 'two'].slice(argument.from) };
		if (id !== '_rscode.xcode.distribute') return;
		asked.push(argument);
		if (answer instanceof Error) throw answer;
		return answer;
	};
	try {
		await run(output);
	} finally {
		(vscode.commands as any).executeCommand = executeCommand;
	}
}
const accountEnvironment = (output: string[]) => ({ ...environment(), output: { appendLine: (line: string) => output.push(line), show() {} } });

test.skipIf(process.platform !== 'darwin')('with the signed-in account the app does it all, and the extension only shows its output', async () => {
	for (const [run, action] of [['uploadCommand', 'upload'], ['validateCommand', 'validate']]) {
		await withAccount({ done: true, path: null }, async output => {
			await distribution()[run](accountEnvironment(output), archivePath);
			expect(output).toEqual(['Signing with the signed-in Apple Account.', 'one', 'two']);
		});
		expect(asked).toEqual([{ archive: archivePath, action, method: undefined }]);
	}
	expect([calls().filter(line => line.includes('-exportArchive')), warnings, state.messages]).toEqual([[], [], ['App passed validation.']]);
});

test.skipIf(process.platform !== 'darwin')('Cancel and a failure in the app end the upload, and Xcode\'s account keeps its own modal', async () => {
	await withAccount({ canceled: true }, output => distribution().uploadCommand(accountEnvironment(output), archivePath));
	expect([calls(), warnings, state.messages]).toEqual([[], [], []]);
	// The app shows the reason, and the extension only learns that it ended.
	await withAccount({ failed: true }, output => distribution().uploadCommand(accountEnvironment(output), archivePath));
	expect([warnings, state.messages]).toEqual([[], []]);
	await withAccount({ source: 'xcode' }, output => distribution().uploadCommand(accountEnvironment(output), archivePath));
	expect(warnings[0].options.detail).toContain('Xcode account');
	expect(calls()).toEqual([]);
});

test.skipIf(process.platform !== 'darwin')('a complete API key goes before the account', async () => {
	answer = 'Upload';
	for (const [name, value] of [['apiKeyPath', '/k.p8'], ['apiKeyId', 'K1'], ['apiKeyIssuerId', 'I1']]) state.config[`rscode.xcode.distribution.${name}`] = value;
	await withAccount(new Error('unexpected'), output => distribution().uploadCommand(accountEnvironment(output), archivePath));
	expect(asked).toEqual([]);
	expect(calls().find(line => line.includes('-exportArchive'))).toContain('-authenticationKeyID K1');
});

test('an archive is signed as a device build of its own configuration, and one for the Mac as before', async () => {
	state.config['sweetpad.build.scheme'] = 'Probe';
	const source = require('../signing-source');
	const { signBuild } = source;
	const seen: any[] = [];
	source.signBuild = async (_env: any, args: string[], options: any) => (seen.push([options.destination.type, args.at(-1)]), { args, env: { XCODE_XCCONFIG_FILE: '/x' } });
	try {
		for (const type of ['iOSSimulator', 'iOSDevice', 'macOS', 'macCatalyst']) {
			state.config['sweetpad.build.destination'] = { id: type === 'macOS' || type === 'macCatalyst' ? 'local' : 'U', type };
			await distribution().archiveCommand(environment());
		}
	} finally {
		source.signBuild = signBuild;
	}
	expect(seen).toEqual([['iOSDevice', 'archive'], ['iOSDevice', 'archive'], ['macOS', 'archive'], ['macCatalyst', 'archive']]);
});
