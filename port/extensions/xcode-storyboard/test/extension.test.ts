import { expect, mock, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const registered: Record<string, any> = {};
const commands: Record<string, Function> = {};
const edits: any[] = [];
let listener: (event: any) => void = () => {};
const errors: string[] = [];
const executed: unknown[][] = [];

class Position { constructor(readonly offset: number) {} }
class Range { constructor(readonly start: Position, readonly end: Position) {} }
mock.module('vscode', () => ({
	Uri: { joinPath: (base: { path: string }, ...parts: string[]) => ({ path: [base.path, ...parts].join('/'), toString() { return `scheme:${this.path}`; } }) },
	Range,
	ViewColumn: { Beside: -2 },
	WorkspaceEdit: class { replace(uri: unknown, range: Range, text: string) { edits.push([range.start.offset, range.end.offset, text]); } },
	window: {
		registerCustomEditorProvider: (id: string, provider: unknown) => ((registered[id] = provider), { dispose() {} }),
		showErrorMessage: async (message: string) => void errors.push(message),
	},
	commands: { registerCommand: (id: string, fn: Function) => ((commands[id] = fn), { dispose() {} }), executeCommand: async (id: string, ...args: unknown[]) => void executed.push([id, ...args]) },
	languages: { createDiagnosticCollection: () => ({ set() {}, delete() {}, dispose() {} }) },
	Disposable: { from: (...items: any[]) => ({ dispose() { items.forEach(item => item.dispose?.()); } }) },
	workspace: { applyEdit: async () => true, onDidChangeTextDocument: (fn: (event: any) => void) => ((listener = fn), { dispose() {} }), onDidOpenTextDocument: () => ({ dispose() {} }), onDidCloseTextDocument: () => ({ dispose() {} }) },
}));

const { activate } = await import('../extension.js');
activate({ subscriptions: [], extensionUri: { path: '/ext' } });

test('registers the editor and the command', () => {
	expect(Object.keys(registered)).toEqual(['rscode.storyboard']);
	const expected = ['rscode.xcodeStoryboard.newStoryboard', 'rscode.xcodeStoryboard.newXib', 'rscode.xcodeStoryboard.reopenAsText'];
	if (process.platform === 'darwin') expected.push('rscode.xcodeStoryboard.validate');
	expect(Object.keys(commands).sort()).toEqual(expected);
});

test('a document opens in a locked down webview and edits go through a WorkspaceEdit', async () => {
	const text = readFileSync(join(import.meta.dir, 'fixtures/Main.storyboard'), 'utf8');
	const posted: any[] = [];
	let receive: (message: unknown) => Promise<void> = async () => {};
	const document = { uri: { toString: () => 'file:///a.storyboard' }, version: 1, getText: () => text, positionAt: (offset: number) => new Position(offset) };
	const webview: any = { cspSource: 'csp:', options: undefined, html: '', asWebviewUri: (uri: { toString(): string }) => uri, postMessage: async (m: unknown) => posted.push(m), onDidReceiveMessage: (fn: any) => ((receive = fn), { dispose() {} }) };
	registered['rscode.storyboard'].resolveCustomTextEditor(document, { webview, onDidDispose() {} });
	expect(webview.options.enableScripts).toBe(true);
	expect(webview.options.localResourceRoots.map((root: any) => root.path)).toEqual(['/ext/webview', '/ext/webview/../../xcode/webview/ui']);
	expect(webview.html).toContain("default-src 'none'");
	expect(webview.html).toMatch(/script-src 'nonce-[\w-]+'/);
	expect(webview.html).not.toContain('unsafe-inline');
	await receive({ type: 'ready' });
	expect(posted[0]).toMatchObject({ type: 'init', kind: 'storyboard' });
	await receive({ type: 'setField', id: 'Ttl-lb-001', field: 'text', value: 'Hi' });
	expect(edits).toHaveLength(1);
	expect(text.slice(edits[0][0], edits[0][1])).toBe('Hello, Storyboard');
	expect(edits[0][2]).toBe('Hi');
	await receive({ type: 'reveal', id: 'Ttl-lb-001' });
	expect(executed.at(-1)![0]).toBe('vscode.openWith');
	listener({ document: { uri: { toString: () => 'file:///other' } } });
});

test('reopen as text runs the workbench command', async () => {
	await commands['rscode.xcodeStoryboard.reopenAsText']();
	expect(executed.at(-1)).toEqual(['workbench.action.reopenTextEditor']);
});
