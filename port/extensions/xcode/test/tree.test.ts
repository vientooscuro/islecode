import { beforeEach, expect, mock, test } from 'bun:test';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';

import { state, reset, vscode } from './vscode-mock';

mock.module('vscode', () => vscode);

const FIXTURE = resolve(import.meta.dir, '../../../fixtures/swift/ios-groups/GroupsApp.xcodeproj');
const env = () => ({ containers: [{ kind: 'project', path: FIXTURE, name: 'GroupsApp' }], running: new Set(), output: { appendLine() {} }, root: '/w' });

beforeEach(reset);

test('registers the view, watches project files and answers from the fixture on disk', async () => {
	const { register } = require('../tree');
	const disposables = register(env());
	expect(disposables.length).toBeGreaterThan(3);
	expect(state.watchers).toEqual(['**/*.xcodeproj/project.pbxproj', '**/*.xcworkspace/contents.xcworkspacedata', '**/*.xcworkspace/xcshareddata/swiftpm/Package.resolved']);
	const { treeDataProvider } = state.treeViews.get('rscode.xcode.project');
	const [root] = await treeDataProvider.getChildren();
	const item = treeDataProvider.getTreeItem(root);
	expect(item.label).toBe('GroupsApp');
	expect(item.collapsibleState).toBe(2);
	const labels = (await treeDataProvider.getChildren(root)).map((child: any) => treeDataProvider.getTreeItem(child).label);
	expect(labels).toEqual(['App', 'Kit', 'Packages', 'Tests', 'Products', 'Targets', 'Package Dependencies']);
	const kit = (await treeDataProvider.getChildren(root))[1];
	for (const group of (await treeDataProvider.getChildren(root)).slice(0, 2)) {
		const folder = treeDataProvider.getTreeItem(group);
		expect(folder.iconPath).toEqual({ id: 'folder' });
		expect(folder.resourceUri.fsPath).toBe(resolve(FIXTURE, '..', folder.label));
		expect(treeDataProvider.getParent(group)).toBe(root);
	}
	const kitFiles = (await treeDataProvider.getChildren(kit)).map((child: any) => treeDataProvider.getTreeItem(child));
	expect(kitFiles.map((i: any) => i.label)).toEqual(['Kit.swift']);
	expect(kitFiles[0].command.command).toBe('vscode.open');
	expect(kitFiles[0].resourceUri.fsPath).toBe(resolve(FIXTURE, '../Kit/Kit.swift'));
});

const file = (relative: string) => vscode.Uri.file(resolve(FIXTURE, '..', relative));

test('the visible tree selects the active file from the editor and custom tabs just once without focus', async () => {
	const disposables = require('../tree').register(env());
	const view = state.treeViews.get('rscode.xcode.project');
	const provider = view.treeDataProvider;
	view.editor = { document: { uri: file('App/Views/ContentView.swift') } };
	await view.editors.fire(view.editor);
	expect(view.reveals).toEqual([]);
	view.visible = true;
	await view.visibility.fire({ visible: true });
	await view.tabs.fire({});
	expect(view.reveals).toHaveLength(1);
	const { item, options } = view.reveals[0];
	expect(options).toEqual({ select: true, focus: false, expand: false });
	expect(provider.getTreeItem(item).label).toBe('ContentView.swift');
	expect(provider.getTreeItem(provider.getParent(item)).label).toBe('Views');
	view.editor = undefined;
	view.groups = [{ activeTab: { input: { viewType: 'rscode.xcstrings', uri: file('Kit/Localizable.xcstrings') } } }];
	await Promise.all([view.tabs.fire({}), view.editors.fire(undefined), view.tabGroups.fire({})]);
	expect(view.reveals).toHaveLength(2);
	expect(provider.getTreeItem(view.reveals[1].item).label).toBe('Localizable.xcstrings');
	view.editor = { document: { uri: file('App/GroupsApp.swift') } };
	view.groups = [{ activeTab: { input: { viewType: 'rscode.storyboard', uri: file('Kit/Main.storyboard') } } }];
	await view.tabGroups.fire({});
	expect(provider.getTreeItem(view.reveals[2].item).label).toBe('Main.storyboard');
	disposables.forEach((d: any) => d.dispose());
	view.groups = [];
	await view.editors.fire(view.editor);
	expect(view.reveals).toHaveLength(3);
});

test('select opened file honors autoReveal and ignores virtual files at matching paths, even when forced', async () => {
	require('../tree').register(env());
	const view = state.treeViews.get('rscode.xcode.project');
	const reveal = state.registered.get('rscode.xcode.revealActiveFile')!;
	view.visible = true;
	state.config['explorer.autoReveal'] = false;
	const uri = file('Kit/Kit.swift');
	view.editor = { document: { uri } };
	await view.editors.fire(view.editor);
	expect(view.reveals).toHaveLength(0);
	view.visible = false;
	await reveal();
	expect(view.reveals).toHaveLength(1);
	view.visible = true;
	state.config['explorer.autoReveal'] = true;
	view.editor = { document: { uri: { ...uri, scheme: 'git' } } };
	await view.editors.fire(view.editor);
	await reveal();
	expect(view.reveals).toHaveLength(1);
});

test('a failed reveal of the previous tab does not cancel the latest selection', async () => {
	require('../tree').register(env());
	const view = state.treeViews.get('rscode.xcode.project');
	view.visible = true;
	const started = Promise.withResolvers<void>();
	const pending = Promise.withResolvers<void>();
	const calls: string[] = [];
	view.reveal = async (item: any) => {
		calls.push(view.treeDataProvider.getTreeItem(item).label);
		if (calls.length === 1) {
			started.resolve();
			return pending.promise;
		}
	};
	view.editor = { document: { uri: file('App/Views/ContentView.swift') } };
	const old = view.editors.fire(view.editor);
	await started.promise;
	view.editor = { document: { uri: file('App/GroupsApp.swift') } };
	const next = view.editors.fire(view.editor);
	await new Promise(resolve => setImmediate(resolve));
	expect(calls).toEqual(['ContentView.swift']);
	pending.reject(new Error('Tree refreshed'));
	await Promise.all([old, next]);
	expect(calls).toEqual(['ContentView.swift', 'GroupsApp.swift']);
});

test('the active file can change or the view close while the project is loading', async () => {
	const project = require('../lib/pbxproj').load(require('node:fs').readFileSync(resolve(FIXTURE, 'project.pbxproj'), 'utf8'), FIXTURE);
	const started = Promise.withResolvers<void>();
	const delayed = Promise.withResolvers<any>();
	let first = true;
	const projects = { get: async () => {
		if (first) {
			first = false;
			started.resolve();
			return delayed.promise;
		}
		return { project };
	} };
	require('../tree').register({ ...env(), projects });
	const view = state.treeViews.get('rscode.xcode.project');
	view.visible = true;
	const reveal = state.registered.get('rscode.xcode.revealActiveFile')!;
	view.editor = { document: { uri: file('App/GroupsApp.swift') } };
	const old = reveal();
	await started.promise;
	view.editor = { document: { uri: file('Kit/Kit.swift') } };
	await view.editors.fire(view.editor);
	delayed.resolve({ project });
	await old;
	expect(view.reveals.map(({ item }: any) => view.treeDataProvider.getTreeItem(item).label)).toEqual(['Kit.swift']);
	view.editor = { document: { uri: file('App/GroupsApp.swift') } };
	const pending = view.editors.fire(view.editor);
	view.visible = false;
	await view.visibility.fire({ visible: false });
	await pending;
	expect(view.reveals).toHaveLength(1);
});

test('commands: Reveal in Finder goes to the workbench, Open in Xcode asks for trust first', async () => {
	const { register } = require('../tree');
	register(env());
	await state.registered.get('rscode.xcode.revealInFinder')!({ fsPath: '/w/App/A.swift' });
	expect(state.executed).toContain('revealFileInOS');
	state.trusted = false;
	await state.registered.get('rscode.xcode.openFileInXcode')!({ fsPath: '/w/App/A.swift' });
	expect(state.messages.join()).toContain('Trust this workspace');
});

test('a path that is not absolute reaches neither Finder nor a process', async () => {
	const { register } = require('../tree');
	register(env());
	await state.registered.get('rscode.xcode.revealInFinder')!({ fsPath: '-a' });
	await state.registered.get('rscode.xcode.openFileInXcode')!({ fsPath: '--help' });
	await state.registered.get('rscode.xcode.openFileInXcode')!({ fsPath: 'rel/x' });
	expect(state.executed).not.toContain('revealFileInOS');
	expect(state.messages).toEqual([]);
});

test('every view and menu entry of the tree is gated on the active key and declared', () => {
	const manifest = require('../package.json');
	const view = manifest.contributes.views.explorer.find((entry: any) => entry.id === 'rscode.xcode.project');
	expect(view.when).toContain('rscode.xcode.active');
	const declared = new Set(manifest.contributes.commands.map((c: any) => c.command));
	for (const entry of manifest.contributes.menus['view/item/context']) expect(declared.has(entry.command)).toBe(true);
});

test('the bundle uses its dedicated editor command and keeps its file icon and resource', () => {
	const { register } = require('../tree');
	register(env());
	const { treeDataProvider } = state.treeViews.get('rscode.xcode.project');
	for (const [name, command] of [['UI.xcassets', 'rscode.xcodeCatalogs.openCatalog'], ['Shop.xcdatamodeld', 'rscode.xcodeCoreData.openModel'], ['Item.xcdatamodel', 'rscode.xcodeCoreData.openModel']]) {
		const path = `/w/Kit/${name}`;
		const row = treeDataProvider.getTreeItem({ type: 'entry', project: { path: FIXTURE }, root: 'kit', dir: path, rel: name, excluded: [] });
		expect(row.command.command).toBe(command);
		expect(row.resourceUri.fsPath).toBe(path);
		expect(row.command.arguments[0].fsPath).toBe(path);
	}
});

test('expanding a local package opens its manifest and nested Swift sources alongside linked products', async () => {
	const disposables = require('../tree').register(env());
	try {
		const { treeDataProvider: tree } = state.treeViews.get('rscode.xcode.project');
		const [root] = await tree.getChildren();
		const group = (await tree.getChildren(root)).at(-1);
		const [pkg] = await tree.getChildren(group);
		const entries = await tree.getChildren(pkg);
		const item = (element: any) => tree.getTreeItem(element);
		expect(entries.map((entry: any) => item(entry).label)).toEqual(['Sources', 'Package.swift', 'Helpers']);
		const [sources, manifest, product] = entries;
		expect(item(product).contextValue).toBe('product');
		expect(item(manifest).command.arguments[0].fsPath).toBe(resolve(FIXTURE, '../Packages/Helpers/Package.swift'));
		const [module] = await tree.getChildren(sources);
		const [swift] = await tree.getChildren(module);
		expect(tree.getParent(swift)).toBe(module);
		expect(item(swift).contextValue).toBe('packageFile');
		expect(item(swift).command.command).toBe('vscode.open');
		expect(item(swift).command.arguments[0].fsPath).toBe(resolve(FIXTURE, '../Packages/Helpers/Sources/Helpers/Helpers.swift'));
	} finally {
		for (const disposable of disposables) disposable.dispose();
	}
});

test('a transitive pin expands on demand, hides checkout metadata and opens only matching sources', async () => {
	const root = await mkdtemp(resolve(tmpdir(), 'spm-tree-'));
	const source = resolve(root, 'SourcePackages');
	const checkout = resolve(source, 'checkouts/Kit');
	const disposables = require('../tree').register(env());
	try {
		state.config['sweetpad.build.derivedDataPath'] = root;
		const { treeDataProvider: tree } = state.treeViews.get('rscode.xcode.project');
		const pkg = { id: 'pin:kit', identity: 'kit', name: 'Kit', kind: 'resolved', location: 'https://example.org/Kit', revision: 'abcdef123', version: '1.0', products: [] };
		const [row] = await tree.getChildren({ type: 'packages', owner: '/w/App.xcworkspace', packages: [pkg] });
		expect(tree.getTreeItem(row).collapsibleState).toBe(1);
		expect((await tree.getChildren(row))[0].type).toBe('message');
		await mkdir(resolve(checkout, '.git'), { recursive: true });
		await symlink(root, resolve(checkout, 'external'));
		await writeFile(resolve(checkout, 'Kit.swift'), '');
		const dependency = { packageRef: { identity: 'kit' }, subpath: 'Kit', state: { checkoutState: { revision: pkg.revision } } };
		await writeFile(resolve(source, 'workspace-state.json'), JSON.stringify({ object: { dependencies: [dependency] } }));
		const entries = await tree.getChildren(row);
		expect(entries).toHaveLength(1);
		expect(tree.getTreeItem(entries[0]).command.arguments[0].fsPath).toBe(resolve(checkout, 'Kit.swift'));
		state.trusted = false;
		expect((await tree.getChildren(row))[0].type).toBe('message');
	} finally {
		for (const disposable of disposables) disposable.dispose();
		await rm(root, { recursive: true, force: true });
	}
});
