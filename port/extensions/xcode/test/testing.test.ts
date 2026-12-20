import { afterAll, beforeAll, beforeEach, expect, mock, test } from 'bun:test';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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

// Tools that print recorded output, so the controller runs end to end without Xcode.
beforeAll(() => {
	dir = mkdtempSync(join(tmpdir(), 'xcode-testing-'));
	log = join(dir, 'calls.log');
	const script = (name: string, body: string) => {
		writeFileSync(join(dir, name), `#!/bin/sh\necho "$@" >> ${log}\n${body}\n`);
		chmodSync(join(dir, name), 0o755);
	};
	script('xcodebuild', `case "$*" in
*-showTestPlans*) cat ${fixtures}/xcodebuild-showtestplans.json;;
*-list*) cat ${fixtures}/xcodebuild-list-project.json;;
*-enumerate-tests*) prev=; for a in "$@"; do [ "$prev" = -test-enumeration-output-path ] && out=$a; prev=$a; done; cp ${fixtures}/enumerate-tests.json "$out";;
*) prev=; for a in "$@"; do [ "$prev" = -resultBundlePath ] && b=$a; prev=$a; done; mkdir -p "$b"; echo "Test Suite started"; exit 65;;
esac`);
	script('xcrun', `case "$*" in
*xcresulttool*) cat ${fixtures}/xcresult-tests.json;;
*--report*) cat ${fixtures}/xccov-report.json;;
*--file*) cat ${fixtures}/xccov-file-app.json;;
esac`);
	const ui = require('../ui');
	ui.TOOLS.xcodebuild = join(dir, 'xcodebuild');
	ui.TOOLS.xcrun = join(dir, 'xcrun');
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function environment() {
	const store = new Map<string, unknown>();
	return {
		context: { globalStorageUri: { fsPath: join(dir, 'storage') }, workspaceState: { get: (key: string) => store.get(key), update: async (key: string, value: unknown) => void store.set(key, value) } },
		container: { kind: 'project', path: '/w/Probe.xcodeproj' },
		root: tmpdir(),
		running: new Set(),
		output: { appendLine() {}, show() {} },
		tests: undefined as any,
	};
}

beforeEach(() => {
	reset();
	writeFileSync(log, '');
	state.config['sweetpad.build.scheme'] = 'Probe';
	state.config['sweetpad.build.destination'] = { id: 'iossimulator-U', type: 'iOSSimulator' };
	state.files.set('/w/Tests/G.swift', 'import XCTest\nfinal class GreeterTests: XCTestCase {\n    func testFailing() {}\n}\n');
});

const token = { onCancellationRequested: () => ({ dispose() {} }) };
const calls = () => readFileSync(log, 'utf8');

test('discovery lists the tests and puts them at their declarations; nothing builds', async () => {
	const env = environment();
	require('../testing').register(env);
	const controller = state.controllers[0];
	expect(controller.label).toBe('Xcode Tests');
	await controller.resolveHandler(undefined);
	const target = controller.items.get('ProbeTests');
	expect(target.children.get('ProbeTests/GreeterTests').children.size).toBe(3);
	const failing = target.children.get('ProbeTests/GreeterTests').children.get('ProbeTests/GreeterTests/testFailing()');
	expect(failing.uri.fsPath).toBe('/w/Tests/G.swift');
	expect(failing.range.startLine).toBe(2);
	expect(calls()).toContain('-enumerate-tests');
	expect(calls()).not.toContain('build-for-testing');
});

test('a vanished source leaves the enumerated tests available without a location', async () => {
	require('../testing').register(environment());
	const controller = state.controllers[0];
	const read = vscode.workspace.fs.readFile;
	vscode.workspace.fs.readFile = async () => { throw new Error('not found'); };
	try {
		await controller.resolveHandler(undefined);
		const suite = controller.items.get('ProbeTests').children.get('ProbeTests/GreeterTests');
		expect(suite.children.size).toBe(3);
		expect(suite.uri).toBeUndefined();
	} finally {
		vscode.workspace.fs.readFile = read;
	}
});

test('the Run profile reports passes, a failure with its diff and location, and arguments', async () => {
	const env = environment();
	require('../testing').register(env);
	const controller = state.controllers[0];
	await controller.resolveHandler(undefined);
	controller.events.length = 0;
	await controller.profiles.Run.handler(new vscode.TestRunRequest(), token);
	const kinds = (kind: string) => controller.events.filter((event: any) => event[0] === kind);
	expect(kinds('passed').map((event: any) => event[1])).toContain('ProbeTests/GreeterTests/testGreeting()');
	const failed = kinds('failed');
	expect(failed.map((event: any) => event[1])).toEqual(['ProbeTests/GreeterTests/testFailing()']);
	const message = failed[0][2][0];
	expect(message.expectedOutput).toBe('Bye, a');
	expect(message.actualOutput).toBe('Hello, a');
	expect(message.location.uri.fsPath).toBe('/work/Probe/Tests/GreeterTests.swift');
	expect(message.location.position.line).toBe(14);
	expect(kinds('passed').map((event: any) => event[1])).toContain('ProbeTests/SwiftTestingSuite/greetsParameterized(name:)#"a"');
	expect(controller.events.at(-1)).toEqual(['end']);
	const test = calls().split('\n').find(line => line.includes('-resultBundlePath'))!;
	expect(test).toContain('-destination id=U');
	expect(test).not.toContain('-enableCodeCoverage');
	expect(test.trim().endsWith('test')).toBe(true);
});

test('running one test passes only-testing for it', async () => {
	const env = environment();
	require('../testing').register(env);
	const controller = state.controllers[0];
	await controller.resolveHandler(undefined);
	const item = controller.items.get('ProbeTests').children.get('ProbeTests/GreeterTests').children.get('ProbeTests/GreeterTests/testGreeting()');
	await controller.profiles.Run.handler(new vscode.TestRunRequest([item]), token);
	expect(calls()).toContain('-only-testing:ProbeTests/GreeterTests/testGreeting()');
});

test('the Coverage profile adds files and loads per-file lines on demand', async () => {
	const env = environment();
	require('../testing').register(env);
	const controller = state.controllers[0];
	await controller.resolveHandler(undefined);
	controller.events.length = 0;
	await controller.profiles.Coverage.handler(new vscode.TestRunRequest(), token);
	expect(calls()).toContain('-enableCodeCoverage YES');
	const added = controller.events.filter((event: any) => event[0] === 'coverage').map((event: any) => event[1]);
	expect(added.map((file: any) => [file.uri.fsPath, file.statementCoverage.covered, file.statementCoverage.total])).toEqual([['/work/Probe/App/App.swift', 11, 14]]);
	const lines = await controller.profiles.Coverage.loadDetailedCoverage(undefined, added[0], token);
	expect(lines.find((line: any) => line.location.line === 14).executed).toBe(7);
	expect(lines.filter((line: any) => line.executed === 0).length).toBe(3);
});

test('an untrusted workspace discovers nothing', async () => {
	state.trusted = false;
	const env = environment();
	require('../testing').register(env);
	await state.controllers[0].resolveHandler(undefined);
	expect(state.controllers[0].items.size).toBe(0);
	expect(calls()).toBe('');
});

test('the setting turns the controller off', () => {
	state.config['rscode.xcode.tests'] = false;
	const env = environment();
	require('../testing').register(env);
	expect(state.controllers.length).toBe(0);
});
