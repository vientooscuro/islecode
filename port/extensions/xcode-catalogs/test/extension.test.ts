import { expect, mock, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const registered: Record<string, any> = {};
const commands: Record<string, Function> = {};
const edits: any[] = [];
let listener: (event: any) => void = () => {};

class Position { constructor(readonly offset: number) {} }
class Range { constructor(readonly start: Position, readonly end: Position) {} }
mock.module('vscode', () => ({
	Uri: { joinPath: (base: { path: string }, ...parts: string[]) => ({ path: [base.path, ...parts].join('/'), toString() { return `scheme:${this.path}`; } }) },
	Range,
	WorkspaceEdit: class { replace(uri: unknown, range: Range, text: string) { edits.push([range.start.offset, range.end.offset, text]); } },
	window: { registerCustomEditorProvider: (id: string, provider: unknown) => ((registered[id] = provider), { dispose() {} }), showErrorMessage: async () => {} },
	commands: { registerCommand: (id: string, fn: Function) => ((commands[id] = fn), { dispose() {} }), executeCommand: async (id: string) => id },
	workspace: { applyEdit: async () => true, onDidChangeTextDocument: (fn: (event: any) => void) => ((listener = fn), { dispose() {} }) },
}));

const { activate } = await import('../extension.js');
activate({ subscriptions: [], extensionUri: { path: '/ext' } });

test('registers the editor and the command', () => {
	expect(Object.keys(registered)).toEqual(['rscode.xcstrings']);
	expect(Object.keys(commands)).toEqual(['rscode.xcodeCatalogs.reopenAsText']);
});

test('a catalog opens in a locked down webview and edits go through a WorkspaceEdit', async () => {
	const text = readFileSync(join(import.meta.dir, 'fixtures/basic.xcstrings'), 'utf8');
	const posted: any[] = [];
	let receive: (message: unknown) => Promise<void> = async () => {};
	const document = { uri: { toString: () => 'file:///a.xcstrings' }, version: 1, getText: () => text, positionAt: (offset: number) => new Position(offset) };
	const webview: any = { cspSource: 'csp:', options: undefined, html: '', asWebviewUri: (uri: { toString(): string }) => uri, postMessage: async (m: unknown) => posted.push(m), onDidReceiveMessage: (fn: any) => ((receive = fn), { dispose() {} }) };
	registered['rscode.xcstrings'].resolveCustomTextEditor(document, { webview, onDidDispose() {} });
	expect(webview.options.enableScripts).toBe(true);
	expect(webview.options.localResourceRoots.length).toBe(1);
	expect(webview.html).toContain("default-src 'none'");
	expect(posted.length).toBe(0);
	await receive({ type: 'ready' });
	expect(posted[0].type).toBe('init');
	await receive({ type: 'setValue', key: 'Apply "filter"', lang: 'ru', path: [], value: 'X' });
	expect(edits.length).toBe(1);
	expect(edits[0][2]).toBe('"X"');
	expect(text.slice(edits[0][0], edits[0][1])).toBe('"Применить фильтр"');
	listener({ document: { uri: { toString: () => 'file:///other' } } });
});
