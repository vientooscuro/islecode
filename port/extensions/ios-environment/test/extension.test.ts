import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { reset, state, vscode } from './vscode-mock';
mock.module('vscode', () => vscode);
const extension = require('../extension');
const { Probes } = require('../lib/probes');
const { createActions } = require('../lib/actions');
const exec = require('../lib/exec');
const manifest = require('../package.json');

const DAY = 24 * 60 * 60 * 1000;
const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
let gather: any, tmp: string;

const subscriptions: any[] = [];
const activate = () => extension.activate({ subscriptions });
const lowDisk = { relevant: true, env: {}, disk: [{ label: 'DerivedData', row: { freeKB: 5000000, totalKB: 971350180, mount: '/System/Volumes/Data' } }] };

function controllerWith(facts: any) {
	const controller: any = {
		facts, refreshed: [] as any[], tasks: [] as any[], invalidated: [] as string[],
		root: () => tmp,
		refresh: (options: any) => controller.refreshed.push(options),
		afterTask: (execution: any) => controller.tasks.push(execution),
		xcodeSelection: async () => ({ scheme: 'App' }),
		probes: { invalidate: (prefix: string) => controller.invalidated.push(prefix) },
	};
	return controller;
}

beforeEach(() => {
	reset();
	subscriptions.length = 0;
	Object.defineProperty(process, 'platform', { value: 'darwin' });
	gather = spyOn(Probes.prototype, 'gather').mockImplementation(async ({ onUpdate }: any) => (onUpdate(lowDisk), lowDisk));
	tmp = mkdtempSync(join(tmpdir(), 'env-ext-'));
});

afterEach(() => {
	Object.defineProperty(process, 'platform', platform);
	gather.mockRestore();
	subscriptions.forEach(item => item.dispose?.());
	rmSync(tmp, { recursive: true, force: true });
});

test('activation registers every contributed command and the view, and shows an error in the status bar', async () => {
	await activate();
	const contributed = manifest.contributes.commands.map((command: any) => command.command).sort();
	expect([...state.registered.keys()].sort()).toEqual(contributed);
	expect(state.providers.has('rscode.environment.view')).toBe(true);
	expect(manifest.contributes.views.explorer[0]).toMatchObject({ id: 'rscode.environment.view', when: 'rscode.environment.active' });
	await Bun.sleep(150);
	expect(state.contextKeys.get('rscode.environment.active')).toBe(true);
	const status = state.statusItems[0];
	expect(status.visible).toBe(true);
	expect(status.text).toBe('$(error) Disk Space');
	const tree = state.providers.get('rscode.environment.view');
	const rows = tree.getChildren();
	expect(rows.map((row: any) => tree.getTreeItem(row).label)).toEqual(['Xcode', 'Command Line Tools', 'Simulator Runtimes', 'Disk Space', 'DerivedData']);
	const disk = rows[3];
	expect(tree.getTreeItem(disk)).toMatchObject({ collapsibleState: 2, iconPath: { id: 'error' } });
	expect(tree.getTreeItem(rows[0])).toMatchObject({ collapsibleState: 0, iconPath: { id: 'loading~spin' } });
	const [action] = tree.getChildren(disk);
	expect(tree.getTreeItem(action).command).toMatchObject({ command: 'rscode.environment.cleanOldDerivedData' });
});

test('without an error the status bar item stays hidden; a non-Apple folder hides the view; other platforms do nothing', async () => {
	gather.mockImplementation(async ({ onUpdate }: any) => {
		const facts = { relevant: false, env: {}, disk: lowDisk.disk };
		onUpdate(facts);
		return facts;
	});
	await activate();
	await Bun.sleep(20);
	expect(state.contextKeys.get('rscode.environment.active')).toBe(false);
	expect(state.statusItems[0].visible).toBe(false);
	reset();
	Object.defineProperty(process, 'platform', { value: 'linux' });
	await activate();
	expect(state.registered.size).toBe(0);
	expect(state.contextKeys.get('rscode.environment.active')).toBe(false);
});

test('the manifest activates on Xcode projects, packages, Podfiles and Gemfiles, and never in an untrusted workspace', () => {
	expect(manifest.activationEvents).toEqual(['workspaceContains:**/project.pbxproj', 'workspaceContains:**/contents.xcworkspacedata', 'workspaceContains:Package.swift', 'workspaceContains:**/Podfile', 'workspaceContains:Gemfile']);
	expect(manifest.capabilities.untrustedWorkspaces.supported).toBe(false);
	expect(manifest.publisher).toBe('rscode');
});

test('Select Xcode Version runs the Xcode extension command when it is there', async () => {
	const actions = createActions(vscode, controllerWith({}));
	state.commands = ['rscode.xcode.selectVersion'];
	await actions.selectXcode();
	expect(state.executed.map(([id]) => id)).toEqual(['rscode.xcode.selectVersion']);
	state.commands = [];
	await actions.selectXcode();
	expect(state.messages.at(-1)?.text).toBe('Selecting Xcode needs the Xcode extension.');
});

test('pod install runs through bundler in the Podfile folder as a task the view watches', async () => {
	const controller = controllerWith({ pods: { dir: '/w/ios', bundler: true } });
	await createActions(vscode, controller).podInstall();
	expect(state.tasks[0].execution).toMatchObject({ command: 'bundle', args: ['exec', 'pod', 'install'], options: { cwd: '/w/ios' } });
	expect(state.tasks[0].definition).toEqual({ type: 'rscode-environment', action: 'pod install' });
	expect(controller.tasks).toHaveLength(1);
	controller.facts.pods.bundler = false;
	await createActions(vscode, controller).podInstall();
	expect(state.tasks[1].execution).toMatchObject({ command: 'pod', args: ['install'] });
});

test('Resolve Packages passes the container and the chosen scheme to xcodebuild', async () => {
	const controller = controllerWith({ packages: { kind: 'xcode', container: '/w/App.xcworkspace' } });
	await createActions(vscode, controller).resolvePackages();
	expect(state.tasks[0].execution).toMatchObject({ command: '/usr/bin/xcodebuild', args: ['-resolvePackageDependencies', '-workspace', '/w/App.xcworkspace', '-scheme', 'App'], options: { cwd: '/w' } });
});

test('Clean DerivedData Older Than N Days asks with the size, keeps the project and recent folders, and removes the rest', async () => {
	const dd = join(tmp, 'DerivedData');
	const make = (name: string, age: number) => {
		mkdirSync(join(dd, name, 'Build'), { recursive: true });
		writeFileSync(join(dd, name, 'Build/data'), 'x'.repeat(4096));
		const time = new Date(Date.now() - age * DAY);
		utimesSync(join(dd, name), time, time);
		return { name, mtimeMs: time.getTime() };
	};
	const entries = [make('Old-ajlzpquabccrwodigsisckvwdqaj', 40), make('App-aursaukzrcveircjuvtrjgbuncnx', 60), make('New-aknotbukgvnbodbvtwodhcakoqx', 2)];
	const controller = controllerWith({ derivedData: { location: dd, entries, project: { path: join(dd, 'App-aursaukzrcveircjuvtrjgbuncnx'), exists: true } } });
	state.config['rscode.environment.derivedData.useTrash'] = false;
	const actions = createActions(vscode, controller);
	await actions.cleanOldDerivedData();
	expect(state.messages[0].text).toMatch(/^Clean 1 DerivedData folder unused for 14 days \(\d+(\.\d)? KB\)\?$/);
	expect(state.messages[0].detail).toContain('Old-ajlzpquabccrwodigsisckvwdqaj');
	expect(existsSync(join(dd, 'Old-ajlzpquabccrwodigsisckvwdqaj'))).toBe(true);
	state.answer = 'Clean';
	await actions.cleanOldDerivedData();
	expect(existsSync(join(dd, 'Old-ajlzpquabccrwodigsisckvwdqaj'))).toBe(false);
	expect(existsSync(join(dd, 'App-aursaukzrcveircjuvtrjgbuncnx'))).toBe(true);
	expect(existsSync(join(dd, 'New-aknotbukgvnbodbvtwodhcakoqx'))).toBe(true);
	expect(controller.invalidated).toEqual(['du:', 'ddEntries']);
	expect(controller.refreshed).toEqual([{ force: true }]);
});

test("Clean This Project's DerivedData refuses a folder that holds the workspace", async () => {
	const controller = controllerWith({ derivedData: { location: '/dd', project: { path: tmp, exists: true } } });
	const remove = spyOn(exec, 'capture');
	await createActions(vscode, controller).cleanProjectDerivedData();
	expect(state.messages[0].text).toContain('Refusing to clean');
	expect(remove).not.toHaveBeenCalled();
	remove.mockRestore();
});

test('Set Up Worktree copies with ditto, then runs the commands in one task, only after confirmation', async () => {
	const steps = { copies: [{ from: '/src/App/Frameworks/opencv2.xcframework', to: '/src/App-b/Frameworks/opencv2.xcframework' }], present: [], commands: ['bundle exec pod install', 'make secrets'], invalid: [] };
	const controller = controllerWith({ worktree: { linked: true, main: '/src/App', here: '/src/App-b', steps } });
	const copy = spyOn(exec, 'capture').mockResolvedValue({ code: 0, stdout: '', stderr: '' });
	const actions = createActions(vscode, controller);
	await actions.setUpWorktree();
	expect(state.messages[0].detail).toBe('From /src/App\n\nCopy Frameworks/opencv2.xcframework -> Frameworks/opencv2.xcframework\nRun: bundle exec pod install\nRun: make secrets');
	expect(copy).not.toHaveBeenCalled();
	expect(state.tasks).toHaveLength(0);
	state.answer = 'Set Up';
	await actions.setUpWorktree();
	expect(copy.mock.calls.map(call => [call[0], call[1]])).toEqual([['/usr/bin/ditto', ['/src/App/Frameworks/opencv2.xcframework', '/src/App-b/Frameworks/opencv2.xcframework']]]);
	expect(state.tasks[0].execution).toMatchObject({ command: 'bundle exec pod install && make secrets', args: { cwd: '/src/App-b' } });
	expect(controller.refreshed).toEqual([{ force: true }]);
	copy.mockRestore();
});

test('Show Install Command copies the command, never runs it', async () => {
	state.answer = 'Copy Command';
	await createActions(vscode, controllerWith({})).showCommand('xcode-select --install');
	expect(state.clipboard).toBe('xcode-select --install');
	expect(state.tasks).toHaveLength(0);
});
