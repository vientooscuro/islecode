import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
	const targets = { targetsForFile: async (path: string) => [path === testFile.uri.fsPath ? 'tests' : 'app'] };
	const calls: string[] = [];
	const commands = withOneRestart({ registerCommand: (_id: string, handler: () => void) => on('global')(handler) }, { list: async () => { calls.push('list'); return []; } });
	commands.registerCommand('swift.restartLSPServer', async () => { calls.push('global'); });
	const client = { addedFolders: [folder], isRunning: () => true, restart: async () => { calls.push('local'); } };
	const vscode = {
		commands,
		workspace: {
			isTrusted: true,
			getWorkspaceFolder: () => ({ uri: folder.folder }),
			getConfiguration: () => ({ get: (key: string, fallback: unknown) => key === 'autoRestartSwiftLSP' ? enabled : fallback }),
			onDidSaveTextDocument: on('save'), onDidChangeTextDocument: on('edit'),
		},
		window: { activeTextEditor: { document: app }, visibleTextEditors: [] as { document: typeof app }[], onDidChangeActiveTextEditor: on('focus') },
		extensions: { getExtension: () => ({ isActive: true, exports: targets }) },
	};
	const focus = (doc: typeof app) => { vscode.window.activeTextEditor = { document: doc }; events.focus(); };
	const watcher = watch(client, vscode, 5);
	cleanup.push(() => { watcher.dispose(); state.remove(); rmSync(root, { recursive: true, force: true }); });
	return { root, calls, commands, client, events, focus, app, other: document('B.swift'), testFile, folder, vscode, targets, watcher, disable: () => enabled = false };
}

test('only a saved dependency triggers one client restart, including after a second save', async () => {
	const { events, focus, app, other, testFile, calls } = fixture();
	events.save(app);
	focus(other);
	await Bun.sleep(25);
	expect(calls).toEqual([]);
	focus(testFile);
	for (let i = 0; i < 8; i++) events.edit({ document: testFile });
	await Bun.sleep(25);
	focus(other);
	focus(testFile);
	await Bun.sleep(25);
	expect(calls).toEqual(['local']);
	events.save(app);
	await Bun.sleep(25);
	expect(calls).toEqual(['local', 'local']);
	expect(testFile.isDirty).toBe(true);
});

test('a new edit invalidates a pending target lookup and disposal prevents a late restart', async () => {
	const { events, focus, app, testFile, watcher, calls, targets } = fixture();
	const pending = Promise.withResolvers<string[]>();
	targets.targetsForFile = path => path === app.uri.fsPath ? pending.promise : Promise.resolve(['tests']);
	events.save(app);
	focus(testFile);
	await Bun.sleep(25);
	events.edit({ document: testFile });
	pending.resolve(['app']);
	watcher.dispose();
	await Bun.sleep(25);
	expect(calls).toEqual([]);
	expect(Object.keys(events)).toEqual(['global']);
});

test('a shared client, an untrusted project, an opt-out and a different BSP keep their sessions', async () => {
	for (const reason of ['shared', 'untrusted', 'disabled', 'provider']) {
		const { client, events, focus, app, testFile, root, calls, vscode, disable } = fixture();
		if (reason === 'shared') client.addedFolders.push({ folder: { fsPath: '/other' } });
		if (reason === 'untrusted') vscode.workspace.isTrusted = false;
		if (reason === 'disabled') disable();
		if (reason === 'provider') writeFileSync(join(root, 'buildServer.json'), '{"name":"other"}');
		events.save(app);
		focus(testFile);
		await Bun.sleep(20);
		expect([reason, calls]).toEqual([reason, []]);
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
