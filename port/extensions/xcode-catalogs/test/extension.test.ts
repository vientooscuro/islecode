import { expect, mock, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const registered: Record<string, any> = {};
const commands: Record<string, Function> = {};
const edits: any[] = [];
let listener: (event: any) => void = () => {};
const errors: string[] = [];
const executed: unknown[][] = [];
const created: string[] = [];
const written: [string, string][] = [];
let inputError: string | undefined = 'unset';

class Position { constructor(readonly offset: number) {} }
class Range { constructor(readonly start: Position, readonly end: Position) {} }
mock.module('vscode', () => ({
	Uri: { joinPath: (base: { path: string; scheme?: string }, ...parts: string[]) => ({ scheme: base.scheme, path: [base.path, ...parts].join('/'), toString() { return `scheme:${this.path}`; } }) },
	Range,
	WorkspaceEdit: class {
		createFile(uri: any, options: any) {
			expect(options.overwrite).toBe(false);
			written.push([uri.path, new TextDecoder().decode(options.contents)]);
		}
		replace(uri: unknown, range: Range, text: string) { edits.push([range.start.offset, range.end.offset, text]); }
	},
	window: {
		registerCustomEditorProvider: (id: string, provider: unknown) => ((registered[id] = provider), { dispose() {} }),
		showErrorMessage: async (message: string) => void errors.push(message),
		showQuickPick: async (items: any[]) => items[2],
		showInputBox: async (options: any) => ((inputError = options.validateInput('Hero')), 'Hero'),
	},
	commands: { registerCommand: (id: string, fn: Function) => ((commands[id] = fn), { dispose() {} }), executeCommand: async (id: string, ...args: unknown[]) => void executed.push([id, ...args]) },
	workspace: {
		applyEdit: async () => true,
		onDidChangeTextDocument: (fn: (event: any) => void) => ((listener = fn), { dispose() {} }),
		fs: { readDirectory: async () => [['Other.imageset', 2]], createDirectory: async (uri: any) => void created.push(uri.path), writeFile: async (uri: any, bytes: Uint8Array) => void written.push([uri.path, new TextDecoder().decode(bytes)]) },
	},
}));

const { activate } = await import('../extension.js');
activate({ subscriptions: [], extensionUri: { path: '/ext' } });

test('registers the editor and the command', () => {
	expect(Object.keys(registered)).toEqual(['rscode.xcstrings', 'rscode.xcassets']);
	expect(Object.keys(commands).sort()).toEqual(['rscode.xcodeCatalogs.newAsset', 'rscode.xcodeCatalogs.openCatalog', 'rscode.xcodeCatalogs.reopenAsText']);
});

test('a catalog opens in a locked down webview and edits go through a WorkspaceEdit', async () => {
	const text = readFileSync(join(import.meta.dir, 'fixtures/basic.xcstrings'), 'utf8');
	const posted: any[] = [];
	let receive: (message: unknown) => Promise<void> = async () => {};
	const document = { uri: { toString: () => 'file:///a.xcstrings' }, version: 1, getText: () => text, positionAt: (offset: number) => new Position(offset) };
	const webview: any = { cspSource: 'csp:', options: undefined, html: '', asWebviewUri: (uri: { toString(): string }) => uri, postMessage: async (m: unknown) => posted.push(m), onDidReceiveMessage: (fn: any) => ((receive = fn), { dispose() {} }) };
	registered['rscode.xcstrings'].resolveCustomTextEditor(document, { webview, onDidDispose() {} });
	expect(webview.options.enableScripts).toBe(true);
	expect(webview.options.localResourceRoots.map((root: any) => root.path)).toEqual(['/ext/webview', '/ext/webview/../../xcode/webview/ui']);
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

test('the manifest contributes what the provider registers, as default editors', () => {
	const manifest = JSON.parse(readFileSync(join(import.meta.dir, '../package.json'), 'utf8'));
	const editors = manifest.contributes.customEditors;
	expect(editors.map((editor: any) => editor.viewType).sort()).toEqual(Object.keys(registered).sort());
	expect(editors.every((editor: any) => editor.priority === 'default')).toBe(true);
	expect(editors.find((editor: any) => editor.viewType === 'rscode.xcassets').selector.map((s: any) => s.filenamePattern)).toEqual(['**/*.imageset/Contents.json', '**/*.appiconset/Contents.json', '**/*.colorset/Contents.json', '**/*.xcassets/Contents.json']);
	for (const event of manifest.activationEvents) expect(event).toMatch(/^onCustomEditor:|^onCommand:/);
	expect(manifest.contributes.menus['explorer/context'].map((item: any) => item.command)).toEqual(['rscode.xcodeCatalogs.openCatalog', 'rscode.xcodeCatalogs.newAsset']);
	expect(manifest.dependencies).toBeUndefined();
});

test('an asset editor locks resources to its set folder, page and shared styles', () => {
	const document = { uri: { path: '/p/A.xcassets/Logo.imageset/Contents.json', toString: () => 'file:///c' }, version: 1, getText: () => '{}', positionAt: (o: number) => new Position(o) };
	const webview: any = { cspSource: 'csp:', html: '', asWebviewUri: (uri: any) => uri, postMessage: async () => {}, onDidReceiveMessage: () => ({ dispose() {} }) };
	registered['rscode.xcassets'].resolveCustomTextEditor(document, { webview, onDidDispose() {} });
	expect(webview.options.localResourceRoots.map((root: any) => root.path)).toEqual(['/ext/webview', '/ext/webview/../../xcode/webview/ui', '/p/A.xcassets/Logo.imageset/Contents.json/..']);
	expect(webview.html).toContain("default-src 'none'");
});

test('another Contents.json goes back to the text editor', () => {
	const document = { uri: { path: '/p/A.xcassets/Brand.brandassets/Contents.json' }, version: 1 };
	registered['rscode.xcassets'].resolveCustomTextEditor(document, { webview: {}, onDidDispose() {} });
	expect(executed.at(-1)).toEqual(['workbench.action.reopenTextEditor']);
});

test('New Asset creates the folder and Contents.json and opens it', async () => {
	await commands['rscode.xcodeCatalogs.newAsset']({ scheme: 'memory', path: '/p/A.xcassets' });
	expect(created).toEqual(['/p/A.xcassets/Hero.appiconset']);
	expect(written[0][0]).toBe('/p/A.xcassets/Hero.appiconset/Contents.json');
	expect(JSON.parse(written[0][1]).images[0].size).toBe('1024x1024');
	expect(inputError).toBeUndefined();
	expect(executed.at(-1)).toEqual(['vscode.openWith', { scheme: 'memory', path: '/p/A.xcassets/Hero.appiconset/Contents.json', toString: expect.any(Function) }, 'rscode.xcassets']);
	await commands['rscode.xcodeCatalogs.newAsset']({ path: '/p/Other' });
	expect(errors.at(-1)).toMatch(/xcassets folder/);
	expect(created.length).toBe(1);
});
