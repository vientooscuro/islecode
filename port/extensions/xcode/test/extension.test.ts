import { afterEach, beforeEach, expect, mock, test } from 'bun:test';

const registered = new Map<string, (...args: any[]) => any>();
const contextKeys = new Map<string, unknown>();
const messages: string[] = [];
let trusted = true;
let found: { fsPath: string }[] = [];
let sweetpad: any;
let executed: string[] = [];
let debugProviders: any[] = [];

mock.module('vscode', () => ({
	commands: {
		registerCommand: (id: string, handler: any) => (registered.set(id, handler), { dispose() {} }),
		executeCommand: async (id: string, ...args: any[]) => {
			executed.push(id);
			if (id === 'setContext') contextKeys.set(args[0], args[1]);
		},
		getCommands: async () => ['sweetpad.build.launch'],
	},
	workspace: {
		get isTrusted() { return trusted; },
		workspaceFolders: [{ uri: { fsPath: '/w' } }],
		findFiles: async () => found,
		onDidChangeWorkspaceFolders: () => ({ dispose() {} }),
		getConfiguration: () => ({ get: () => undefined }),
	},
	window: {
		showWarningMessage: async (text: string) => (messages.push(text), undefined),
		showErrorMessage: async (text: string) => (messages.push(text), undefined),
		createOutputChannel: () => ({ appendLine() {}, show() {} }),
	},
	extensions: { getExtension: (id: string) => (id === 'sweetpad.sweetpad' ? sweetpad : undefined) },
	debug: { registerDebugConfigurationProvider: (type: string, provider: any, kind: number) => (debugProviders.push({ type, provider, kind }), { dispose() {} }) },
	DebugConfigurationProviderTriggerKind: { Initial: 1, Dynamic: 2 },
	ProgressLocation: { Notification: 15 },
}));

const platform = process.platform;
const setPlatform = (value: string) => Object.defineProperty(process, 'platform', { value });
const context = () => ({ subscriptions: [] as any[], workspaceState: { get: () => undefined, update: async () => {} } });

beforeEach(() => {
	registered.clear(); contextKeys.clear(); messages.length = 0; executed = []; debugProviders = [];
	trusted = true; sweetpad = undefined;
	found = [{ fsPath: '/w/App.xcodeproj/project.pbxproj' }];
});
afterEach(() => setPlatform(platform));

test('inert off macOS: key false, nothing registered, no search', async () => {
	setPlatform('linux');
	const { activate } = require('../extension');
	await activate(context());
	expect(contextKeys.get('rscode.xcode.active')).toBe(false);
	expect(registered.size).toBe(0);
	expect(debugProviders.length).toBe(0);
});

test('inert without an Xcode project', async () => {
	setPlatform('darwin');
	found = [{ fsPath: '/w/Pods/Pods.xcodeproj/project.pbxproj' }];
	const { activate } = require('../extension');
	await activate(context());
	expect(contextKeys.get('rscode.xcode.active')).toBe(false);
	expect(registered.size).toBe(0);
});

test('active with a project: key true, commands and a dynamic debug provider', async () => {
	setPlatform('darwin');
	const { activate } = require('../extension');
	await activate(context());
	expect(contextKeys.get('rscode.xcode.active')).toBe(true);
	const manifest = require('../package.json');
	const declared = manifest.contributes.commands.map((c: any) => c.command).sort();
	expect([...registered.keys()].sort()).toEqual(declared);
	expect(debugProviders).toEqual([{ type: 'rscode-xcode', provider: expect.anything(), kind: 2 }]);
});

test('untrusted workspace: a build command runs nothing and asks for trust', async () => {
	setPlatform('darwin');
	trusted = false;
	sweetpad = { isActive: true };
	const { activate } = require('../extension');
	await activate(context());
	await registered.get('rscode.xcode.run')!();
	expect(executed).not.toContain('sweetpad.build.launch');
	expect(messages[0]).toMatch(/Trust this workspace/);
});

test('untrusted workspace: debug configuration resolves to nothing without spawning', async () => {
	setPlatform('darwin');
	trusted = false;
	const { activate } = require('../extension');
	await activate(context());
	const resolved = await debugProviders[0].provider.resolveDebugConfiguration(undefined, { type: 'rscode-xcode', request: 'launch', name: 'x' });
	expect(resolved).toBeUndefined();
});

test('SweetPad disabled: a clear message instead of a silent failure', async () => {
	setPlatform('darwin');
	const { activate } = require('../extension');
	await activate(context());
	await registered.get('rscode.xcode.run')!();
	expect(messages[0]).toMatch(/SweetPad.*not installed or disabled/);
	expect(executed).not.toContain('sweetpad.build.launch');
});

test('SweetPad enabled: Run delegates', async () => {
	setPlatform('darwin');
	sweetpad = { isActive: true };
	const { activate } = require('../extension');
	await activate(context());
	await registered.get('rscode.xcode.run')!();
	expect(executed).toContain('sweetpad.build.launch');
});

test('every contribution is gated on the active key', () => {
	const manifest = require('../package.json');
	const gate = /rscode\.xcode\.active/;
	const c = manifest.contributes;
	for (const item of c.menus.titleBar) expect(item.when).toMatch(gate);
	for (const item of c.menus.commandPalette) expect(item.when).toMatch(gate);
	for (const item of c.keybindings) expect(item.when).toMatch(gate);
	expect(c.menus.titleBar.every((item: any) => item.when.includes('config.rscode.xcode.titleBar'))).toBe(true);
	expect(manifest.enabledApiProposals).toEqual(['contribTitleBar']);
	expect(manifest.capabilities.untrustedWorkspaces.supported).toBe(false);
	// Each title bar item is in the "navigation" group: the title bar draws only that group and 0_leading.
	for (const item of c.menus.titleBar) expect(item.group).toMatch(/^navigation@\d+$/);
});

test('xcode keymap only through the setting', () => {
	const { keybindings } = require('../package.json').contributes;
	expect(keybindings.map((k: any) => k.key)).toEqual(['cmd+r', 'cmd+b', 'cmd+u', 'cmd+.', 'cmd+shift+k']);
	for (const k of keybindings) expect(k.when).toContain('config.rscode.xcode.keymap == xcode');
});
