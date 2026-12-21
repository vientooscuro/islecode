import { expect, mock, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const registered: Record<string, any> = {};
const commands: Record<string, Function> = {};
const edits: any[] = [];
const created: [string, string][] = [];
const executed: unknown[][] = [];
const errors: string[] = [];
let listener: (event: any) => void = () => {};
const fixtures = join(import.meta.dir, 'fixtures');

class Position { constructor(readonly offset: number) {} }
class Range { constructor(readonly start: Position, readonly end: Position) {} }
const uriOf = (path: string): any => Object.assign(Object.create(Uri.prototype), { scheme: 'file', path, fsPath: path, toString: () => `file://${path}` });
class Uri {
	static joinPath(base: { path: string }, ...parts: string[]) {
		const segments = [...base.path.split('/'), ...parts.flatMap(part => part.split('/'))];
		const out: string[] = [];
		for (const segment of segments) {
			if (segment === '..') out.pop();
			else if (segment !== '.') out.push(segment);
		}
		return uriOf(out.join('/'));
	}
}
mock.module('vscode', () => ({
	Uri,
	Range,
	workspace: {
		isTrusted: true,
		applyEdit: async () => true,
		onDidChangeTextDocument: (fn: (event: any) => void) => ((listener = fn), { dispose() {} }),
		workspaceFolders: [{ uri: { fsPath: join(import.meta.dir, 'fixtures') } }],
		fs: {
			readDirectory: async (uri: any) => (uri.path.endsWith('versioned.xcdatamodeld') ? [['Shop.xcdatamodel', 2], ['Shop 2.xcdatamodel', 2], ['Shop 3.xcdatamodel', 2], ['.xccurrentversion', 1]] : [['Simple.xcdatamodel', 2], ['.xccurrentversion', 1]]),
			readFile: async (uri: any) => readFileSync(uri.path),
			stat: async (uri: any) => {
				readFileSync(uri.path);
				return { size: 1 };
			},
		},
		openTextDocument: async (uri: any) => ({ uri, getText: () => readFileSync(uri.path, 'utf8') }),
	},
	WorkspaceEdit: class {
		replace(_uri: unknown, range: Range, text: string) { edits.push([range.start.offset, range.end.offset, text]); }
		createFile(uri: any, options: any) { created.push([uri.path, new TextDecoder().decode(options.contents)]); }
	},
	window: {
		registerCustomEditorProvider: (id: string, provider: unknown) => ((registered[id] = provider), { dispose() {} }),
		showErrorMessage: async (message: string) => void errors.push(message),
		showInformationMessage: async () => undefined,
		showInputBox: async () => 'Shop 4',
		tabGroups: { activeTabGroup: { activeTab: undefined } },
	},
	commands: { registerCommand: (id: string, fn: Function) => ((commands[id] = fn), { dispose() {} }), executeCommand: async (...args: unknown[]) => void executed.push(args) },
}));

const { activate } = await import('../extension.js');
activate({ subscriptions: [], extensionUri: { path: '/ext' }, extensionPath: '/ext' });

test('registers the editor and the commands available on this platform', () => {
	const manifest = JSON.parse(readFileSync(join(import.meta.dir, '../package.json'), 'utf8'));
	expect(manifest.contributes.customEditors.map((editor: any) => editor.viewType)).toEqual(Object.keys(registered));
	expect(manifest.contributes.customEditors[0].priority).toBe('default');
	expect(manifest.contributes.customEditors[0].selector[0].filenamePattern).toBe('**/*.xcdatamodel/contents');
	expect(Object.keys(commands).sort()).toEqual(manifest.contributes.commands.map((item: any) => item.command).filter((id: string) => process.platform === 'darwin' || id !== 'rscode.xcodeCoreData.validate').sort());
	for (const event of manifest.activationEvents) expect(event).toMatch(/^onCustomEditor:|^onCommand:/);
	expect(manifest.contributes.menus['explorer/context'][0].when).toContain('.xcdatamodeld');
});

test('a model opens in a locked down webview, versions are sent and edits are WorkspaceEdits', async () => {
	const file = join(fixtures, 'simple.xcdatamodeld/Simple.xcdatamodel/contents');
	const text = readFileSync(file, 'utf8');
	const posted: any[] = [];
	let receive: (message: unknown) => Promise<void> = async () => {};
	const document = { uri: uriOf(file), version: 1, getText: () => text, positionAt: (offset: number) => new Position(offset) };
	const webview: any = { cspSource: 'csp:', options: undefined, html: '', asWebviewUri: (uri: any) => uri.path, postMessage: async (m: unknown) => posted.push(m), onDidReceiveMessage: (fn: any) => ((receive = fn), { dispose() {} }) };
	registered['rscode.coredata'].resolveCustomTextEditor(document, { webview, onDidDispose() {} });
	expect(webview.options.enableScripts).toBe(true);
	expect(webview.html).toContain("default-src 'none'");
	await receive({ type: 'ready' });
	await Bun.sleep(20);
	expect(posted.map(m => m.type)).toContain('init');
	expect(posted.find(m => m.type === 'versions')).toMatchObject({ names: ['Simple.xcdatamodel'], current: 'Simple.xcdatamodel', versioned: true });
	await receive({ type: 'set', kind: 'attribute', entity: 'Book', name: 'title', key: 'optional', value: true });
	expect(edits.length).toBe(1);
	expect(text.slice(edits[0][0], edits[0][1]) + ' -> ' + edits[0][2]).toContain('-> ');
	listener({ document: { uri: uriOf('/other') } });
});

test('Open Core Data Model on a model folder opens the current version', async () => {
	await commands['rscode.xcodeCoreData.openModel'](uriOf(join(fixtures, 'versioned.xcdatamodeld')));
	expect(executed.at(-1)?.[0]).toBe('vscode.openWith');
	expect((executed.at(-1)?.[1] as any).path).toEndWith('versioned.xcdatamodeld/Shop 2.xcdatamodel/contents');
	expect(executed.at(-1)?.[2]).toBe('rscode.coredata');
	await commands['rscode.xcodeCoreData.openModel'](uriOf(join(fixtures, 'versioned.xcdatamodeld/Shop.xcdatamodel')));
	expect((executed.at(-1)?.[1] as any).path).toEndWith('Shop.xcdatamodel/contents');
	await commands['rscode.xcodeCoreData.openModel'](uriOf('/etc'));
	expect(errors.at(-1)).toContain('Choose a .xcdatamodeld');
});

test('Add Model Version copies the shown version into a new folder', async () => {
	const file = join(fixtures, 'versioned.xcdatamodeld/Shop 2.xcdatamodel/contents');
	await commands['rscode.xcodeCoreData.addVersion'](uriOf(file));
	expect(created[0][0]).toEndWith('versioned.xcdatamodeld/Shop 4.xcdatamodel/contents');
	expect(created[0][1]).toBe(readFileSync(file, 'utf8'));
});
