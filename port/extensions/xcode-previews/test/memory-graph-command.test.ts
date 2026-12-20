import { afterEach, expect, mock, spyOn, test } from 'bun:test';
import { posix } from 'node:path';
import { reset, state, vscode } from '../../xcode/test/vscode-mock';

mock.module('vscode', () => ({ ...vscode, Uri: Object.assign(class {}, vscode.Uri) }));
const graph = require('../lib/memory-graph');
const command = require('../memory-graph-command');
const context = { extensionUri: vscode.Uri.file('/extensions/xcode-previews') };
const api = { requireTrust: () => state.trusted };
const window: any = vscode.window;

afterEach(async () => {
	await command.dispose();
	delete window.showOpenDialog;
	mock.restore();
	reset();
});

test('only a trusted, explicitly picked graph reaches the reader and only the normalized tree reaches the panel', async () => {
	const picked = vscode.Uri.file('/private/selected.memgraph');
	const model = { nodes: [{ parent: -1, type: 'Fixture', address: '0x1', size: 64 }], partial: false };
	const read = spyOn(graph, 'readMemoryGraph').mockResolvedValue(model);
	const create = spyOn(window, 'createWebviewPanel');
	window.showOpenDialog = mock(async () => undefined);
	state.trusted = false;
	await command.run(context, api);
	expect(window.showOpenDialog).not.toHaveBeenCalled();
	state.trusted = true;
	await command.run(context, api);
	expect(read).not.toHaveBeenCalled();
	window.showOpenDialog = mock(async () => [picked]);
	await Promise.all([command.run(context, api), command.run(context, api)]);
	expect(window.showOpenDialog).toHaveBeenCalledTimes(1);
	expect(read).toHaveBeenCalledTimes(1);
	expect(read.mock.calls[0][0]).toBe(picked);
	const panel = state.panels[0];
	panel.dispose = mock(() => panel.disposeHandlers.forEach((handler: any) => handler()));
	expect(create.mock.calls[0][3].localResourceRoots.map((uri: any) => posix.normalize(uri.fsPath))).toEqual(['/extensions/xcode-previews/webview', '/extensions/xcode/webview/ui']);
	expect(panel.webview.html).toContain("default-src 'none'");
	expect(panel.webview.html).not.toContain('selected.memgraph');
	panel.receive({ type: 'open', file: '/another.memgraph' });
	expect(panel.posted).toHaveLength(0);
	panel.receive({ type: 'ready' });
	expect(panel.posted).toEqual([{ type: 'memoryGraph', model }]);
	await command.dispose();
	expect(panel.dispose).toHaveBeenCalledTimes(1);
});

test('deactivation does not wait for the picker and a late choice cannot open a graph', async () => {
	const pending = Promise.withResolvers<any>();
	const prompted = Promise.withResolvers<void>();
	window.showOpenDialog = () => { prompted.resolve(); return pending.promise; };
	const read = spyOn(graph, 'readMemoryGraph');
	const work = command.run(context, api);
	await prompted.promise;
	await command.dispose();
	pending.resolve([vscode.Uri.file('/private/late.memgraph')]);
	await work;
	expect(read).not.toHaveBeenCalled();
});

test('deactivation cancels a read and hides tool diagnostics and local file names', async () => {
	window.showOpenDialog = async () => [vscode.Uri.file('/private/input.memgraph')];
	const started = Promise.withResolvers<void>();
	spyOn(graph, 'readMemoryGraph').mockImplementation((_: unknown, signal: AbortSignal) => new Promise((_, reject) => {
		signal.addEventListener('abort', () => reject(new Error('private diagnostic')));
		started.resolve();
	}));
	const work = command.run(context, api);
	await started.promise;
	await command.dispose();
	await work;
	expect(state.panels).toHaveLength(0);
	expect(state.messages).toHaveLength(0);
});

test('unexpected reader failures never surface local names in the notification', async () => {
	window.showOpenDialog = async () => [vscode.Uri.file('/Users/Private/graph.memgraph')];
	spyOn(graph, 'readMemoryGraph').mockRejectedValue(new Error('Tool diagnostic for /Users/Private/graph.memgraph'));
	await command.run(context, api);
	expect(state.messages).toEqual(['Could not read the selected memory graph.']);
});

test.skipIf(process.platform !== 'darwin')('the contributed command ignores a caller-supplied path and opens the picker', async () => {
	const extension = require('../extension');
	const commandId = 'rscode.xcodePreviews.openMemoryGraph';
	const manifest = require('../package.json');
	const languages: any = vscode.languages;
	languages.registerCodeLensProvider = () => ({ dispose() {} });
	spyOn(vscode.extensions, 'getExtension').mockReturnValue({ activate: () => api } as any);
	window.showOpenDialog = mock(async () => undefined);
	const read = spyOn(graph, 'readMemoryGraph');
	try {
		await extension.activate({ ...context, subscriptions: [] });
		expect(manifest.contributes.commands.some((command: any) => command.command === commandId)).toBe(true);
		expect(manifest.activationEvents).toContain('onCommand:' + commandId);
		expect(manifest.contributes.menus.commandPalette.find((item: any) => item.command === commandId)?.when).toBe('isMac && !remoteName');
		await state.registered.get(commandId)!(vscode.Uri.file('/private/unselected.memgraph'));
		expect(window.showOpenDialog).toHaveBeenCalledTimes(1);
		expect(read).not.toHaveBeenCalled();
	} finally {
		await extension.deactivate();
		delete languages.registerCodeLensProvider;
	}
});
