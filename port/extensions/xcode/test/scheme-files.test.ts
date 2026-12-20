import { expect, mock, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { workCopy } from './helpers';
import { reset, state, vscode } from './vscode-mock';

mock.module('vscode', () => vscode);

test('Manage Schemes keeps build and test membership independent and deletes only on confirmation', async () => {
	reset();
	const root = realpathSync(mkdtempSync(join(tmpdir(), 'xc-scheme-')));
	try {
		const project = { path: join(root, 'App.xcodeproj'), name: 'App', targets: [{ isa: 'PBXNativeTarget', name: 'Logic', id: 'TEST', productType: 'com.apple.product-type.bundle.unit-test' }] };
		const dir = join(project.path, 'xcshareddata/xcschemes');
		mkdirSync(dir, { recursive: true });
		const file = join(dir, 'Shared.xcscheme');
		const scheme = require('../lib/xcscheme');
		const target = { id: 'TEST', name: 'Logic', product: 'Logic.xctest' };
		const original = scheme.create({ container: 'App.xcodeproj', targets: [target], testTargets: [target], arguments: [{ argument: '-disabled', enabled: false }] });
		state.folders = [root];
		require('../schemes-commands').register({});
		const manage = async (action: string) => {
			state.pick = (items: any[], options: any) => options.canPickMany ? [] : items.find(item => item.run === action) ?? items[0];
			await state.registered.get('rscode.xcode.manageSchemes')!({ project });
		};
		for (const action of ['tests', 'build']) {
			writeFileSync(file, original);
			await manage(action);
			const result = scheme.read(readFileSync(file, 'utf8'));
			expect(result.buildTargets).toHaveLength(action === 'build' ? 0 : 1);
			expect(result.testTargets).toHaveLength(action === 'tests' ? 0 : 1);
		}
		writeFileSync(file, original);
		state.input = (options: any) => options.value;
		await manage('args');
		expect(readFileSync(file, 'utf8')).toBe(original);
		await manage('delete');
		expect(existsSync(file)).toBe(true);
		state.answer = () => 'Delete Scheme';
		await manage('delete');
		expect(existsSync(file)).toBe(false);
	} finally {
		rmSync(root, { recursive: true, force: true });
		reset();
	}
});

test('scheme files that are links, or sit behind a link, are not listed', async () => {
	const { schemeFiles } = require('../targets');
	const root = realpathSync(mkdtempSync(join(tmpdir(), 'xc-sch-')));
	try {
		const outside = join(root, 'outside');
		mkdirSync(outside);
		writeFileSync(`${outside}/Evil.xcscheme`, '<Scheme/>');
		const project = join(root, 'App.xcodeproj');
		mkdirSync(`${project}/xcshareddata/xcschemes`, { recursive: true });
		writeFileSync(`${project}/xcshareddata/xcschemes/Good.xcscheme`, '<Scheme/>');
		symlinkSync(`${outside}/Evil.xcscheme`, `${project}/xcshareddata/xcschemes/Link.xcscheme`);
		mkdirSync(`${project}/xcuserdata`);
		symlinkSync(outside, `${project}/xcuserdata/me.xcuserdatad`);
		const other = join(root, 'Other.xcodeproj');
		mkdirSync(other);
		symlinkSync(outside, `${other}/xcshareddata`);
		const names = async (path: string) => (await schemeFiles({ path })).map((item: any) => item.path.replace(`${root}/`, ''));
		expect(await names(project)).toEqual(['App.xcodeproj/xcshareddata/xcschemes/Good.xcscheme']);
		expect(await names(other)).toEqual([]);
		symlinkSync(project, `${root}/Alias.xcodeproj`);
		expect(await names(`${root}/Alias.xcodeproj`)).toEqual([]);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test('New Target and Delete Target update the project, scheme and sources with one Undo per command', async () => {
	reset();
	const w = workCopy({ plain: true });
	try {
		const env = {};
		state.folders = [w.dir];
		require('../targets').register(env);
		const command = (id: string, arg: any) => state.registered.get(`rscode.xcode.${id}`)!(arg);
		const undo = () => require('../project-edit').undoLast(env);
		const original = w.text();
		const scheme = join(w.xcodeproj, 'xcshareddata/xcschemes/GroupsApp.xcscheme');
		const before = readFileSync(scheme, 'utf8');
		const source = join(w.dir, 'ExtraTests', 'ExtraTests.swift');
		const create = () => command('newTarget', { project: w.model() });
		state.pick = (items: any[]) => items.find(item => item.id === 'unitTestXCTest' || item.host === 'GroupsApp');
		state.input = () => 'ExtraTests';
		await create();
		const added = w.text();
		expect(added).toContain('ExtraTests');
		expect(readFileSync(scheme, 'utf8')).toContain('ExtraTests.xctest');
		expect(readFileSync(source, 'utf8')).toContain('import XCTest');
		await undo();
		expect(w.text()).toBe(original);
		expect(readFileSync(scheme, 'utf8')).toBe(before);
		expect(existsSync(source)).toBe(false);
		writeFileSync(source, 'Do not overwrite');
		await create();
		expect(readFileSync(source, 'utf8')).toBe('Do not overwrite');
		expect(w.text()).toBe(original);
		rmSync(source);
		await create();
		const project = w.model();
		state.answer = (kind: string) => kind === 'warning' ? 'Delete Target' : undefined;
		state.pick = () => [];
		await command('deleteTarget', { type: 'target', project, target: project.targets.find((item: any) => item.name === 'ExtraTests') });
		expect(w.text()).toBe(original);
		expect(readFileSync(scheme, 'utf8')).toBe(before);
		expect(state.deleted).toEqual([]);
		expect(existsSync(source)).toBe(true);
		await undo();
		expect(w.text()).toBe(added);
		expect(readFileSync(scheme, 'utf8')).toContain('ExtraTests.xctest');
	} finally {
		rmSync(w.dir, { recursive: true, force: true });
		reset();
	}
});

test('changing visibility never copies a dirty scheme', async () => {
	reset();
	const w = workCopy({ plain: true });
	try {
		state.folders = [w.dir];
		const project = w.model();
		const file = join(w.xcodeproj, 'xcshareddata/xcschemes/GroupsApp.xcscheme');
		const { schemeFiles } = require('../targets');
		require('../schemes-commands').register({});
		const before = await schemeFiles(project);
		state.pick = (items: any[]) => items.find(item => item.run === 'move' || item.label === 'GroupsApp');
		(vscode.workspace as any).textDocuments = [{ uri: vscode.Uri.file(file), isDirty: true }];
		await expect(state.registered.get('rscode.xcode.manageSchemes')!({ project })).rejects.toThrow('unsaved changes');
		expect(await schemeFiles(project)).toEqual(before);
	} finally {
		(vscode.workspace as any).textDocuments = [];
		rmSync(w.dir, { recursive: true, force: true });
		reset();
	}
});

test('Delete Target with Trash requires files back on disk before Undo', async () => {
	reset();
	const w = workCopy({ plain: true });
	try {
		const env = {};
		state.folders = [w.dir];
		require('../targets').register(env);
		state.pick = (items: any[]) => items.find(item => item.id === 'unitTestXCTest' || item.host === 'GroupsApp');
		state.input = () => 'ExtraTests';
		await state.registered.get('rscode.xcode.newTarget')!({ project: w.model() });
		const project = w.model();
		const before = w.text();
		const source = join(w.dir, 'ExtraTests', 'ExtraTests.swift');
		const code = readFileSync(source, 'utf8');
		state.pick = (items: any[]) => items;
		state.answer = (kind: string) => kind === 'warning' ? 'Delete Target' : undefined;
		await state.registered.get('rscode.xcode.deleteTarget')!({ type: 'target', project, target: project.targets.find((item: any) => item.name === 'ExtraTests') });
		expect(state.deleted).toHaveLength(1);
		const after = w.text();
		expect(existsSync(source)).toBe(false);
		await require('../project-edit').undoLast(env);
		expect(w.text()).toBe(after);
		expect(state.messages.at(-1)).toContain('Trash');
		w.write('ExtraTests/ExtraTests.swift', code);
		await require('../project-edit').undoLast(env);
		expect(w.text()).toBe(before);
	} finally {
		rmSync(w.dir, { recursive: true, force: true });
		reset();
	}
});
