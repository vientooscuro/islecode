import { afterEach, beforeEach, expect, mock, test } from 'bun:test';

import { state, reset, vscode } from './vscode-mock';

mock.module('vscode', () => vscode);
const { registered, contextKeys, messages, debugProviders } = state;
const executed = state.executed;

const platform = process.platform;
const setPlatform = (value: string) => Object.defineProperty(process, 'platform', { value });
const context = () => ({ subscriptions: [] as any[], workspaceState: { get: () => undefined, update: async () => {} } });

beforeEach(() => {
	reset();
	state.found = [{ fsPath: '/w/App.xcodeproj/project.pbxproj' }];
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

test('an empty window can create projects, choose Xcode and monitor apps', async () => {
	setPlatform('darwin');
	state.found = [{ fsPath: '/w/Pods/Pods.xcodeproj/project.pbxproj' }];
	const { activate } = require('../extension');
	await activate(context());
	expect(contextKeys.get('rscode.xcode.active')).toBe(false);
	expect([...registered.keys()].sort()).toEqual(['_isle.xcode.buildFor', 'rscode.xcode.cleanBuildFolder', 'rscode.xcode.monitorApp', 'rscode.xcode.newProject', 'rscode.xcode.selectVersion', 'rscode.xcode.stopMonitoring']);
});

test('an early status subscription follows the first project and registers commands only once', async () => {
	setPlatform('darwin');
	state.found = [];
	const workspace = vscode.workspace as any;
	const previous = workspace.createFileSystemWatcher;
	let created: any, deleted: any;
	workspace.createFileSystemWatcher = (glob: string) => {
		const watcher = previous(glob);
		if (!created) {
			watcher.onDidCreate = (fn: any) => { created = fn; };
			watcher.onDidDelete = (fn: any) => { deleted = fn; };
		}
		return watcher;
	};
	const ctx = context();
	const changes: any[] = [];
	const tests: boolean[] = [];
	try {
		const api = await require('../extension').activate(ctx);
		const opened = Promise.withResolvers<void>(), closed = Promise.withResolvers<void>();
		ctx.subscriptions.push(api.observeDestination((item: any) => {
			changes.push(item);
			if (item) opened.resolve();
			else if (changes.length > 1) closed.resolve();
		}));
		ctx.subscriptions.push(api.observeTests((active: boolean) => tests.push(active)));
		expect(changes).toStrictEqual([undefined]);
		expect(registered.has('rscode.xcode.chooseDestination')).toBe(false);
		const project = { fsPath: '/w/App.xcodeproj/project.pbxproj' };
		state.found = [project];
		created({ fsPath: '/w/App.xcodeproj' });
		created(project);
		await opened.promise;
		expect(contextKeys.get('rscode.xcode.active')).toBe(true);
		expect(changes.at(-1)).toEqual({ mac: undefined });
		expect(registered.has('rscode.xcode.chooseDestination')).toBe(true);
		expect(debugProviders).toHaveLength(1);
		expect(state.controllers).toHaveLength(1);
		state.found = [];
		deleted({ fsPath: '/w/App.xcodeproj' });
		await closed.promise;
		expect(changes.at(-1)).toBeUndefined();
		expect(tests).toEqual([false, true, false]);
		expect(contextKeys.get('rscode.xcode.active')).toBe(false);
	} finally {
		workspace.createFileSystemWatcher = previous;
		for (const item of ctx.subscriptions) item?.dispose();
	}
});

test('active with a project: key true, commands and a dynamic debug provider', async () => {
	setPlatform('darwin');
	const { activate } = require('../extension');
	await activate(context());
	expect(contextKeys.get('rscode.xcode.active')).toBe(true);
	const manifest = require('../package.json');
	const declared = manifest.contributes.commands.map((c: any) => c.command).sort();
	// The workbench's own command calls it, so no menu names it.
	// The workbench's Stop calls cancel and its chats build, its Testing view calls testsVisible: not declared, so no palette shows them.
	expect([...registered.keys()].sort()).toEqual([...declared, 'rscode.xcode.cancel', 'rscode.xcode.cleanBuildFolder', '_isle.xcode.buildFor', '_isle.xcode.testsVisible'].sort());
	expect(debugProviders).toEqual([{ type: 'rscode-xcode', provider: expect.anything(), kind: 2 }]);
});

test('untrusted workspace: a build command runs nothing and asks for trust', async () => {
	setPlatform('darwin');
	state.trusted = false;
	state.sweetpad = { isActive: true };
	const { activate } = require('../extension');
	await activate(context());
	await registered.get('rscode.xcode.run')!();
	expect(executed).not.toContain('rscode.project.run');
	expect(messages[0]).toMatch(/Trust this workspace/);
});

test('untrusted workspace: debug configuration resolves to nothing without spawning', async () => {
	setPlatform('darwin');
	state.trusted = false;
	const { activate } = require('../extension');
	await activate(context());
	const resolved = await debugProviders[0].provider.resolveDebugConfiguration(undefined, { type: 'rscode-xcode', request: 'launch', name: 'x' });
	expect(resolved).toBeUndefined();
});

test('SweetPad disabled: a clear message instead of a silent failure', async () => {
	setPlatform('darwin');
	const { activate } = require('../extension');
	await activate(context());
	await registered.get('rscode.xcode.cancel')!();
	expect(messages).toEqual([]);
	await registered.get('rscode.xcode.stop')!();
	expect(messages[0]).toMatch(/SweetPad.*not installed or disabled/);
	expect(executed).not.toContain('sweetpad.build.stop');
});

test('Run and Debug go through the workbench, Stop with nothing of ours through SweetPad', async () => {
	setPlatform('darwin');
	state.sweetpad = { isActive: true };
	const getCommands = vscode.commands.getCommands;
	vscode.commands.getCommands = async () => ['sweetpad.build.stop'];
	try {
		const { activate } = require('../extension');
		await activate(context());
		await registered.get('rscode.xcode.run')!();
		await registered.get('rscode.xcode.debug')!();
		await registered.get('rscode.xcode.stop')!();
		expect(executed.filter(id => id !== 'setContext')).toEqual(['rscode.project.run', 'rscode.project.debug', 'rscode.project.stop', 'sweetpad.build.stop']);
	} finally {
		vscode.commands.getCommands = getCommands;
	}
});

test('Run Without Debugging preserves launch tasks and uses a Run session only for trusted noDebug launches', async () => {
	setPlatform('darwin');
	const ctx = context();
	await require('../extension').activate(ctx);
	const { provider } = debugProviders[0];
	const [dynamic] = provider.provideDebugConfigurations();
	const config = { ...dynamic, noDebug: true, preLaunchTask: 'Prepare', postDebugTask: 'Cleanup' };
	try {
		expect(await provider.resolveDebugConfiguration(undefined, { noDebug: true })).toEqual({ ...dynamic, noDebug: true });
		expect(await provider.resolveDebugConfiguration(undefined, config)).toEqual(config);
		expect(await provider.resolveDebugConfiguration(undefined, { ...config, request: 'attach' })).toBeUndefined();
		expect(await provider.resolveDebugConfiguration(undefined, config, { isCancellationRequested: true })).toBeUndefined();
		const factory = state.adapterFactories.get(dynamic.type);
		expect(factory.createDebugAdapterDescriptor({ configuration: dynamic })).toBeUndefined();
		const adapter = factory.createDebugAdapterDescriptor({ configuration: config }).implementation;
		const messages: any[] = [];
		adapter.onDidSendMessage((message: any) => messages.push(message));
		state.trusted = false;
		adapter.handleMessage({ seq: 1, type: 'request', command: 'launch' });
		await adapter.running;
		expect(messages).toMatchObject([{ request_seq: 1, success: false }]);
		expect(executed).not.toContain('sweetpad.build.launch');
		adapter.dispose();
	} finally {
		for (const item of ctx.subscriptions) item?.dispose();
	}
});

test('standalone commands have independent platform, trust and monitoring guards', () => {
	const manifest = require('../package.json');
	const gate = /rscode\.xcode\.active/;
	const c = manifest.contributes;
	for (const item of c.menus.titleBar) expect(item.when).toMatch(gate);
	const early = new Map([
		['rscode.xcode.newProject', 'isMac'],
		['rscode.xcode.selectVersion', 'isMac'],
		['rscode.xcode.monitorApp', 'isMac && isWorkspaceTrusted'],
		['rscode.xcode.stopMonitoring', 'rscode.xcode.monitoringApp'],
	]);
	for (const item of c.menus.commandPalette) {
		if (early.has(item.command)) expect(item.when).toBe(early.get(item.command));
		else expect(item.when).toMatch(gate);
	}
	expect(c.menus.commandPalette.filter((item: any) => !gate.test(item.when)).map((item: any) => item.command).sort()).toEqual([...early.keys()].sort());
	expect(c.viewsWelcome.every((item: any) => item.contents.includes('rscode.xcode.newProject') && item.when.includes('isMac'))).toBe(true);
	for (const item of c.keybindings) expect(item.when).toMatch(gate);
	expect(c.menus.titleBar.every((item: any) => item.when.includes('config.rscode.xcode.titleBar'))).toBe(true);
	expect(manifest.enabledApiProposals).toEqual(['contribTitleBar']);
	expect(manifest.capabilities.untrustedWorkspaces.supported).toBe(false);
	// Each title bar item is in the "navigation" group: the title bar draws only that group and 0_leading.
	for (const item of c.menus.titleBar) expect(item.group).toMatch(/^navigation@\d+$/);
	// Outside the classic design the workbench draws Build, Run, Debug and Stop itself.
	const classic = c.menus.titleBar.filter((item: any) => item.when.includes("config.rscode.design == 'classic'")).map((item: any) => item.command);
	expect(classic).toEqual(['build', 'run', 'debug', 'stop'].map(name => 'rscode.xcode.' + name));
});

test('xcode keymap only through the setting', () => {
	const { keybindings } = require('../package.json').contributes;
	expect(keybindings.map((k: any) => k.key)).toEqual(['cmd+r', 'cmd+b', 'cmd+u', 'cmd+.', 'cmd+shift+k']);
	for (const k of keybindings) expect(k.when).toContain('config.rscode.xcode.keymap == xcode');
	expect(keybindings.at(-1).command).toBe('rscode.cleanBuildFolder');
});

test('an absent pinned workspace cannot redirect Build or Clean to the first project', async () => {
	setPlatform('darwin');
	state.config['sweetpad.build.xcodeWorkspacePath'] = 'Missing.xcworkspace';
	state.config['rscode.xcode.tests'] = false;
	const ctx = context();
	const exec = require('../lib/exec');
	const original = exec.capture;
	const calls: string[] = [];
	exec.capture = async (command: string) => { calls.push(command); throw new Error('unexpected command'); };
	try {
		await require('../extension').activate(ctx);
		await registered.get('rscode.xcode.clean')!();
		await registered.get('rscode.xcode.build')!();
		expect(calls).toEqual([]);
		expect(state.messages.filter(m => m.includes('xcodeWorkspacePath'))).toHaveLength(2);
	} finally {
		exec.capture = original;
		for (const item of ctx.subscriptions) item?.dispose();
	}
});

test('a folder switch disowns old report IDs even while project discovery is blocked', async () => {
	setPlatform('darwin');
	state.folders = [{ uri: vscode.Uri.file('/w') }];
	state.config['rscode.xcode.tests'] = false;
	const ctx = context();
	const workspace = vscode.workspace as any;
	const { findFiles, onDidChangeWorkspaceFolders } = workspace;
	let change!: () => Promise<void>;
	workspace.onDidChangeWorkspaceFolders = (callback: typeof change) => {
		change = callback;
		return { dispose() {} };
	};
	try {
		const api = await require('../extension').activate(ctx);
		api.beginSweetPadBuild({ action: 'build', scheme: 'App' }).finish({ code: 0 });
		const provider = state.treeViews.get('rscode.xcode.reports').treeDataProvider;
		const entry = provider.getChildren()[0].children[0].item;
		expect(entry.contextValue).toBe('xcodeReport.succeeded');
		const next = Promise.withResolvers<any[]>();
		workspace.findFiles = () => next.promise;
		state.folders = [{ uri: vscode.Uri.file('/other') }];
		const pending = change();
		await registered.get('rscode.xcode.openReport')!(...entry.command.arguments);
		expect(state.panels).toHaveLength(0);
		next.reject(new Error('Search interrupted'));
		await pending;
		expect(provider.getChildren()[0].children?.length ?? 0).toBe(0);
	} finally {
		Object.assign(workspace, { findFiles, onDidChangeWorkspaceFolders });
		for (const item of ctx.subscriptions) item?.dispose();
	}
});
