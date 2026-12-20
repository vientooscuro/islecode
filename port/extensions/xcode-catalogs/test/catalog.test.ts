import { expect, mock, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

function file(path: string) {
	return { scheme: 'file', path, fsPath: path, toString: () => pathToFileURL(path).href };
}
let root = '';
const calls: any[] = [];
const panels: any[] = [];
function createPanel() {
	const messages: any[] = [];
	const disposers: Function[] = [];
	let receive: Function;
	const result = {
		webview: {
			options: {} as any, cspSource: 'local:',
			asWebviewUri: (uri: any) => uri,
			onDidReceiveMessage(f: Function) { receive = f; return { dispose() {} }; },
			postMessage(message: any) { messages.push(message); },
		},
		messages, send: (raw: any) => receive(raw),
		onDidDispose: (dispose: Function) => disposers.push(dispose),
		dispose: () => disposers.forEach(f => f()),
		reveal: () => calls.push(['reveal']),
	};
	panels.push(result);
	return result;
}
const workspace = { isTrusted: true, getWorkspaceFolder: () => ({ uri: file(root) }) };
mock.module('vscode', () => ({
	workspace, Uri: { file, joinPath: (base: any, ...parts: string[]) => file(join(base.path, ...parts)) },
	window: { createWebviewPanel: createPanel, showErrorMessage: (message: string) => calls.push(['error', message]) },
	commands: { executeCommand: (...args: any[]) => calls.push(args) }, ViewColumn: { Active: -1 },
}));
const { resolveCatalog, openCatalog } = await import('../catalog.js');

test('browsing a PBX catalog never creates a root document or opens stale or forged paths', async () => {
	root = mkdtempSync(join(tmpdir(), 'catalog-browser-'));
	try {
		const context = { extensionUri: file('/ext') };
		const dir = join(root, 'App.xcassets');
		const meta = join(dir, 'Contents.json');
		const group = join(dir, 'Theme', 'Ocean.colorset');
		mkdirSync(group, { recursive: true });
		writeFileSync(join(group, 'Contents.json'), JSON.stringify({ colors: [{ idiom: 'universal', color: {
			'color-space': 'srgb', components: { alpha: '1', red: '0', green: '0.5', blue: '1' },
		} }] }));
		await openCatalog(context, file(dir));
		await openCatalog(context, file(dir));
		expect(panels).toHaveLength(1);
		expect(calls.pop()).toEqual(['reveal']);
		const panel = panels[0];
		await panel.send({ type: 'ready' });
		const { generation, entries } = panel.messages.at(-1);
		expect(entries).toEqual([{ name: 'Ocean', group: 'Theme', kind: 'colorset', index: 0 }]);
		expect(panel.webview.options.localResourceRoots.map((uri: any) => uri.path)).toEqual(['/ext/webview', '/xcode/webview/ui', dir]);
		await panel.send({ type: 'previews', indices: [0], request: 1, generation });
		expect(panel.messages.at(-1)).toMatchObject({ type: 'preview', light: '#0080FF', count: 1 });
		expect(JSON.stringify(panel.messages)).not.toContain(root);
		await panel.send({ type: 'open', index: -1, file: '/outside', generation });
		await panel.send({ type: 'refresh' });
		await panel.send({ type: 'open', index: 0, generation });
		expect(calls).toHaveLength(0);
		await panel.send({ type: 'open', index: 0, generation: generation + 1 });
		const [name, asset, editor] = calls.pop();
		expect([name, asset.fsPath, editor]).toEqual(['vscode.openWith', join(group, 'Contents.json'), 'rscode.xcassets']);
		panel.dispose();
		expect(existsSync(meta)).toBe(false);
		writeFileSync(meta, '{}');
		await openCatalog(context, file(dir));
		expect(calls.pop()[1].fsPath).toEqual(meta);
		workspace.isTrusted = false;
		const locked = createPanel();
		resolveCatalog(context, file(dir), locked, { uri: file(meta) });
		await locked.send({ type: 'ready' });
		expect(locked.messages.at(-1)).toMatchObject({ type: 'error', text: true });
		expect(locked.webview.options.localResourceRoots).toHaveLength(2);
		locked.dispose();
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
