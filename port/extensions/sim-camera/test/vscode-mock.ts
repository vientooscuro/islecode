// The part of the vscode module Simulator Camera uses; each test file resets the state.
export const state = {
	config: {} as Record<string, unknown>,
	messages: [] as string[],
	commands: new Map<string, (...args: any[]) => any>(),
	executed: [] as any[][],
	xcode: undefined as any,
	status: { text: '', tooltip: '', visible: false, command: '' },
	started: [] as any[],
	startDebugging: async (_folder: any, _config: any) => true,
	startListeners: [] as ((session: any) => void)[],
	endListeners: [] as ((session: any) => void)[],
	configListeners: [] as ((event: any) => void)[],
	picks: [] as ((items: any[]) => any)[],
	openDialog: undefined as any,
	output: [] as string[],
	updates: [] as [string, unknown][],
};

export function reset() {
	state.config = {};
	state.messages.length = 0;
	state.commands.clear();
	state.executed.length = 0;
	state.xcode = undefined;
	state.status = { text: '', tooltip: '', visible: false, command: '' };
	state.started.length = 0;
	state.startDebugging = async () => true;
	state.startListeners.length = 0;
	state.endListeners.length = 0;
	state.configListeners.length = 0;
	state.picks.length = 0;
	state.openDialog = undefined;
	state.output.length = 0;
	state.updates.length = 0;
}

const disposable = () => ({ dispose() {} });
const listen = (list: any[]) => (listener: any) => (list.push(listener), { dispose: () => void list.splice(list.indexOf(listener), 1) });

export const vscode = {
	StatusBarAlignment: { Left: 1, Right: 2 },
	ProgressLocation: { Notification: 15, Window: 10 },
	ConfigurationTarget: { Global: 1, Workspace: 2 },
	Uri: { file: (fsPath: string) => ({ fsPath }) },
	commands: {
		registerCommand: (id: string, handler: any) => (state.commands.set(id, handler), disposable()),
		executeCommand: async (...args: any[]) => {
			state.executed.push(args);
			return state.commands.get(args[0])?.(...args.slice(1));
		},
	},
	workspace: {
		workspaceFolders: [{ uri: { fsPath: '/work' } }],
		getConfiguration: (section: string) => ({
			get: (name: string) => state.config[`${section}.${name}`],
			update: async (name: string, value: unknown) => void (state.updates.push([`${section}.${name}`, value]), state.config[`${section}.${name}`] = value),
		}),
		onDidChangeConfiguration: listen(state.configListeners),
	},
	window: {
		createOutputChannel: () => ({ appendLine: (line: string) => void state.output.push(line), clear() {}, show() {}, dispose() {} }),
		createStatusBarItem: () => ({
			name: '',
			set text(value: string) { state.status.text = value; },
			get text() { return state.status.text; },
			set tooltip(value: string) { state.status.tooltip = value; },
			set command(value: string) { state.status.command = value; },
			show() { state.status.visible = true; },
			hide() { state.status.visible = false; },
			dispose() {},
		}),
		showErrorMessage: async (text: string) => (state.messages.push(text), undefined),
		showInformationMessage: async (text: string) => (state.messages.push(text), undefined),
		showQuickPick: async (items: any[]) => (state.picks.shift() ?? (list => list[0]))(items),
		showOpenDialog: async () => state.openDialog,
		withProgress: async (_options: any, task: any) => task({ report() {} }, { onCancellationRequested: () => disposable() }),
	},
	debug: {
		startDebugging: async (folder: any, config: any) => (state.started.push(config), state.startDebugging(folder, config)),
		stopDebugging: async () => {},
		onDidStartDebugSession: listen(state.startListeners),
		onDidTerminateDebugSession: listen(state.endListeners),
	},
	extensions: {
		getExtension: (id: string) => (id === 'rscode.xcode' ? state.xcode : undefined),
	},
};
