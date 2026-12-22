import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { vscode, reset, state } from '../../xcode/test/vscode-mock';
mock.module('vscode', () => ({ ...vscode, Uri: Object.assign(class {}, vscode.Uri) }));
const { PreviewPanel } = require('../panel');
const { PreviewSession } = require('../lib/session');
const { create } = require('../../xcode/api');

const file = (base: string) => ({ uri: vscode.Uri.file('/w/' + base), getText: () => base === 'Card.swift' ? '#Preview {}\n#Preview {}' : '', languageId: 'swift' });
const document = file('Card.swift');
const context = { extensionPath: '/e', extensionUri: vscode.Uri.file('/e'), globalStorageUri: vscode.Uri.file('/s') };
const window: any = vscode.window;
const workspace: any = vscode.workspace;
let panel: any, start: any, refresh: any, show: any, createPanel: any;
let editor: any, save: any;
const ready = function (this: any) {
	this.state = 'ready';
	this.catalog = ['one', 'two'].map((id, index) => ({ id, name: id, fileID: 'App/Card.swift', line: index + 1 }));
	this.lastShow = undefined;
	this.emit('catalog');
};

beforeEach(() => {
	reset();
	const original = window.createWebviewPanel;
	createPanel = spyOn(window, 'createWebviewPanel').mockImplementation((...args: any[]) => {
		const web = original(...args);
		web.visible = true;
		web.onDidChangeViewState = (fn: any) => { web.visibility = fn; return { dispose() {} }; };
		web.dispose = () => web.disposeHandlers.forEach((fn: any) => fn());
		return web;
	});
	window.onDidChangeActiveTextEditor = (fn: any) => { editor = fn; return { dispose() {} }; };
	workspace.onDidSaveTextDocument = (fn: any) => { save = fn; return { dispose() {} }; };
	start = spyOn(PreviewSession.prototype, 'start').mockImplementation(ready);
	refresh = spyOn(PreviewSession.prototype, 'refresh').mockImplementation(function (this: any) { ready.call(this); this.emit('refreshed'); });
	show = spyOn(PreviewSession.prototype, 'show');
	panel = new PreviewPanel(context, create({}));
});

afterEach(async () => {
	await panel.stop();
	delete window.onDidChangeActiveTextEditor;
	delete workspace.onDidSaveTextDocument;
	for (const spy of [start, refresh, show, createPanel]) spy.mockRestore();
});

test('a lens, save, empty file and return show one preview apiece and ignore late frames', async () => {
	expect(await panel.show({ document, line: 1 })).toEqual({ line: 2, count: 2 });
	expect(show.mock.calls.map(([item]: any[]) => item.id)).toEqual(['two']);
	await panel.refresh();
	expect(show).toHaveBeenCalledTimes(2);
	const web = state.panels[0];
	editor({ document: file('Empty.swift') });
	expect(panel.session.paused).toBe(true);
	expect(panel.selected).toBeUndefined();
	panel.session.emit('frame', { image: Buffer.alloc(1) });
	expect(web.posted.at(-1).type).toBe('clear');
	editor({ document });
	expect(panel.session.paused).toBe(false);
	expect(show).toHaveBeenCalledTimes(3);
});

test('hidden saves coalesce on reveal, while a crashed host restarts for the next selection', async () => {
	await panel.show({ document });
	const web = state.panels[0];
	web.visible = false;
	web.visibility();
	save(document);
	save(document);
	await Bun.sleep(540);
	expect(refresh).not.toHaveBeenCalled();
	web.visible = true;
	await web.visibility();
	expect(refresh).toHaveBeenCalledTimes(1);
	expect(panel.session.paused).toBe(false);
	panel.session.state = 'crashed';
	panel.session.emit('crashed', { message: 'Oops' });
	await web.receive({ type: 'select', id: 'unknown' });
	expect(panel.selected).toBe('one');
	await web.receive({ type: 'select', id: 'two' });
	expect(refresh).toHaveBeenCalledTimes(2);
	expect(show.mock.calls.at(-1)[0].id).toBe('two');
	expect(panel.error).toBeUndefined();
});

test('a cancelled picker releases the session and allows a new attempt', async () => {
	start.mockRejectedValueOnce(new Error('Cancelled'));
	await panel.show({ document });
	expect(panel.session).toBeUndefined();
	await panel.refresh();
	expect(start).toHaveBeenCalledTimes(2);
	expect(panel.selected).toBe('one');
});

test('a package file in another product does not reuse a preview with the same file name', async () => {
	await panel.show({ document });
	expect(panel.session.previewFile).toBe(document.uri.fsPath);
	panel.session.selection = { includesFile: (file: string) => file === document.uri.fsPath };
	const other = { ...document, uri: vscode.Uri.file('/w/Other/Card.swift') };
	editor({ document: other });
	expect(panel.selected).toBeUndefined();
	await panel.show({ document: other });
	expect(start).toHaveBeenCalledTimes(2);
	expect(panel.session.previewFile).toBe(other.uri.fsPath);
});

test('a save while choosing a simulator does not reopen a cancelled picker', async () => {
	const started = Promise.withResolvers<void>();
	const cancel = Promise.withResolvers<void>();
	start.mockImplementationOnce(() => { started.resolve(); return cancel.promise; });
	const opening = panel.show({ document });
	await started.promise;
	save(document);
	cancel.reject(new Error('Cancelled'));
	await opening;
	await Bun.sleep(540);
	expect(start).toHaveBeenCalledTimes(1);
});

test('extension deactivation waits for the preview to close', async () => {
	const extension = require('../extension');
	const platform = process.platform;
	const api = create({});
	const xcode = spyOn(vscode.extensions, 'getExtension').mockReturnValue({ activate: () => api });
	const closed = Promise.withResolvers<void>();
	const stop = spyOn(PreviewSession.prototype, 'stop').mockReturnValue(closed.promise);
	const languages: any = vscode.languages;
	languages.registerCodeLensProvider = () => ({ dispose() {} });
	try {
		Object.defineProperty(process, 'platform', { value: 'darwin' });
		await extension.activate({ ...context, subscriptions: [] });
		Object.defineProperty(window, 'activeTextEditor', { value: { document }, configurable: true });
		await state.registered.get('rscode.xcodePreviews.show')!();
		let finished = false;
		const disposing = Promise.resolve(extension.deactivate()).then(() => { finished = true; });
		await Promise.resolve();
		expect(stop).toHaveBeenCalledTimes(1);
		expect(finished).toBe(false);
		closed.resolve();
		await disposing;
		expect(finished).toBe(true);
	} finally {
		Object.defineProperty(process, 'platform', { value: platform });
		closed.resolve();
		delete window.activeTextEditor;
		delete languages.registerCodeLensProvider;
		stop.mockRestore();
		xcode.mockRestore();
	}
});

test('only existing workspace source files become links, checked again before opening', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'rsp-source-'));
	const workspace = join(dir, 'workspace');
	const source = join(workspace, 'Card.swift');
	const outside = join(dir, 'Other.swift');
	mkdirSync(workspace);
	writeFileSync(source, '');
	writeFileSync(outside, '');
	writeFileSync(join(workspace, 'README.md'), '');
	symlinkSync(outside, join(workspace, 'Other.swift'));
	state.folders = [workspace];
	try {
		expect(await panel.findFile(source)).toBe(source);
		for (const path of [outside, join(workspace, 'Missing.swift'), join(workspace, 'Other.swift'), join(workspace, 'README.md')]) {
			expect(await panel.findFile(path)).toBeUndefined();
		}
		panel.error = { location: { file: source, line: 1 } };
		rmSync(source);
		symlinkSync(outside, source);
		await panel.onPageMessage({ type: 'openError' });
		expect(state.opened).toEqual([]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
