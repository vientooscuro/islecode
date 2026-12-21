import { expect, mock, test } from 'bun:test';
import { projectEditor } from '../project';

class Uri {
	constructor(readonly fsPath: string) {}
	static file(path: string) { return new Uri(path); }
	static joinPath(root: Uri, ...parts: string[]) { return new Uri([root.fsPath, ...parts].join('/')); }
	toString() { return 'file://' + this.fsPath; }
}
const api = {
	Uri, ViewColumn: { Active: 1 }, ConfigurationTarget: { WorkspaceFolder: 3, Workspace: 2 },
	commands: {}, workspace: {}, window: {},
};
mock.module('vscode', () => api);
const { applyValues } = require('../scheme-editor');

function fixture() {
	const settings: any = {
		launch: [{ type: 'node', name: 'Server', request: 'launch', args: ['foo'], runtimeArgs: ['--inspect'], env: { MODE: 'dev' } },
			{ type: 'python', name: 'Tests', request: 'launch', module: 'pytest', args: '-q', env: { EXCLUDE: null } }],
		tasks: [{ type: 'process', label: 'Build', command: 'cargo', options: { cwd: 'src', env: { MODE: 'test' } }, group: { kind: 'build', isDefault: true } }],
	};
	const adapter = projectEditor('Project', 'folder', (section: string) => ({
		target: 2, items: structuredClone(settings[section]), update: async (items: any[]) => settings[section] = items,
	}));
	const actions = structuredClone(adapter.actions);
	const field = (id: string, key: string) => actions.find((a: any) => a.id === id).fields.find((f: any) => f.key === key);
	const save = async () => adapter.save(applyValues(adapter.actions, actions.map((a: any) => a.fields.map((f: any) => f.value))));
	return { settings, field, save };
}

test('launch and task use different working directory and environment locations and preserve adapter fields', async () => {
	const { settings, field, save } = fixture();
	field('launch0', 'args').value = [{ argument: 'A | B', enabled: true }];
	field('launch1', 'args').value = '-vv';
	expect(field('launch1', 'env')).toBeUndefined();
	field('tasks0', 'cwd').value = 'native';
	field('tasks0', 'env').value[0].value = 'a=b';
	await save();
	expect(settings.launch[0]).toMatchObject({ args: ['A | B'], runtimeArgs: ['--inspect'], env: { MODE: 'dev' } });
	expect(settings.launch[1]).toMatchObject({ args: '-vv', module: 'pytest', env: { EXCLUDE: null } });
	expect(settings.tasks[0]).toMatchObject({ options: { cwd: 'native', env: { MODE: 'a=b' } }, group: { isDefault: true } });
});

test('new entries use launch and process defaults, reject forged options and malformed environment names', async () => {
	const { settings, field, save } = fixture();
	field('launch2', 'name').value = 'App';
	field('launch2', 'type').value = 'lldb-dap';
	field('tasks1', 'label').value = 'Test';
	field('tasks1', 'command').value = 'cargo';
	field('tasks1', 'group').value = 'other';
	await expect(save()).rejects.toThrow('Group');
	field('tasks1', 'group').value = 'test';
	field('launch0', 'env').value[0].key = 'A=B';
	await expect(save()).rejects.toThrow('variable');
	field('launch0', 'env').value[0].key = 'MODE';
	await save();
	expect(settings.launch[2]).toEqual({ name: 'App', type: 'lldb-dap', request: 'launch' });
	expect(settings.tasks[1]).toEqual({ label: 'Test', type: 'process', group: 'test', command: 'cargo' });
});

test('changed task list blocks both writes before saving', async () => {
	const { settings, field, save } = fixture();
	field('launch0', 'program').value = 'server.js';
	field('tasks0', 'command').value = 'make';
	settings.tasks[0].command = 'other';
	await expect(save()).rejects.toThrow('changed');
	expect(settings.launch[0].program).toBeUndefined();
	expect(settings.tasks[0].command).toBe('other');
});

test('retry after task write failure keeps the newly saved launch at its original index', async () => {
	const config: any = { launch: [], tasks: [] };
	let fail = true;
	const editor = projectEditor('Project', 'folder', (section: string) => ({
		target: 2, items: config[section], update: async (items: any[]) => {
			if (section === 'tasks' && fail) throw new Error('busy');
			config[section] = items;
		},
	}));
	const actions = structuredClone(editor.actions);
	for (const action of actions) {
		for (const field of action.fields) {
			if (['name', 'label'].includes(field.key)) field.value = 'App';
			if (field.key === 'command') field.value = 'make';
			if (field.key === 'type' && action.id === 'launch0') field.value = 'node';
		}
	}
	const partial = await editor.save(actions).catch((error: any) => error);
	expect(partial.message).toContain('Launch configurations saved');
	fail = false;
	await editor.save([...partial.savedActions.filter((a: any) => a.id.startsWith('launch')), actions[1]]);
	expect(config.launch).toHaveLength(1);
	expect(config.tasks[0].command).toBe('make');
});

test('Run widget opens the selected folder and launch, retaining workspace-wide settings', async () => {
	let edit: any, receive: any, last: any;
	const writes: any[] = [];
	const folder = { name: 'App', uri: new Uri('/app') };
	const mockApi = {
		commands: { registerCommand: (_: string, handler: any) => edit = handler },
		workspace: {
			isTrusted: true, workspaceFile: new Uri('/multi.code-workspace'), workspaceFolders: [{ uri: new Uri('/other') }, folder],
			getConfiguration: (section: string, uri: Uri) => ({
				inspect: () => ({ workspaceValue: [{ name: 'Shared' }], workspaceFolderValue: section === 'launch' ? [{ name: 'One' }, { name: 'Two' }] : undefined }),
				update: (...args: any[]) => writes.push([uri.fsPath, ...args]),
			}),
		},
		window: {
			createWebviewPanel: () => ({
				onDidDispose() {},
				webview: { asWebviewUri: (uri: Uri) => uri, onDidReceiveMessage: (handler: any) => receive = handler, postMessage: (msg: any) => last = structuredClone(msg) },
			}),
		},
	};
	for (const key of ['commands', 'workspace', 'window'] as const) Object.assign(api[key], mockApi[key]);
	require('../extension').activate({ subscriptions: [] });
	await edit({ folder: '/app', name: 'Two' });
	await receive({ type: 'ready' });
	expect(last.initial).toBe('launch1');
	const task = last.actions.find((a: any) => a.id === 'tasks0');
	task.fields.find((f: any) => f.key === 'label').value = 'Build';
	task.fields.find((f: any) => f.key === 'command').value = 'make';
	const values = last.actions.map((a: any) => a.fields.map((f: any) => f.value));
	await receive({ type: 'save', values });
	expect(writes).toEqual([['/app', 'tasks', [{ label: 'Build', command: 'make', type: 'process' }], 3]]);
});
