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
