import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stateFolder } from './sweetpad-state.fixture.ts';
const watch = require('./swift-bsp.js');
const { withOneRestart, restartClient } = require('./swift-restart.js');

const cleanup: (() => void)[] = [];
afterEach(() => {
	for (const dispose of cleanup.splice(0)) dispose();
});

function fixture() {
	const root = mkdtempSync(join(tmpdir(), 'swift-bsp-'));
	const state = stateFolder();
	const config = state.config(root);
	writeFileSync(config, JSON.stringify({ workspacePath: root, projectPath: join(root, 'App.xcodeproj'), derivedDataPath: root + '/Index.noindex/SweetPad' }));
	utimesSync(config, 1, 1);
	writeFileSync(join(root, 'buildServer.json'), JSON.stringify({ name: 'sweetpad', argv: ['sweetpad', 'bsp', 'serve', '--config', config] }));
	const events: Record<string, (...args: any[]) => void> = {};
	const on = (key: string) => (fn: () => void) => {
		events[key] = fn;
		return { dispose() { delete events[key]; } };
	};
	const document = (file: string) => ({ languageId: 'swift', uri: { scheme: 'file', fsPath: join(root, file) }, isDirty: file === 'Test.swift' });
	const app = document('App.swift');
	const testFile = document('Test.swift');
	const folder = { folder: { fsPath: root } };
	let enabled = true;
	// Core is a module App imports, with a header in its headers phase; New is in a synchronized folder.
	const api = { membership: async (path: string) => {
		const name = path.slice(root.length + 1);
		const target = /^(Core|Lib)/.test(name) ? 'core' : name.startsWith('Test') ? 'tests' : 'app';
		if (/^Unknown|^LibOnly\.h$/.test(name)) return { targets: [], members: [], synced: false };
		return { targets: name.endsWith('.h') ? [] : [target], members: [target], synced: name.includes('New') };
	} };
	const calls: string[] = [];
	const commands = withOneRestart({ registerCommand: (_id: string, handler: () => void) => on('global')(handler) }, { list: async () => { calls.push('list'); return []; } });
	commands.registerCommand('swift.restartLSPServer', async () => { calls.push('global'); });
	const client = { addedFolders: [folder], isRunning: () => true, restart: async () => { calls.push('local'); },
		sendNotification: async (_method: string, { changes }: any) => { calls.push(changes.map((change: any) => change.uri.slice(root.length + 1) + change.type).join(' ')); } };
	const vscode = {
		commands,
		workspace: {
			isTrusted: true,
			getWorkspaceFolder: (uri: any) => uri.fsPath.startsWith(root + '/') ? { uri: folder.folder } : undefined,
			getConfiguration: () => ({ get: (key: string, fallback: unknown) => key === 'autoRestartSwiftLSP' ? enabled : fallback }),
			onDidChangeTextDocument: on('edit'),
			createFileSystemWatcher: () => ({ onDidCreate: on('create'), onDidChange: on('change'), onDidDelete: on('delete'), dispose() {} }),
		},
		window: { activeTextEditor: { document: app }, visibleTextEditors: [] as { document: typeof app }[], onDidChangeActiveTextEditor: on('focus') },
		extensions: { getExtension: () => ({ isActive: true, exports: api }) },
		Uri: { file: (fsPath: string) => ({ fsPath, toString: () => fsPath }) },
	};
	const focus = (doc: typeof app) => { vscode.window.activeTextEditor = { document: doc }; events.focus(); };
	/** A change on disk, and time for the refresh. */
	const disk = async (kind: 'create' | 'change' | 'delete', ...files: string[]) => {
		files.forEach(file => events[kind]({ fsPath: join(root, file) }));
		for (let i = 0; i < 20 && !calls.length; i++) await Bun.sleep(10);
		return calls.splice(0);
	};
	const touched = () => {
		const result = statSync(config).mtimeMs > 1000;
		utimesSync(config, 1, 1);
		return result;
	};
	const watcher = watch(client, vscode, 5);
	cleanup.push(() => { watcher.dispose(); state.remove(); rmSync(root, { recursive: true, force: true }); });
	return { root, calls, commands, client, events, focus, app, other: document('B.swift'), testFile, folder, vscode, api, watcher, disk, touched, disable: () => enabled = false };
}

test('a change in another module makes every target due, then tells the server again', async () => {
	const { disk, touched } = fixture();
	expect([await disk('change', 'B.swift'), touched()]).toEqual([[], false]);
	expect([await disk('change', 'Core.swift'), touched()]).toEqual([['B.swift2 Core.swift2 App.swift2'], true]);
	expect([await disk('change', 'Core.swift'), touched()]).toEqual([['Core.swift2 App.swift2'], true]);
	expect([await disk('change', 'Unknown.swift', '.build/Core.swift', 'DerivedData/Core.swift'), touched()]).toEqual([[], false]);
});

test('a change waits until a file of another module is in the editor', async () => {
	const { disk, touched, focus, other, app, testFile, calls, events } = fixture();
	expect(await disk('change', 'App.swift')).toEqual([]);
	focus(testFile);
	for (let i = 0; i < 8; i++) events.edit({ document: testFile });
	for (let i = 0; i < 20 && !calls.length; i++) await Bun.sleep(10);
	expect([calls.splice(0), touched()]).toEqual([['App.swift2 Test.swift2'], true]);
	for (const document of [app, other, testFile]) focus(document);
	await Bun.sleep(25);
	expect([calls, touched()]).toEqual([[], false]);
});

test('the file that uses the saved module may be the visible one beside it', async () => {
	const { disk, vscode, app, testFile } = fixture();
	vscode.window.visibleTextEditors = [{ document: app }, { document: testFile }];
	expect(await disk('change', 'App.swift')).toEqual(['App.swift2 Test.swift2']);
});

test("a header of another module, a build setting and a synchronized folder's file need a new client, once per file", async () => {
	const { disk, touched } = fixture();
	expect(await disk('change', 'App.h')).toEqual([]);
	expect(await disk('change', 'Core.h')).toEqual(['local']);
	expect(await disk('change', 'Settings.xcconfig')).toEqual(['local']);
	expect(await disk('change', 'LibOnly.h')).toEqual(['local']);
	expect(await disk('create', 'AppNew.swift')).toEqual(['local']);
	expect(await disk('create', 'AppNew.swift')).toEqual([]);
	expect(await disk('delete', 'AppNew.swift')).toEqual([]);
	expect(await disk('delete', 'CoreNew.swift')).toEqual(['local']);
	expect(touched()).toBe(false);
});

test('a branch switch is one refresh', async () => {
	const { disk, api } = fixture();
	let lookups = 0;
	const { membership } = api;
	api.membership = path => { lookups++; return membership(path); };
	const files = Array.from({ length: 80 }, (_, i) => `Core${i}.swift`);
	expect((await disk('change', ...files)).length).toBe(1);
	expect(lookups).toBe(1);
	expect(await disk('create', ...files)).toEqual(['local']);
});

test('with restarts off or a shared client, a refresh stays in the running server', async () => {
	const off = fixture();
	off.disable();
	expect([await off.disk('change', 'Core.h', 'Core.swift'), off.touched()]).toEqual([['Core.swift2 App.swift2'], true]);
	const shared = fixture();
	shared.client.addedFolders.push({ folder: { fsPath: '/other' } });
	expect([await shared.disk('change', 'Core.h', 'Core.swift'), shared.touched()]).toEqual([['Core.swift2 App.swift2'], true]);
});

test('a new edit invalidates a pending target lookup and disposal prevents a late refresh', async () => {
	const { events, focus, app, testFile, watcher, calls, api, root, touched } = fixture();
	const pending = Promise.withResolvers<any>();
	const { membership } = api;
	api.membership = path => path === app.uri.fsPath ? pending.promise : membership(path);
	focus(testFile);
	events.change({ fsPath: join(root, 'App.swift') });
	await Bun.sleep(25);
	events.edit({ document: testFile });
	pending.resolve({ targets: ['app'], members: ['app'], synced: false });
	watcher.dispose();
	await Bun.sleep(25);
	expect([calls, touched()]).toEqual([[], false]);
	expect(Object.keys(events)).toEqual(['global']);
});

test('an untrusted project and a different build server are left alone', async () => {
	for (const reason of ['untrusted', 'provider']) {
		const { disk, touched, root, vscode } = fixture();
		if (reason === 'untrusted') vscode.workspace.isTrusted = false;
		if (reason === 'provider') writeFileSync(join(root, 'buildServer.json'), '{"name":"other"}');
		expect([reason, await disk('change', 'Core.swift', 'Core.h'), touched()]).toEqual([reason, [], false]);
	}
});

test('the scoped restart shares the build queue and a second caller cannot restart another folder', async () => {
	const { commands, client, folder, calls, events } = fixture();
	const pending = Promise.withResolvers<void>();
	client.restart = () => { calls.push('local'); return pending.promise; };
	const scoped = restartClient(commands, client, folder);
	const global = events.global();
	expect(calls).toEqual(['local']);
	pending.resolve();
	await Promise.all([scoped, global]);
	expect(calls).toEqual(['local', 'list', 'global']);
	await restartClient(commands, client, { ...folder });
	expect(calls).toEqual(['local', 'list', 'global']);
});

test('a late stop waits for just the selected client and never retries in a newly shared workspace', async () => {
	const folder = { folder: { fsPath: '/w' } };
	const waited: number[][] = [];
	const client = {
		serverProcess: { pid: 42 }, addedFolders: [folder], calls: 0,
		restart() { this.calls++; throw Error('stop timeout'); },
	};
	const commands = withOneRestart({ registerCommand() {} }, {
		list: () => { throw Error('unexpected process list'); },
		gone: async (pids: number[]) => {
			waited.push(pids);
			client.addedFolders.push({ folder: { fsPath: '/other' } });
		},
	});
	commands.registerCommand('swift.restartLSPServer', () => { throw Error('unexpected global restart'); });
	await restartClient(commands, client, folder);
	expect([waited, client.calls]).toEqual([[[42]], 1]);
});
