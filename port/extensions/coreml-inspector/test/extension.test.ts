import { afterAll, beforeEach, expect, mock, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as m from './models';
import { context, panel, reset, state, vscode } from './vscode-mock';
mock.module('vscode', () => vscode);

const extension = require('../extension');
const manifest = require('../package.json');
const { discover, excludeGlob, sortModels, DEFAULT_EXCLUDES } = require('../lib/discover');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'coreml-ext-'));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));
const settle = () => new Promise(resolve => setTimeout(resolve, 20));

beforeEach(() => reset());

test('the manifest contributes the editor for all three forms, the view, the commands and the settings', () => {
	const editor = manifest.contributes.customEditors[0];
	expect(editor.viewType).toBe(extension.VIEW_TYPE);
	expect(editor.selector.map((item: any) => item.filenamePattern)).toEqual(['*.mlmodel', '**/*.mlpackage/Manifest.json', '**/*.mlmodelc/coremldata.bin']);
	expect(manifest.contributes.views.explorer[0]).toMatchObject({ id: 'rscode.coremlInspector.models', visibility: 'collapsed' });
	expect(manifest.contributes.configuration.properties['rscode.coremlInspector.exclude'].default).toEqual(DEFAULT_EXCLUDES);
	const commands = manifest.contributes.commands.map((command: any) => command.command);
	const ctx = context(tmp);
	extension.activate(ctx);
	expect([...state.commands.keys()].sort()).toEqual(commands.filter((id: string) => process.platform === 'darwin' || id !== 'rscode.coremlInspector.clearCache').sort());
	expect(state.editors.get(extension.VIEW_TYPE).options).toEqual({ supportsMultipleEditorsPerDocument: true });
	expect(state.trees.has('rscode.coremlInspector.models')).toBe(true);
	// Activation searches nothing.
	expect(state.findCalls).toEqual([]);
	ctx.subscriptions.forEach(item => item.dispose());
});

test('Open in Core ML Inspector opens the representative file of a package or a compiled folder', async () => {
	extension.activate(context(tmp));
	const open = state.commands.get('rscode.coremlInspector.open')!;
	await open(vscode.Uri.file('/w/Models/M.mlpackage'));
	await open(vscode.Uri.file('/w/Models/M.mlmodelc'));
	await open(vscode.Uri.file('/w/Models/M.mlpackage/Data/com.apple.CoreML/model.mlmodel'));
	await open(vscode.Uri.file('/w/readme.md'));
	expect(state.executed.map(call => [call[0], call[1].fsPath, call[2]])).toEqual([
		['vscode.openWith', '/w/Models/M.mlpackage/Manifest.json', extension.VIEW_TYPE],
		['vscode.openWith', '/w/Models/M.mlmodelc/coremldata.bin', extension.VIEW_TYPE],
		['vscode.openWith', '/w/Models/M.mlpackage/Manifest.json', extension.VIEW_TYPE],
	]);
	expect(state.messages).toEqual(['Select a .mlmodel file, a .mlpackage or a .mlmodelc folder.']);
});

test('the editor page has a nonce policy and gets the report; native work is refused in an untrusted workspace', async () => {
	const file = path.join(tmp, 'Relu.mlmodel');
	fs.writeFileSync(file, m.reluModel());
	extension.activate(context(tmp));
	const provider = state.editors.get(extension.VIEW_TYPE).provider;
	const document = provider.openCustomDocument(vscode.Uri.file(file));
	const view = panel();
	state.trusted = false;
	provider.resolveCustomEditor(document, view);
	expect(view.webview.html).toMatch(/script-src 'nonce-[\w-]+'/);
	expect(view.webview.html).not.toContain('unsafe-inline');
	expect(view.webview.options.localResourceRoots.map((uri: any) => path.basename(uri.fsPath))).toEqual(['webview']);
	view.send({ type: 'ready' });
	await settle();
	expect(view.posted[0]).toMatchObject({ type: 'report', report: { name: 'Relu.mlmodel', specificationVersion: 4 } });
	expect(view.posted[0].native.available).toBe(false);
	expect(view.posted[0].native.reason).toContain(process.platform === 'darwin' ? 'trust this workspace' : 'only macOS');
	view.dispose();
});

test('discovery runs three file searches with one exclude, keeps each model once and sorts', async () => {
	state.found.set('**/*.mlmodel', ['/w/A.mlmodel', '/w/P.mlpackage/Data/com.apple.CoreML/model.mlmodel']);
	state.found.set('**/*.mlpackage/Manifest.json', ['/w/P.mlpackage/Manifest.json']);
	state.found.set('**/*.mlmodelc/coremldata.bin', ['/w/C.mlmodelc/coremldata.bin']);
	const { models, limited } = await discover({ findFiles: vscode.workspace.findFiles, excludes: ['**/build/**', '**/Pods/**', '**/build/**', ''] });
	expect(models).toEqual([{ kind: 'mlmodel', root: '/w/A.mlmodel' }, { kind: 'mlmodelc', root: '/w/C.mlmodelc' }, { kind: 'mlpackage', root: '/w/P.mlpackage' }]);
	expect(limited).toBe(false);
	expect(state.findCalls.map(call => call[1])).toEqual(['{**/build/**,**/Pods/**}', '{**/build/**,**/Pods/**}', '{**/build/**,**/Pods/**}']);
	expect(excludeGlob(['**/x/**'])).toBe('**/x/**');
	expect(excludeGlob([])).toBeUndefined();
	const list = [{ name: 'b', root: '/b', size: 10, typeLabel: 'Pipeline', specificationVersion: 4 }, { name: 'a', root: '/a', size: 30, typeLabel: 'ML Program', specificationVersion: 7 }, { name: 'c', root: '/c' }];
	expect(sortModels(list, 'size').map((item: any) => item.name)).toEqual(['a', 'b', 'c']);
	expect(sortModels(list, 'type').map((item: any) => item.name)).toEqual(['a', 'b', 'c']);
	expect(sortModels(list, 'version').map((item: any) => item.name)).toEqual(['a', 'b', 'c']);
	expect(sortModels(list, 'name').map((item: any) => item.name)).toEqual(['a', 'b', 'c']);
});

test('the Core ML Models view searches when shown, sorts as chosen, opens the editor and watches only while shown', async () => {
	const root = path.join(tmp, 'workspace');
	fs.mkdirSync(root, { recursive: true });
	const small = path.join(root, 'Small.mlmodel');
	fs.writeFileSync(small, m.reluModel());
	const pkg = m.writePackage(root, 'Big', m.programModel({ specificationVersion: 7 }));
	state.found.set('**/*.mlmodel', [small, path.join(pkg, 'Data/com.apple.CoreML/model.mlmodel')]);
	state.found.set('**/*.mlpackage/Manifest.json', [path.join(pkg, 'Manifest.json')]);
	state.config['rscode.coremlInspector.exclude'] = ['**/Pods/**'];
	const ctx = context(tmp);
	extension.activate(ctx);
	const tree = state.trees.get('rscode.coremlInspector.models');
	const provider = tree.treeDataProvider;
	expect(tree.description).toBe('By Name');
	const items = await provider.getChildren();
	expect(items.map((item: any) => item.name)).toEqual(['Big.mlpackage', 'Small.mlmodel']);
	expect(state.findCalls.every(call => call[1] === '**/Pods/**')).toBe(true);
	const big = provider.getTreeItem(items[0]);
	expect(big.description).toBe('768 B · ML Program · Spec 7');
	expect(big.command).toMatchObject({ command: 'vscode.openWith', arguments: [{ fsPath: path.join(pkg, 'Manifest.json') }, extension.VIEW_TYPE] });
	expect(provider.getTreeItem(items[1]).description).toBe('106 B · Neural Network · Spec 4');
	state.pick = 'size';
	await state.commands.get('rscode.coremlInspector.sortModels')!();
	expect(state.workspaceState.get('rscode.coremlInspector.sort')).toBe('size');
	expect(tree.description).toBe('By Size');
	expect((await provider.getChildren()).map((item: any) => item.name)).toEqual(['Big.mlpackage', 'Small.mlmodel']);
	const searches = state.findCalls.length;
	await provider.getChildren();
	expect(state.findCalls.length).toBe(searches);
	tree.visibility.fire({ visible: true });
	expect(state.watchers.length).toBe(1);
	tree.visibility.fire({ visible: false });
	expect(state.watchers[0].disposed).toBe(true);
	await state.commands.get('rscode.coremlInspector.refreshModels')!();
	await provider.getChildren();
	expect(state.findCalls.length).toBe(searches + 3);
	state.found.clear();
	await state.commands.get('rscode.coremlInspector.refreshModels')!();
	expect(await provider.getChildren()).toEqual([]);
	expect(tree.message).toContain('No Core ML models');
	ctx.subscriptions.forEach(item => item.dispose());
});
