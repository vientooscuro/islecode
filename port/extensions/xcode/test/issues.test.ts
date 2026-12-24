import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { reset, state, vscode } from './vscode-mock';

mock.module('vscode', () => vscode);
const { register } = require('../reports');
const owner = 'rscode.xcode.issueCounts';
let env: any, dir: string, root: string, source: string;
let disposables: any[], changes: any;
let diagnostics: any[];
const restored: (() => void)[] = [];
function replace(object: any, key: string, value: any) {
	const before = object[key];
	object[key] = value;
	restored.push(() => before === undefined ? delete object[key] : object[key] = before);
}
const tree = () => state.treeViews.get('rscode.xcode.issues').treeDataProvider;
const roots = () => tree().getChildren();
const children = (item: any) => tree().getChildren(item);
const rows = (group: any) => children(group).flatMap((item: any) => item.children ?? [item]);
const click = (item: any) => state.registered.get(item.command.command)!(...item.command.arguments);
const counts = () => state.contextKeys.get(owner);
const marker = (message: string, severity: number, line: number, source = 'Swift') =>
	({ severity, message, source, range: { start: { line, character: 2 } } });

beforeEach(() => {
	reset();
	dir = realpathSync(mkdtempSync(join(tmpdir(), 'xcode-issues-')));
	root = join(dir, 'App');
	mkdirSync(root);
	source = join(root, 'File.swift');
	writeFileSync(source, 'func demo() {}\n');
	state.folders = [{ uri: vscode.Uri.file(root) }];
	const container = { path: join(root, 'App.xcodeproj'), name: 'App' };
	env = { context: { extensionUri: vscode.Uri.file('/ext') }, containers: [container], container, running: new Set() };
	diagnostics = [];
	changes = new (vscode as any).EventEmitter();
	replace(vscode.languages, 'getDiagnostics', () => diagnostics);
	replace(vscode.languages, 'onDidChangeDiagnostics', changes.event);
});
afterEach(() => {
	for (const d of disposables ?? []) d.dispose();
	disposables = [];
	restored.reverse().forEach(fn => fn());
	restored.length = 0;
	rmSync(dir, { recursive: true, force: true });
});

test('duplicate markers from different owners are deduplicated and distinct messages at the same location survive', async () => {
	diagnostics = [
		[vscode.Uri.file(source), [marker('missing', 0, 4), marker('missing.', 0, 4), marker('unused', 1, 0),
			marker('old build', 1, 3, 'SweetPad'), marker('editor copy', 0, 7, 'Xcode Build'), marker('info', 2, 1)]],
		[vscode.Uri.file(root + '-other/File.swift'), [marker('outside', 0, 0)]],
		[{ scheme: 'untitled', fsPath: source }, [marker('unrelated', 0, 0)]],
	];
	disposables = register(env);
	expect(counts()).toEqual({ errors: 2, warnings: 2 });
	const run = env.reports.start({ action: 'build' });
	run.line(`${source}:5:3: error: missing (in target 'Kit' from project 'App')`);
	run.finish({ code: 1 });
	expect(counts()).toEqual({ errors: 2, warnings: 1 });
	expect(roots().map((group: any) => group.item.label)).toEqual(['App › Kit', 'App']);
	expect(roots().map((group: any) => group.item.description)).toEqual(['1 Error', '1 Error, 1 Warning']);
	expect(rows(roots()[1]).map((child: any) => child.item.label)).toEqual(['missing.', 'unused']);
	const before = state.executed.length;
	state.pick = (items: any[]) => items.find(i => i.label === 'Errors Only');
	await state.registered.get('rscode.xcode.filterIssues')!();
	expect(roots()[0].item.label).toBe('Errors Only');
	expect(rows(roots()[2]).map((child: any) => child.item.label)).toEqual(['missing.']);
	expect(state.executed).toHaveLength(before);
	const changed = Promise.withResolvers<void>();
	tree().onDidChangeTreeData(() => changed.resolve());
	diagnostics = [];
	changes.fire();
	await changed.promise;
	expect(counts()).toEqual({ errors: 1, warnings: 0 });
	env.container = undefined;
	env.containers = [];
	env.refreshReports();
	expect(counts()).toBeUndefined();
});

test('checked diagnostics reach the editor, clicks preserve coordinates and recheck a replaced symlink', async () => {
	const published = Promise.withResolvers<any>();
	const clear = mock(() => {});
	replace(vscode.languages, 'createDiagnosticCollection', () => ({ set: (uri: any, items: any[]) => published.resolve({ uri, items }), clear }));
	const show = mock(async () => {});
	replace(vscode.window, 'showTextDocument', show);
	disposables = register(env);
	const run = env.reports.start({ action: 'run' });
	run.line(`${source}:1:6: error: missing name`);
	run.finish({ code: 1 });
	const { uri, items } = await published.promise;
	expect(uri.fsPath).toBe(source);
	expect(items).toMatchObject([{ message: 'missing name', source: 'Xcode Build', severity: 0, range: { startLine: 0, startCharacter: 5 } }]);
	const item = rows(roots()[0])[0].item;
	expect(item.description).toBe('1:6');
	expect(item.tooltip).toBe('missing name · File.swift:1:6');
	expect(JSON.stringify(item)).not.toContain(root);
	await click(item);
	expect(show).toHaveBeenCalledWith(expect.objectContaining({ fsPath: source }), { selection: new vscode.Range(0, 5, 0, 5) });
	rmSync(source);
	writeFileSync(join(dir, 'Outside.swift'), 'outside');
	symlinkSync(join(dir, 'Outside.swift'), source);
	await click(item);
	expect(show).toHaveBeenCalledTimes(1);
	expect(state.messages.at(-1)).toContain('no longer available');
	const next = env.reports.start({ action: 'test' });
	expect(clear).toHaveBeenCalled();
	await click(item);
	expect(show).toHaveBeenCalledTimes(1);
	expect(counts()).toEqual({ errors: 0, warnings: 0 });
	next.finish({ code: 0 });
});

test('a late issue from an older run cannot replace a new build or restore cleared editor diagnostics', async () => {
	replace(vscode.languages, 'getDiagnostics', undefined);
	replace(vscode.languages, 'onDidChangeDiagnostics', undefined);
	disposables = register(env);
	const first = env.reports.start({ action: 'build' });
	first.line(`${source}:1:1: error: stale`);
	env.refreshReports();
	const second = env.reports.start({ action: 'clean' });
	first.line('error: late');
	first.finish({ code: 1 });
	second.finish({ code: 0 });
	await new Promise(resolve => setImmediate(resolve));
	expect(counts()).toEqual({ errors: 0, warnings: 0 });
	expect(state.diagnostics).toEqual([]);
	expect(roots()[0].item.label).toBe('No Issues');
	expect(roots()[1].item.command.command).toBe('rscode.xcode.build');
});

test('the navigator checks a pending click against the current build without discarding an ordinary refresh', async () => {
	disposables = register(env);
	const first = env.reports.start({ action: 'build' });
	first.line(`${source}:1:1: error: previous`);
	first.finish({ code: 1 });
	const pending = click(rows(roots()[0])[0].item);
	const second = env.reports.start({ action: 'build' });
	await pending;
	expect(state.opened).toEqual([]);
	second.line(`${source}:1:4: error: current`);
	second.finish({ code: 1 });
	const fresh = click(rows(roots()[0])[0].item);
	env.refreshReports();
	await fresh;
	expect(state.opened).toEqual([source]);
	expect(state.messages).toHaveLength(0);
});

test('a shared source has one issue per target and a single editor marker in either filter', async () => {
	diagnostics = [[vscode.Uri.file(source), [marker('missing', 0, 0)]]];
	const posted = Promise.withResolvers<any>();
	replace(vscode.languages, 'createDiagnosticCollection', () => ({ set: (_: any, list: any) => posted.resolve(list), clear() {} }));
	disposables = register(env);
	const run = env.reports.start({ action: 'build' });
	for (const target of ['Kit', 'Kit', 'UI']) run.line(`${source}:1:3: error: missing (in target '${target}' from project 'App')`);
	run.finish({ code: 1 });
	expect(roots().map((item: any) => item.item.label)).toEqual(['App › Kit', 'App › UI']);
	expect(await posted.promise).toHaveLength(1);
	for (const [label, size] of [['Editor Issues', 1], ['Build Issues', 2]]) {
		state.pick = (items: any[]) => items.find(i => i.label === label);
		await state.registered.get('rscode.xcode.filterIssues')!();
		expect(roots().flatMap((item: any) => rows(item))).toHaveLength(size);
	}
});

test('an empty report excludes stale SweetPad markers but retains incoming editor diagnostics', () => {
	diagnostics = [[vscode.Uri.file(source), [marker('stale', 0, 0, 'sweetpad')]]];
	disposables = register(env);
	env.reports.start({ action: 'run' }).finish({ code: 1 });
	diagnostics[0][1].push(marker('new warning', 1, 0, 'SweetPad'));
	env.refreshReports();
	expect(counts()).toEqual({ errors: 0, warnings: 1 });
	expect(rows(roots()[0])[0].item.label).toBe('new warning');
});

test('issues sit under their file and files of one name are told apart by their folder', () => {
	const file = (...parts: string[]) => {
		mkdirSync(join(root, ...parts.slice(0, -1)), { recursive: true });
		writeFileSync(join(root, ...parts), '');
		return vscode.Uri.file(join(root, ...parts));
	};
	diagnostics = [
		[file('App', 'sv.lproj', 'Localizable.strings'), [marker('first', 1, 1), marker('second', 1, 4)]],
		[file('App', 'uk.lproj', 'Localizable.strings'), [marker('third', 1, 2)]],
		[file('Kit', 'uk.lproj', 'Localizable.strings'), [marker('fourth', 1, 2)]],
		[vscode.Uri.file(source), [marker('late', 1, 0), marker('broken', 0, 8)]],
	];
	disposables = register(env);
	env.reports.start({ action: 'build' }).line("error: no source (in target 'App' from project 'App')");
	env.refreshReports();
	const [group] = roots();
	expect(group.item.description).toBe('2 Errors, 5 Warnings');
	const files = children(group);
	expect(files.map((item: any) => [item.item.label, item.item.description])).toEqual([
		['no source', ''],
		['File.swift', '1 Error, 1 Warning'],
		['Localizable.strings', 'App/sv.lproj · 2 Warnings'],
		['Localizable.strings', 'App/uk.lproj · 1 Warning'],
		['Localizable.strings', 'Kit/uk.lproj · 1 Warning'],
	]);
	expect(children(files[1]).map((item: any) => item.item.label)).toEqual(['broken', 'late']);
	expect(new Set(files.map((item: any) => item.item.id)).size).toBe(5);
	expect(JSON.stringify(files)).not.toContain(root);
});
