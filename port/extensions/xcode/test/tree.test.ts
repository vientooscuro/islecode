import { beforeEach, expect, mock, test } from 'bun:test';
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
	expect(state.watchers).toEqual(['**/*.xcodeproj/project.pbxproj', '**/*.xcworkspace/contents.xcworkspacedata']);
	const { treeDataProvider } = state.treeViews.get('rscode.xcode.project');
	const [root] = await treeDataProvider.getChildren();
	const item = treeDataProvider.getTreeItem(root);
	expect(item.label).toBe('GroupsApp');
	expect(item.collapsibleState).toBe(2);
	const labels = (await treeDataProvider.getChildren(root)).map((child: any) => treeDataProvider.getTreeItem(child).label);
	expect(labels).toEqual(['App', 'Kit', 'Packages', 'Tests', 'Products', 'Targets', 'Package Dependencies']);
	const kit = (await treeDataProvider.getChildren(root))[1];
	const kitFiles = (await treeDataProvider.getChildren(kit)).map((child: any) => treeDataProvider.getTreeItem(child));
	expect(kitFiles.map((i: any) => i.label)).toEqual(['Kit.swift']);
	expect(kitFiles[0].command.command).toBe('vscode.open');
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
