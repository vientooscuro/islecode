import { expect, mock, test } from 'bun:test';
import { join } from 'node:path';
import { vscode } from './vscode-mock';

mock.module('vscode', () => vscode);

test('a pending symbolication cannot label the replacement report', async () => {
	const editor = require('../crash-editor');
	const symbols = require('../lib/crash-symbolicate');
	const original = symbols.symbolicate;
	const register = vscode.window.registerCustomEditorProvider;
	const workspace: any = vscode.workspace;
	const changes = workspace.onDidChangeTextDocument;
	let provider: any, message: any, change: any, complete: any;
	const dispose: (() => void)[] = [];
	const subscription = { dispose() {} };
	const panel = {
		onDidDispose: (handler: () => void) => dispose.push(handler),
		webview: {
			html: '',
			onDidReceiveMessage(handler: any) { message = handler; return subscription; },
		},
	};
	let name = 'RouteKit';
	const document = { uri: 'file:///ArrayIndex.ips', getText: () => JSON.stringify({ procName: name }) };
	try {
		(vscode.window as any).registerCustomEditorProvider = (_type: string, value: any) => { provider = value; return subscription; };
		workspace.onDidChangeTextDocument = (handler: any) => { change = handler; return subscription; };
		symbols.symbolicate = () => new Promise(resolve => { complete = resolve; });
		editor.register({ extensionPath: join(import.meta.dir, '..') });
		await provider.resolveCustomTextEditor(document, panel);
		const result = message({ type: 'symbolicate' });
		expect(panel.webview.html).toContain('Symbolicating...');
		name = 'RouteKitMac';
		change({ document });
		complete({ symbols: new Map(), missing: [] });
		await result;
		expect(panel.webview.html).toContain('<h1>RouteKitMac</h1>');
		expect(panel.webview.html).not.toContain('Symbolicated.');
		expect(panel.webview.html).not.toContain('data-action="symbolicate" disabled');
	} finally {
		for (const close of dispose) close();
		symbols.symbolicate = original;
		vscode.window.registerCustomEditorProvider = register;
		if (changes) workspace.onDidChangeTextDocument = changes;
		else delete workspace.onDidChangeTextDocument;
	}
});
