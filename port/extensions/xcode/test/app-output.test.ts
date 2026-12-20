import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { reset, state, vscode } from './vscode-mock';

mock.module('vscode', () => vscode);
const commands = require('../commands');
const exec = require('../lib/exec');
const { create } = require('../api');
const original = { capture: exec.capture, run: exec.run };
const fixture = (name: string) => readFileSync(join(import.meta.dir, 'fixtures', name), 'utf8');
const udid = '00000000-0000-0000-0000-00000000AAAA';
const capture = (stdout = '') => ({ code: 0, stdout, stderr: '' });
const log: string[] = [];
let env: any;
let launchOptions: any;

beforeEach(() => {
	reset();
	const root = mkdtempSync(join(import.meta.dir, '.app-output-'));
	const store = new Map<string, unknown>();
	env = {
		root, container: { kind: 'project', path: join(root, 'Probe.xcodeproj') },
		running: new Set(), output: { appendLine: (line: string) => log.push(line), show() {} },
		context: { workspaceState: { get: (key: string) => store.get(key), update: async (key: string, value: unknown) => void store.set(key, value) } },
	};
	state.folders = [root];
	state.sweetpad = { isActive: true };
	state.config['sweetpad.build.scheme'] = 'Probe';
	state.config['sweetpad.build.destination'] = { type: 'iOSSimulator', id: 'iossimulator-' + udid };
	state.config['rscode.xcode.diagnostics.zombieObjects'] = true;
	log.length = 0;
	launchOptions = undefined;
	exec.capture = async (_: string, args: string[]) => {
		if (args.includes('-list')) return capture(fixture('xcodebuild-list-project.json'));
		if (args.includes('-showBuildSettings')) return capture(fixture('xcodebuild-showbuildsettings.json'));
		if (args[1] === 'list') return capture(fixture('simctl-devices.json'));
		return capture();
	};
	exec.run = async (_: string, args: string[], options: any) => {
		if (args[1] === 'launch') {
			launchOptions = options;
			options.onStdout('first line');
			options.onStderr('second line');
		}
		return capture();
	};
});
afterEach(() => {
	Object.assign(exec, original);
	rmSync(env.root, { recursive: true, force: true });
});

test('a simulator Run with no app output observer hands the Xcode output its own logger, wrapping nothing', async () => {
	await commands.run(env);
	expect(state.messages).toEqual([]);
	expect(log).toContain('first line');
	expect(log).toContain('second line');
	expect(env.appOutput).toBeUndefined();
	expect(launchOptions.onStdout).toBe(launchOptions.onStderr);
});

test('observeAppOutput receives each Run line with its simulator, bundle and stream until disposed', async () => {
	const api = create(env);
	const lines: any[] = [];
	const subscription = api.observeAppOutput((line: any) => lines.push(line));
	api.observeAppOutput(() => { throw new Error('a broken observer'); });
	await commands.run(env);
	expect(state.messages).toEqual([]);
	expect(lines).toEqual([
		{ udid, bundleId: 'dev.example.Probe', stream: 'stdout', text: 'first line' },
		{ udid, bundleId: 'dev.example.Probe', stream: 'stderr', text: 'second line' },
	]);
	expect(log).toContain('first line');
	subscription.dispose();
	lines.length = 0;
	await commands.run(env);
	expect(lines).toEqual([]);
	expect(log.filter(line => line === 'second line')).toHaveLength(2);
});

test('an observer that asks for the Run output gets a plain simulator Run through the console launch, unbuffered', async () => {
	delete state.config['rscode.xcode.diagnostics.zombieObjects'];
	const api = create(env);
	const lines: any[] = [];
	let capture = true;
	const subscription = api.observeAppOutput((line: any) => lines.push(line.text), { captureRun: () => capture });
	await commands.run(env);
	expect(state.messages).toEqual([]);
	expect(state.executed).toEqual([]);
	expect(lines).toEqual(['first line', 'second line']);
	expect(launchOptions.env.SIMCTL_CHILD_NSUnbufferedIO).toBe('YES');
	capture = false;
	launchOptions = undefined;
	await commands.run(env);
	expect(state.executed).toEqual(['sweetpad.build.launch']);
	expect(launchOptions).toBeUndefined();
	capture = true;
	subscription.dispose();
	await commands.run(env);
	expect(state.executed).toEqual(['sweetpad.build.launch', 'sweetpad.build.launch']);
});

test('a Run on a device or with no destination chosen stays with SweetPad even when its output is asked for', async () => {
	delete state.config['rscode.xcode.diagnostics.zombieObjects'];
	create(env).observeAppOutput(() => {}, { captureRun: () => true });
	state.config['sweetpad.build.destination'] = { type: 'iOSDevice', id: 'PHONE' };
	await commands.run(env);
	delete state.config['sweetpad.build.destination'];
	await commands.run(env);
	expect(state.executed).toEqual(['sweetpad.build.launch', 'sweetpad.build.launch']);
	expect(launchOptions).toBeUndefined();
});

test('the console launch always turns off output buffering, unless the environment sets it', async () => {
	await commands.run(env);
	expect(launchOptions.env.SIMCTL_CHILD_NSUnbufferedIO).toBe('YES');
	state.config['rscode.xcode.diagnostics.environment'] = { NSUnbufferedIO: 'NO' };
	await commands.run(env);
	expect(launchOptions.env.SIMCTL_CHILD_NSUnbufferedIO).toBe('NO');
});
