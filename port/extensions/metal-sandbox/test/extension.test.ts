// The extension against a fake vscode module: the command, the panel beside the editor, run on save of the file or a
// header it includes, diagnostics in the editor, and everything closed with the panel. The helper is a fake; the
// compiler is the real one when the Metal toolchain is installed, else the test only checks the wiring.
import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const state = {
	commands: new Map<string, (...args: any[]) => any>(),
	errors: [] as string[],
	panels: [] as any[],
	diagnostics: new Map<string, any[]>(),
	saveListeners: [] as ((document: any) => void)[],
	config: {} as Record<string, unknown>,
	activeEditor: undefined as any,
};
const disposable = () => ({ dispose() {} });
const emitter = () => {
	const listeners: ((value: any) => void)[] = [];
	return { event: (listener: (value: any) => void) => (listeners.push(listener), disposable()), fire: (value?: any) => listeners.forEach(listener => listener(value)) };
};
class Range {
	constructor(public startLine: number, public startCharacter: number, public endLine?: number, public endCharacter?: number) {}
}
const vscode = {
	ViewColumn: { One: 1, Beside: -2 },
	DiagnosticSeverity: { Error: 0, Warning: 1, Information: 2 },
	Uri: {
		file: (fsPath: string) => ({ fsPath, scheme: 'file', toString: () => `file://${fsPath}` }),
		joinPath: (base: any, ...parts: string[]) => ({ fsPath: path.join(base.fsPath, ...parts), scheme: 'file' }),
	},
	Range,
	Position: class {
		constructor(public line: number, public character: number) {}
	},
	Location: class {
		constructor(public uri: any, public position: any) {}
	},
	Diagnostic: class {
		source?: string;
		relatedInformation?: any[];
		constructor(public range: Range, public message: string, public severity: number) {}
	},
	DiagnosticRelatedInformation: class {
		constructor(public location: any, public message: string) {}
	},
	languages: {
		createDiagnosticCollection: () => ({
			set: (uri: any, items: any[]) => state.diagnostics.set(uri.fsPath, items),
			delete: (uri: any) => state.diagnostics.delete(uri.fsPath),
			dispose() {},
		}),
	},
	commands: { registerCommand: (id: string, handler: any) => (state.commands.set(id, handler), disposable()) },
	window: {
		get activeTextEditor() {
			return state.activeEditor;
		},
		showErrorMessage: async (text: string) => void state.errors.push(text),
		showOpenDialog: async () => undefined,
		showTextDocument: async () => undefined,
		createWebviewPanel: (viewType: string, title: string, column: any, options: any) => {
			const messages = emitter();
			const viewState = emitter();
			const disposed = emitter();
			const panel: any = {
				viewType,
				title,
				column,
				options,
				visible: true,
				posted: [] as any[],
				revealed: [] as any[],
				webview: {
					cspSource: 'vscode-resource:',
					html: '',
					asWebviewUri: (uri: any) => ({ toString: () => `vscode-resource:${uri.fsPath}` }),
					postMessage: async (message: any) => void panel.posted.push(message),
					onDidReceiveMessage: messages.event,
				},
				onDidChangeViewState: viewState.event,
				onDidDispose: disposed.event,
				reveal: (where: any, preserve: boolean) => panel.revealed.push([where, preserve]),
				send: (message: any) => messages.fire(message),
				setVisible: (visible: boolean) => {
					panel.visible = visible;
					viewState.fire({});
				},
				dispose: () => disposed.fire(),
			};
			state.panels.push(panel);
			return panel;
		},
	},
	workspace: {
		workspaceFolders: undefined as any,
		getWorkspaceFolder: () => undefined,
		getConfiguration: () => ({ get: (name: string) => state.config[name] }),
		onDidSaveTextDocument: (listener: (document: any) => void) => (state.saveListeners.push(listener), disposable()),
	},
};
mock.module('vscode', () => vscode);
const extension = require('../extension');
const manifest = require('../package.json');

let root: string;
let context: any;

beforeEach(() => {
	state.commands.clear();
	state.errors.length = 0;
	state.panels.length = 0;
	state.diagnostics.clear();
	state.saveListeners.length = 0;
	state.config = {};
	state.activeEditor = undefined;
	root = fs.mkdtempSync(path.join(os.tmpdir(), 'metal-sandbox-ext-'));
	context = { subscriptions: [] as any[], extensionUri: { fsPath: path.join(import.meta.dir, '..') }, extensionPath: path.join(import.meta.dir, '..'), globalStorageUri: { fsPath: path.join(root, 'storage') }, workspaceState: { get: () => undefined, update: async () => {} } };
	extension.activate(context);
});

afterEach(async () => {
	for (const subscription of context.subscriptions) subscription.dispose();
	await Bun.sleep(50);
	fs.rmSync(root, { recursive: true, force: true });
});

const wait = async (check: () => boolean, ms = 20000) => {
	for (const start = Date.now(); !check() && Date.now() - start < ms; ) await Bun.sleep(20);
};

test('the command needs a .metal file and opens one panel beside the editor, with a nonce page', async () => {
	const platform = process.platform;
	Object.defineProperty(process, 'platform', { value: 'darwin' });
	const open = state.commands.get('rscode.metalSandbox.open')!;
	await open(vscode.Uri.file('/w/readme.md'));
	expect(state.errors).toEqual(['Metal Sandbox: open a .metal file first.']);
	expect(state.panels).toHaveLength(0);
	const file = path.join(root, 'a.metal');
	// Nothing here runs, so the test builds no helper.
	fs.writeFileSync(file, 'kernel void k(device float *data [[buffer(0)]]) {}\n');
	state.activeEditor = { document: { uri: vscode.Uri.file(file) } };
	await open();
	await open(vscode.Uri.file(file));
	expect(state.panels).toHaveLength(1);
	const panel = state.panels[0];
	expect(panel.viewType).toBe('rscode.metalSandbox');
	expect(panel.title).toBe('Sandbox: a.metal');
	expect(panel.column).toEqual({ viewColumn: -2, preserveFocus: true });
	expect(panel.options.retainContextWhenHidden).toBeUndefined();
	expect(panel.webview.html).toMatch(/script-src 'nonce-[\w-]{20,}'/);
	expect(panel.webview.html).toContain("img-src data:");
	expect(panel.revealed.at(-1)).toEqual([-2, true]);
	panel.send({ type: 'ready' });
	await wait(() => panel.posted.some((message: any) => message.type === 'model' && message.unsupported.length));
	expect(panel.posted.find((message: any) => message.type === 'model' && message.unsupported.length).unsupported[0]).toMatchObject({ name: 'k', line: 0 });
	panel.dispose();
	expect(state.panels).toHaveLength(1);
	Object.defineProperty(process, 'platform', { value: platform });
});

test.skipIf(process.platform !== 'darwin' || !fs.existsSync('/Applications/Xcode.app'))('a save of an included header compiles again; its error shows in the header and at the include line; closing clears them', async () => {
	const file = path.join(root, 'b.metal');
	const header = path.join(root, 'b.h');
	fs.writeFileSync(header, 'struct P { float a; };\n');
	fs.writeFileSync(file, '#include "b.h"\nkernel void k(texture2d<float, access::write> o [[texture(0)]], constant P &p [[buffer(0)]], uint2 g [[thread_position_in_grid]]) { o.write(float4(p.a), g); }\n');
	await state.commands.get('rscode.metalSandbox.open')!(vscode.Uri.file(file));
	const panel = state.panels[0];
	// Stop before the helper: the test checks the compile, not the GPU.
	panel.setVisible(false);
	fs.writeFileSync(header, 'struct P { flot a; };\n');
	panel.setVisible(true);
	for (const listener of state.saveListeners) listener({ uri: vscode.Uri.file(path.join(root, 'unrelated.metal')) });
	await wait(() => state.diagnostics.has(header));
	expect(state.diagnostics.get(header)![0].message).toContain("unknown type name 'flot'");
	const main = state.diagnostics.get(file)!;
	expect(main[0].range.startLine).toBe(0);
	expect(main[0].message).toMatch(/^b\.h:1: unknown type name 'flot'/);
	// Fixed, and with no kernel the sandbox runs, so the test builds no helper.
	fs.writeFileSync(header, 'struct P { float a; };\n');
	fs.writeFileSync(file, '#include "b.h"\nkernel void k(device P *p [[buffer(0)]]) {}\n');
	for (const listener of state.saveListeners) listener({ uri: vscode.Uri.file(header) });
	await wait(() => !state.diagnostics.get(header)?.length);
	expect(state.diagnostics.get(header) ?? []).toEqual([]);
	panel.dispose();
	expect(state.diagnostics.size).toBe(0);
}, 60000);

test('the manifest: one command in the editor title, editor and explorer menus for .metal files on a Mac, and its settings', () => {
	expect(manifest).toMatchObject({ name: 'metal-sandbox', publisher: 'rscode', main: './extension.js', engines: { vscode: '^1.148.0' } });
	expect(manifest.activationEvents).toEqual(['onCommand:rscode.metalSandbox.open']);
	expect(manifest.capabilities.untrustedWorkspaces.supported).toBe(false);
	expect(manifest.contributes.commands).toEqual([expect.objectContaining({ command: 'rscode.metalSandbox.open', title: 'Open in Sandbox', category: 'Metal' })]);
	for (const menu of ['editor/title', 'editor/context', 'explorer/context', 'commandPalette']) {
		expect(manifest.contributes.menus[menu][0].when).toContain('resourceExtname == .metal');
		expect(manifest.contributes.menus[menu][0].when).toContain('isMac');
	}
	expect(Object.keys(manifest.contributes.configuration.properties)).toEqual(['rscode.metalSandbox.includePaths', 'rscode.metalSandbox.compilerArguments', 'rscode.metalSandbox.iterations', 'rscode.metalSandbox.runOnSave']);
});

test('include paths: ${workspaceFolder}, ~ and relative ones are made absolute', () => {
	const { includeDirs } = require('../lib/panel');
	expect(includeDirs(['${workspaceFolder}/Shaders', '~/inc', 'Common', '', 3], { workspaceFolder: '/w', fileDir: '/w/a', home: '/Users/me' })).toEqual(['/w/Shaders', '/Users/me/inc', '/w/Common']);
	expect(includeDirs(['Common'], { fileDir: '/w/a' })).toEqual(['/w/a/Common']);
	expect(includeDirs(undefined, { fileDir: '/w' })).toEqual([]);
});
