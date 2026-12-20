import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { rmSync } from 'node:fs';
import { workCopy } from './helpers';
import { reset, state, vscode } from './vscode-mock';

mock.module('vscode', () => vscode);
const commands = { ...vscode.commands };
const exec = require('../lib/exec');
const capture = exec.capture;
const picks: any[] = [];
const saved = new Map<string, any>();
let work: ReturnType<typeof workCopy>, env: any;
let choose: (payload: any) => any;

beforeEach(() => {
	reset();
	saved.clear();
	picks.length = 0;
	work = workCopy({ plain: true });
	state.folders = [work.dir];
	const container = { kind: 'project', path: work.xcodeproj, name: 'GroupsApp' };
	env = {
		context: {
			extensionUri: vscode.Uri.file('/extension'),
			workspaceState: { get: (key: string) => saved.get(key), update: async (key: string, value: any) => void saved.set(key, value) },
		},
		root: work.dir, containers: [container], container, running: new Set(), output: { appendLine() {} },
		destinationChanged: { fire: mock(() => {}) },
	};
	choose = () => null;
	vscode.commands.executeCommand = async (id, ...args) => {
		if (id === '_islecode.xcode.pick') {
			picks.push(args[0]);
			return choose(args[0]);
		}
		return commands.executeCommand(id, ...args);
	};
});

afterEach(() => {
	for (const panel of state.panels) for (const dispose of panel.disposeHandlers) dispose();
	Object.assign(vscode.commands, commands);
	exec.capture = capture;
	rmSync(work.dir, { recursive: true, force: true });
});

test('target picker shows product types, keeps the run scheme and ignores Escape and stale choices', async () => {
	require('../target-settings').register(env);
	const open = state.registered.get('rscode.xcode.targetSettings')!;
	saved.set('rscode.xcode.scheme', 'Run Everything');
	choose = ({ items }) => items.findIndex((item: any) => item.label === 'GroupsKit');
	await open();
	expect(picks[0]).toMatchObject({ title: 'Target Settings', kind: 'target' });
	expect(picks[0].items).toContainEqual({ label: 'GroupsKit', description: 'Framework', icon: 'framework' });
	expect(picks[0].items).toContainEqual({ label: 'GroupsAppTests', description: 'Unit Test Bundle', icon: 'tests' });
	expect(JSON.stringify(picks)).not.toContain(work.dir);
	expect(state.panels.map(panel => panel.title)).toEqual(['GroupsKit Settings']);
	state.pick = () => { throw new Error('Escape must not open a second picker'); };
	choose = () => null;
	await open();
	choose = () => { state.folders = []; return 0; };
	await open();
	expect(state.panels).toHaveLength(1);
	expect(saved.get('rscode.xcode.scheme')).toBe('Run Everything');
});

test('target picker keeps identical project names separate across folders in the Quick Pick fallback', async () => {
	const other = workCopy({ plain: true });
	try {
		state.folders = [work.dir, other.dir];
		env.containers.push({ ...env.container, path: other.xcodeproj });
		require('../target-settings').register(env);
		choose = () => undefined;
		state.pick = (items: any[]) => {
			const headings = items.filter(row => row.kind === vscode.QuickPickItemKind.Separator);
			expect(headings).toHaveLength(2);
			expect(headings[0].label).not.toBe(headings[1].label);
			return items.filter(row => row.label === '$(symbol-interface) GroupsKit')[1];
		};
		await state.registered.get('rscode.xcode.targetSettings')!();
		await state.panels[0].receive({ type: 'ready' });
		expect(state.panels[0].posted.at(-1).project).toBe(require('../target-settings').projectLabel(other.xcodeproj));
	} finally {
		rmSync(other.dir, { recursive: true, force: true });
	}
});

const ui = require('../ui');
const toolbar = () => state.contextKeys.get('rscode.xcode.toolbar');

test('toolbar follows external SweetPad choices by type and ID without exposing IDs or project paths', async () => {
	await ui.syncBuildSelection(env, { scheme: 'GroupsApp' });
	await ui.syncBuildSelection(env, { destination: { id: 'iossimulator-AAAA', type: 'iOSSimulator', name: 'iPad Air' } });
	expect(toolbar()).toMatchObject({ scheme: 'GroupsApp', destination: 'iPad Air', destinationIcon: 'ipad', simulator: true });
	state.config['sweetpad.build.destination'] = { type: 'iOSSimulator', id: 'AAAA' };
	ui.refreshToolbar(env);
	expect((toolbar() as any).destination).toBe('iPad Air');
	state.config['sweetpad.build.destination'] = { type: 'iOSDevice', id: 'AAAA' };
	ui.refreshToolbar(env);
	expect((toolbar() as any).destination).toBe('iOS Device');
	await ui.syncBuildSelection(env, { destination: { type: 'iOSDevice', id: 'iosdevice-AAAA', name: 'Test Phone' } });
	expect((toolbar() as any).destination).toBe('Test Phone');
	expect(JSON.stringify(toolbar())).not.toContain('AAAA');
	expect(JSON.stringify(toolbar())).not.toContain(work.dir);
	delete state.config['sweetpad.build.destination'];
	env.container = { kind: 'project', path: work.dir + '/Different.xcodeproj' };
	ui.refreshToolbar(env);
	expect((toolbar() as any).scheme).not.toBe('GroupsApp');
	expect((toolbar() as any).destination).not.toBe('Test Phone');
	env.container = undefined;
	ui.refreshToolbar(env);
	expect(toolbar()).toBeUndefined();
	expect(env.destinationChanged.fire).toHaveBeenCalled();
});

test('toolbar rejects device IDs used as names and handles configured Mac variants', async () => {
	const id = '00000000-0000-0000-0000-00000000ABCD';
	state.config['sweetpad.build.destination'] = { type: 'iOSSimulator', id };
	await ui.syncBuildSelection(env, { destination: { type: 'iOSSimulator', id: 'iossimulator-' + id, name: id } });
	expect((toolbar() as any).destination).toBe('iOS Simulator');
	state.config['sweetpad.build.destination'] = { type: 'macOS', id: 'macos-test-desktop' };
	ui.refreshToolbar(env);
	expect((toolbar() as any).destination).toBe('My Mac');
	state.config['sweetpad.build.destination'] = { type: 'macOS', variant: 'Mac Catalyst' };
	ui.refreshToolbar(env);
	expect((toolbar() as any).destination).toBe('Mac Catalyst');
});

const command = require('../commands');
const ok = (stdout = '') => ({ code: 0, stdout, stderr: '' });
const list = (...schemes: string[]) => ok(JSON.stringify({ project: { schemes } }));
const sweetpad = () => {
	state.sweetpad = { isActive: true };
	vscode.commands.getCommands = async () => ['sweetpad.build.setDefaultScheme', 'sweetpad.destinations.select'];
};

test('scheme picker resolves a renamed scheme by product and applies the SweetPad tree item with no prompt', async () => {
	sweetpad();
	const target = work.model().targets.find((entry: any) => entry.name === 'GroupsKit');
	const xml = require('../lib/xcscheme').create({ container: 'GroupsApp.xcodeproj', targets: [{ ...target, product: 'GroupsKit.framework' }] });
	work.write('GroupsApp.xcodeproj/xcshareddata/xcschemes/Ship.xcscheme', xml);
	saved.set('rscode.xcode.scheme', 'GroupsApp');
	exec.capture = async () => list('GroupsApp', 'Ship', 'GroupsAppTests');
	state.pick = () => { throw new Error('Unexpected fallback'); };
	choose = ({ items }) => items.findIndex((row: any) => row.label === 'Ship');
	const run = vscode.commands.executeCommand;
	const sent: any[] = [];
	vscode.commands.executeCommand = async (id, ...args) => {
		if (id === 'sweetpad.build.setDefaultScheme') sent.push(args);
		return run(id, ...args);
	};
	await command.chooseScheme(env);
	expect(sent).toEqual([[{ scheme: 'Ship' }]]);
	expect(picks[0].items).toContainEqual(expect.objectContaining({ label: 'GroupsApp', icon: 'app', active: true }));
	expect(picks[0].items).toContainEqual(expect.objectContaining({ label: 'Ship', icon: 'framework' }));
	expect(picks[0].items).toContainEqual(expect.objectContaining({ label: 'GroupsAppTests', icon: 'tests' }));
	expect(picks[0].items.slice(-3).map((item: any) => item.icon)).toEqual(['edit', 'new', 'manage']);
	expect(ui.currentSelection(env).scheme).toBe('Ship');
	expect(toolbar()).toMatchObject({ scheme: 'Ship', schemeIcon: 'framework' });
	expect(state.config).toEqual({});
});

test('scheme picker does not apply a selection after Escape, a workspace change, or loss of trust', async () => {
	sweetpad();
	const original = env.container;
	exec.capture = async () => list('GroupsApp', 'GroupsKit');
	for (const result of [() => null, () => { env.container = undefined; return 1; }, () => { state.trusted = false; return 1; }]) {
		choose = result;
		await command.chooseScheme(env);
		env.container = original;
	}
	expect(picks).toHaveLength(3);
	expect(saved.has('rscode.xcode.scheme')).toBe(false);
	expect(state.executed).not.toContain('sweetpad.build.setDefaultScheme');
	exec.capture = () => { throw new Error('Untrusted'); };
	await command.chooseScheme(env);
	expect(state.messages).toEqual([expect.stringContaining('Trust this workspace')]);
});

test('scheme picker Edit opens only an unambiguous scheme and keeps the current selection', async () => {
	require('../schemes-commands').register(env);
	saved.set('rscode.xcode.scheme', 'GroupsApp');
	exec.capture = async () => list('GroupsApp', 'GroupsAppTests');
	choose = ({ items }) => items.findIndex((item: any) => item.icon === 'edit');
	const run = vscode.commands.executeCommand;
	vscode.commands.executeCommand = async (id, ...args) => state.registered.has(id)
		? state.registered.get(id)!(...args) : run(id, ...args);
	const titles: string[] = [];
	state.pick = (_items: any[], opts: any) => { titles.push(opts.title); };
	await command.chooseScheme(env);
	expect(titles).toEqual(['GroupsApp']);
	expect(ui.currentSelection(env).scheme).toBe('GroupsApp');
	work.write('GroupsApp.xcodeproj/xcuserdata/other.xcuserdatad/xcschemes/GroupsApp.xcscheme', '<Scheme/>');
	await command.chooseScheme(env);
	expect(titles[1]).toBe('Manage Schemes');
});
