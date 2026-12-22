// Activation with a mocked vscode and a fake tool runner: the view, its commands and the Xcode extension's choice.
import { afterAll, afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fakeView, reset, state, vscode } from './vscode-mock';

const fixture = (name: string) => readFileSync(join(import.meta.dir, 'fixtures', name), 'utf8');
const U = '11111111-2222-3333-4444-555555555555';
const ran: string[][] = [];
// Module mocks are global to the test run: the fake answers only while this file runs, then hands back to the real one.
const real = { ...require('../lib/exec') };
let faking = true;
mock.module('vscode', () => vscode);
mock.module('../lib/exec', () => ({
	failure: real.failure,
	capture: async (file: string, args: string[], options: any) => {
		if (!faking) return real.capture(file, args, options);
		ran.push([file, ...args]);
		if (file === 'xcrun' && args[1] === 'list') return { code: 0, stdout: fixture('devices.json'), stderr: '' };
		if (file === 'xcrun' && args[1] === 'listapps') return { code: 0, stdout: 'old-style plist', stderr: '' };
		if (file === 'plutil') return { code: 0, stdout: fixture('listapps.json'), stderr: '' };
		if (file === 'xcrun' && args[1] === 'spawn' && args[4] === 'export') return { code: 0, stdout: fixture('prefs.xml'), stderr: '' };
		return { code: 0, stdout: '', stderr: '' };
	},
}));
const extension = require('../extension');
const manifest = require('../package.json');

const storage = mkdtempSync(join(tmpdir(), 'app-state-extension-'));
afterAll(() => {
	faking = false;
	rmSync(storage, { recursive: true, force: true });
});
let context: any;

beforeEach(() => {
	reset();
	ran.length = 0;
	const store = new Map<string, unknown>();
	context = {
		subscriptions: [] as any[], extensionUri: { fsPath: '/ext' }, globalStorageUri: { fsPath: storage },
		workspaceState: { get: (key: string) => store.get(key), update: async (key: string, value: unknown) => void store.set(key, value) },
	};
});
afterEach(() => {
	for (const subscription of context.subscriptions) subscription.dispose();
});

test('the manifest contributes the panel view, its commands and settings, as its siblings do', () => {
	expect(manifest.publisher).toBe('rscode');
	expect(manifest.engines.vscode).toBe('^1.148.0');
	expect(manifest.license).toBe(require('../../app-log/package.json').license);
	expect(manifest.contributes.views['rscode-appState']).toEqual([{ id: 'rscode.appState.view', name: 'App State', type: 'webview', when: 'isMac && (rscode.xcode.active || rscode.environment.active || rscode.appState.shown)' }]);
	const commands = manifest.contributes.commands.map((command: any) => command.command);
	expect(commands).toEqual(['rscode.appState.show', 'rscode.appState.refresh', 'rscode.appState.selectApp', 'rscode.appState.saveSnapshot', 'rscode.appState.restoreSnapshot', 'rscode.appState.resetAppData']);
	for (const command of manifest.contributes.commands) expect(command.title).toMatch(/^[A-Z][a-z]*( [A-Z][a-z]*)*(\.\.\.)?$/);
	expect(Object.keys(manifest.contributes.configuration.properties)).toEqual(['rscode.appState.refreshInterval', 'rscode.appState.sqliteRowLimit']);
});

test('activation registers the view and commands; the page gets the apps and the last Run\u2019s app with its defaults', async () => {
	let listener: any;
	state.xcode = { isActive: true, exports: { observeAppOutput: (callback: any) => ((listener = callback), { dispose() {} }), selection: async () => undefined } };
	extension.activate(context);
	expect([...state.commands.keys()]).toEqual(manifest.contributes.commands.map((command: any) => command.command));
	expect(typeof listener).toBe('function');
	listener({ udid: U, bundleId: 'dev.example.probe', stream: 'stdout', text: 'hello' });
	const view = fakeView();
	state.providers.get('rscode.appState.view').resolveWebviewView(view);
	expect(view.webview.html).toContain("script-src 'nonce-");
	expect(view.webview.html).toContain('webview:/ext/webview/core.js');
	expect(view.webview.html).toContain('webview:/ext/webview/app-state.js');
	expect(view.webview.options).toEqual({ enableScripts: true, localResourceRoots: [{ fsPath: '/ext/webview' }] });
	expect(view.posted).toEqual([]);
	await view.send({ type: 'ready' });
	expect(view.posted[0]).toMatchObject({ type: 'apps', selected: { udid: U, bundleId: 'dev.example.probe' } });
	expect(view.posted[0].devices.map((device: any) => device.name)).toEqual(['iPad Air', 'iPhone 16 Pro']);
	const defaults = view.posted[1];
	expect(defaults.type).toBe('defaults');
	expect(defaults.domain).toBe('data/dev.example.probe');
	expect(defaults.entries.find((entry: any) => entry.key === 'greeting').value).toEqual({ t: 'string', v: 'hello <world> & "quotes"' });
	expect(ran).toContainEqual(['xcrun', 'simctl', 'spawn', U, 'defaults', 'export', `/Users/dev/Library/Developer/CoreSimulator/Devices/${U}/data/Containers/Data/Application/D0D0D0D0-0000-0000-0000-000000000000/Library/Preferences/dev.example.probe`, '-']);
	await view.send({ type: 'copy', text: '{"a":1}' });
	expect(state.clipboard).toBe('{"a":1}');
});

test('the Xcode extension\u2019s destination picks the device when no Run was seen; it is never activated by App State', async () => {
	let activated = false;
	state.xcode = { isActive: false, activate: async () => (activated = true), exports: undefined };
	extension.activate(context);
	const view = fakeView();
	state.providers.get('rscode.appState.view').resolveWebviewView(view);
	await view.send({ type: 'ready' });
	expect(activated).toBe(false);
	expect(view.posted[0].selected).toBeUndefined();
	state.xcode = { isActive: true, exports: { selection: async ({ ask }: any) => (ask ? undefined : { scheme: 'ProbeApp', destination: { id: U, type: 'iOS Simulator' } }), observeAppOutput: () => ({ dispose() {} }) } };
	view.posted.length = 0;
	await view.send({ type: 'refresh' });
	expect(view.posted[0].selected).toEqual({ udid: U });
	state.xcode.exports.selection = async () => ({ scheme: 'Probe App', destination: { id: U, type: 'iOS Simulator' } });
	context.workspaceState.update('rscode.appState.selected', undefined);
	const other = fakeView();
	extension.activate(context);
	[...state.providers.values()].at(-1).resolveWebviewView(other);
	await other.send({ type: 'ready' });
	expect(other.posted[0].selected).toEqual({ udid: U, bundleId: 'dev.example.probe' });
});

test('Choose App picks from the booted simulators\u2019 apps and shows them in the view', async () => {
	extension.activate(context);
	const view = fakeView();
	state.providers.get('rscode.appState.view').resolveWebviewView(view);
	await view.send({ type: 'ready' });
	await state.commands.get('rscode.appState.selectApp')!();
	// The view is hidden outside an Apple project, so the key comes before the focus.
	expect(state.executed.slice(-2)).toEqual([['setContext', 'rscode.appState.shown', true], ['rscode.appState.view.focus']]);
	const apps = view.posted.filter(message => message.type === 'apps').at(-1);
	expect(apps.selected).toEqual({ udid: '77777777-2222-3333-4444-555555555555', bundleId: 'dev.example.alpha' });
});
