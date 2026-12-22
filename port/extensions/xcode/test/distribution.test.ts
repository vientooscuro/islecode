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

test('an upload asks first, in a modal that names app, version, build, team and destination, and a no uploads nothing', async () => {
	await distribution().uploadCommand(environment(), archivePath);
	expect(warnings).toHaveLength(1);
	expect(warnings[0].options.modal).toBe(true);
	for (const part of ['App (dev.example.app)', 'Version 1.2.3', 'Build 45', 'Team TEAM123', 'App Store Connect', 'Xcode account']) expect(warnings[0].options.detail).toContain(part);
	expect(calls().filter(line => line.includes('-exportArchive'))).toEqual([]);
});

test('a yes uploads with generated export options and the Xcode account', async () => {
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

test('an API key the user configured is passed as a path and ids, and never opened', async () => {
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

test('validation exports with the validation method and uploads nothing', async () => {
	await distribution().validateCommand(environment(), archivePath);
	const text = readFileSync(log, 'utf8');
	expect(text).toContain('<string>validation</string>');
	expect(text).toContain('<key>destination</key>\n\t<string>export</string>');
	expect(warnings).toEqual([]);
});

test('Show Archives lists the archives folder and the one picked is read for its version', async () => {
	let shown: any[] = [];
	(vscode.window as any).showQuickPick = async (items: any[]) => ((shown = shown.length ? shown : items), items[0]);
	const { readArchive } = distribution();
	expect(await readArchive(environment(), archivePath)).toMatchObject({ name: 'App', scheme: 'ProbePlan', version: '1.2.3', build: '45', team: 'TEAM123', platform: 'iphoneos' });
	(vscode.window as any).showQuickPick = async (items: any[]) => items[0];
});

// The app's commands, over the same stub of xcodebuild.
const asked: [string, any][] = [];
async function withAccount(answers: Record<string, any>, run: () => Promise<void>) {
	const { executeCommand } = vscode.commands;
	asked.length = 0;
	(vscode.commands as any).executeCommand = async (id: string, argument: any) => {
		const name = id.replace('_rscode.xcode.', '');
		if (name === 'signingSource') return 'account';
		if (name in answers || name === 'forgetExport') asked.push([name, argument]);
		if (answers[name] instanceof Error) throw answers[name];
		return answers[name];
	};
	try {
		await run();
	} finally {
		(vscode.commands as any).executeCommand = executeCommand;
	}
}
const uuid = '11111111-1111-1111-1111-111111111111';
const prepared = (folder: string) => ({ source: 'account', team: 'TEAM123456', certificate: 'C3ABFA6149447DFA2D65CE68D5A4631A9F1B8AAA', cloudKit: true, targets: [{ bundleId: 'dev.example.app', uuid }, { bundleId: 'dev.example.app.share', uuid }], exportPath: folder });

test('the signed-in account uploads the export of the app, which asks by itself', async () => {
	const folder = join(dir, 'out');
	await withAccount({ prepareExport: prepared(folder), uploadExport: { uploaded: true } }, () => distribution().uploadCommand(environment(), archivePath));
	expect(asked).toEqual([['prepareExport', { archive: archivePath, method: 'app-store-connect' }], ['uploadExport', { exportPath: folder }], ['forgetExport', { exportPath: folder }]]);
	const [call] = calls().filter(line => line.includes('-exportArchive'));
	expect(call).toContain(`-exportPath ${folder}`);
	expect(call).not.toMatch(/allowProvisioningUpdates|authenticationKey/);
	const text = readFileSync(log, 'utf8');
	for (const part of ['<string>manual</string>', '<key>destination</key>\n\t<string>export</string>', '<key>iCloudContainerEnvironment</key>\n\t<string>Production</string>', `<key>dev.example.app.share</key>\n\t\t<string>${uuid}</string>`]) expect(text).toContain(part);
	expect(warnings).toEqual([]);
});

test('Cancel in the app ends the export, a failed upload is told once, and Xcode\'s account keeps its own modal', async () => {
	await withAccount({ prepareExport: { canceled: true } }, () => distribution().uploadCommand(environment(), archivePath));
	expect([calls(), warnings, state.messages]).toEqual([[], [], []]);
	await withAccount({ prepareExport: prepared(join(dir, 'out')), uploadExport: new Error('Apple said no.') }, () => distribution().uploadCommand(environment(), archivePath));
	expect(state.messages).toEqual(['Apple said no.']);
	expect(asked.at(-1)![0]).toBe('forgetExport');
	writeFileSync(log, '');
	await withAccount({ prepareExport: { source: 'xcode' } }, () => distribution().uploadCommand(environment(), archivePath));
	expect(warnings[0].options.detail).toContain('Xcode account');
	expect(calls()).toEqual([]);
});

test('a complete API key goes before the account', async () => {
	answer = 'Upload';
	for (const [name, value] of [['apiKeyPath', '/k.p8'], ['apiKeyId', 'K1'], ['apiKeyIssuerId', 'I1']]) state.config[`rscode.xcode.distribution.${name}`] = value;
	await withAccount({ prepareExport: new Error('unexpected') }, () => distribution().uploadCommand(environment(), archivePath));
	expect(asked).toEqual([]);
	expect(calls().find(line => line.includes('-exportArchive'))).toContain('-authenticationKeyID K1');
});

test('validation with the account checks an upload build with altool of the app', async () => {
	const folder = join(dir, 'out');
	await withAccount({ prepareExport: prepared(folder), validateExport: { valid: true } }, () => distribution().validateCommand(environment(), archivePath));
	expect(asked.map(([name]) => name)).toEqual(['prepareExport', 'validateExport', 'forgetExport']);
	expect(readFileSync(log, 'utf8')).toContain('<string>app-store-connect</string>');
	expect(state.messages).toEqual(['App passed validation.']);
});
