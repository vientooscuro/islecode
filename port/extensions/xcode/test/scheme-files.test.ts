import { expect, mock, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';

import { workCopy } from './helpers';
import { reset, state, vscode } from './vscode-mock';

mock.module('vscode', () => vscode);

const sheet = () => state.panels.at(-1)!;
const loaded = () => sheet().posted.findLast((message: any) => message.type === 'load') as any;
const rowOf = (name: string) => loaded().rows.findIndex((row: any) => row.name === name);
const user = `${userInfo().username}.xcuserdatad`;

/** A window with one project; the command under test sees it as the selected container. */
async function withProject(run: (w: ReturnType<typeof workCopy>, env: any) => Promise<void>) {
	reset();
	const w = workCopy({ plain: true });
	try {
		const container = { kind: 'project', path: w.xcodeproj, name: 'GroupsApp' };
		const env = { container, containers: [container], root: w.dir, context: { workspaceState: { get: () => undefined, update: async () => {} } }, output: { appendLine() {} } };
		state.folders = [w.dir];
		require('../schemes-commands').register(env);
		await run(w, env);
	} finally {
		for (const panel of state.panels) for (const dispose of panel.disposeHandlers) dispose();
		(vscode.workspace as any).textDocuments = [];
		rmSync(w.dir, { recursive: true, force: true });
		reset();
	}
}

test('Manage Schemes hides, shares, copies and makes schemes, and deletes only on confirmation', () => withProject(async w => {
	const shared = join(w.xcodeproj, 'xcshareddata/xcschemes');
	const own = join(w.xcodeproj, 'xcuserdata', user, 'xcschemes');
	const original = readFileSync(join(shared, 'GroupsApp.xcscheme'), 'utf8');
	await state.registered.get('rscode.xcode.manageSchemes')!();
	await sheet().receive({ type: 'ready' });
	expect(loaded().rows).toContainEqual({ name: 'GroupsApp', container: 'GroupsApp project', shared: true, shown: true, fixed: false });
	expect(JSON.stringify(sheet().posted)).not.toContain(w.dir);

	await sheet().receive({ type: 'show', row: rowOf('GroupsApp'), value: false });
	const management = () => readFileSync(join(own, 'xcschememanagement.plist'), 'utf8');
	expect(management()).toMatch(/<key>GroupsApp\.xcscheme_\^#shared#\^_<\/key>\s*<dict>\s*<key>isShown<\/key>\s*<false\/>/);
	expect(loaded().rows[rowOf('GroupsApp')].shown).toBe(false);

	await sheet().receive({ type: 'share', row: rowOf('GroupsApp'), value: false });
	expect(existsSync(join(shared, 'GroupsApp.xcscheme'))).toBe(false);
	expect(readFileSync(join(own, 'GroupsApp.xcscheme'), 'utf8')).toBe(original);
	expect(management()).toContain('<key>GroupsApp.xcscheme</key>');
	expect(loaded().rows[rowOf('GroupsApp')]).toMatchObject({ shown: false, shared: false });
	await sheet().receive({ type: 'show', row: rowOf('GroupsApp'), value: true });
	expect(management()).not.toContain('isShown');

	await sheet().receive({ type: 'duplicate', row: rowOf('GroupsApp') });
	expect(loaded().select).toBe('Copy of GroupsApp');
	expect(readFileSync(join(own, 'Copy of GroupsApp.xcscheme'), 'utf8')).toBe(original);

	const target = loaded().targets.findIndex((item: any) => item.name === 'GroupsKit');
	await sheet().receive({ type: 'create', target, name: '../Escape', shared: true });
	expect(sheet().posted.at(-1)).toMatchObject({ type: 'error', text: expect.stringContaining('Use letters') });
	await sheet().receive({ type: 'create', target, name: 'Kit', shared: true });
	expect(require('../lib/xcscheme').read(readFileSync(join(shared, 'Kit.xcscheme'), 'utf8')).buildTargets).toMatchObject([{ name: 'GroupsKit' }]);

	const file = join(own, 'Copy of GroupsApp.xcscheme');
	await sheet().receive({ type: 'delete', row: rowOf('Copy of GroupsApp') });
	expect(existsSync(file)).toBe(true);
	state.answer = () => 'Delete Scheme';
	await sheet().receive({ type: 'delete', row: rowOf('Copy of GroupsApp') });
	expect(existsSync(file)).toBe(false);

	await sheet().receive({ type: 'autocreate', value: false });
	expect(loaded().autocreate).toBe(false);
	await sheet().receive({ type: 'autocreate', value: true });
	expect(loaded().autocreate).toBe(true);
}));

test('an automatic scheme gets its file when it is first edited, and the sheet saves each change', () => withProject(async w => {
	w.write(`GroupsApp.xcodeproj/xcuserdata/${user}/xcschemes/xcschememanagement.plist`, '<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0">\n<dict><key>SchemeUserState</key><dict><key>GroupsKit.xcscheme_^#shared#^_</key><dict><key>orderHint</key><integer>1</integer></dict></dict></dict>\n</plist>');
	w.write('Smoke.xctestplan', '{}');
	state.found = [{ fsPath: join(w.dir, 'Smoke.xctestplan') }];
	await state.registered.get('rscode.xcode.manageSchemes')!();
	const manager = sheet();
	await manager.receive({ type: 'ready' });
	const file = join(w.xcodeproj, 'xcuserdata', user, 'xcschemes/GroupsKit.xcscheme');
	expect(existsSync(file)).toBe(false);
	await manager.receive({ type: 'edit', row: rowOf('GroupsKit') });
	expect(existsSync(file)).toBe(true);
	const editor = sheet();
	expect(editor).not.toBe(manager);
	await editor.receive({ type: 'ready' });
	const { actions, sheet: footer } = loaded();
	expect(footer).toEqual({ shared: false });
	const values = actions.map((action: any) => action.fields.map((field: any) => {
		if (field.key === 'testPlans') return ['container:Smoke.xctestplan'];
		if (field.key === 'customLLDBInitFile') return '$(SRCROOT)/.lldbinit & more';
		if (field.key === 'launchStyle') return '1';
		return field.value;
	}));
	await editor.receive({ type: 'save', values });
	expect(editor.posted.at(-1)).toEqual({ type: 'saved', values });
	const text = readFileSync(file, 'utf8');
	expect(text).toContain('customLLDBInitFile = "$(SRCROOT)/.lldbinit &amp; more"');
	expect(text).toContain('launchStyle = "1"');
	expect(require('../lib/xcscheme').read(text).testPlans).toEqual([{ reference: 'container:Smoke.xctestplan', default: true }]);
	await editor.receive({ type: 'share', value: true });
	const shared = join(w.xcodeproj, 'xcshareddata/xcschemes/GroupsKit.xcscheme');
	expect(readFileSync(shared, 'utf8')).toBe(text);
	expect(existsSync(file)).toBe(false);
	// The editor follows the file it moved.
	values[1][0] = 'Release';
	await editor.receive({ type: 'save', values });
	expect(readFileSync(shared, 'utf8')).toContain('buildConfiguration = "Release"');
}));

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

test('changing visibility never copies a dirty scheme', () => withProject(async w => {
	const file = join(w.xcodeproj, 'xcshareddata/xcschemes/GroupsApp.xcscheme');
	const { schemeFiles } = require('../targets');
	const before = await schemeFiles(w.model());
	await state.registered.get('rscode.xcode.manageSchemes')!();
	await sheet().receive({ type: 'ready' });
	(vscode.workspace as any).textDocuments = [{ uri: vscode.Uri.file(file), isDirty: true }];
	await sheet().receive({ type: 'share', row: rowOf('GroupsApp'), value: false });
	expect(sheet().posted.at(-1)).toMatchObject({ type: 'error', text: expect.stringContaining('unsaved changes') });
	expect(await schemeFiles(w.model())).toEqual(before);
}));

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
