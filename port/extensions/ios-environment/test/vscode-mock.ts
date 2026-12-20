// A fake of the parts of the vscode module this extension uses; each test file resets it.
export const state = {
	config: {} as Record<string, unknown>,
	registered: new Map<string, (...args: any[]) => any>(),
	executed: [] as [string, ...any[]][],
	contextKeys: new Map<string, unknown>(),
	messages: [] as { text: string; detail?: string }[],
	answer: undefined as string | undefined,
	tasks: [] as any[],
	providers: new Map<string, any>(),
	statusItems: [] as any[],
	commands: [] as string[],
	extensions: new Map<string, any>(),
	clipboard: '',
	folders: [{ uri: { fsPath: '/w' } }] as any[],
};

export function reset() {
	state.config = {};
	state.registered.clear();
	state.executed.length = 0;
	state.contextKeys.clear();
	state.messages.length = 0;
	state.answer = undefined;
	state.tasks.length = 0;
	state.providers.clear();
	state.statusItems.length = 0;
	state.commands = [];
	state.extensions.clear();
	state.clipboard = '';
	state.folders = [{ uri: { fsPath: '/w' } }];
}

const disposable = { dispose() {} };
const message = async (text: string, ...rest: any[]) => {
	const options = typeof rest[0] === 'object' ? rest.shift() : undefined;
	state.messages.push({ text, detail: options?.detail });
	return rest.includes(state.answer) ? state.answer : undefined;
};

class EventEmitter {
	listeners: ((value: any) => void)[] = [];
	event = (listener: (value: any) => void) => (this.listeners.push(listener), disposable);
	fire(value: any) { this.listeners.forEach(listener => listener(value)); }
	dispose() {}
}

export const vscode = {
	EventEmitter,
	TreeItem: class { constructor(readonly label: string, readonly collapsibleState: number) {} },
	TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
	ThemeIcon: class { constructor(readonly id: string, readonly color?: any) {} },
	ThemeColor: class { constructor(readonly id: string) {} },
	StatusBarAlignment: { Left: 1, Right: 2 },
	ProgressLocation: { Notification: 15 },
	TaskScope: { Workspace: 2 },
	TaskRevealKind: { Always: 1 },
	TaskPanelKind: { Dedicated: 2 },
	ShellExecution: class { constructor(readonly command: string, readonly args: any, readonly options?: any) {} },
	Task: class { constructor(readonly definition: any, readonly scope: any, readonly name: string, readonly source: string, readonly execution: any) {} },
	commands: {
		registerCommand: (id: string, handler: any) => (state.registered.set(id, handler), disposable),
		executeCommand: async (id: string, ...args: any[]) => {
			state.executed.push([id, ...args]);
			if (id === 'setContext') state.contextKeys.set(args[0], args[1]);
		},
		getCommands: async () => state.commands,
	},
	window: {
		createStatusBarItem: () => {
			const item = { text: '', tooltip: '', visible: false, show() { item.visible = true; }, hide() { item.visible = false; }, dispose() {} };
			state.statusItems.push(item);
			return item;
		},
		registerTreeDataProvider: (id: string, provider: any) => (state.providers.set(id, provider), disposable),
		onDidChangeWindowState: () => disposable,
		showWarningMessage: message,
		showInformationMessage: message,
		showErrorMessage: message,
		withProgress: async (_: unknown, task: any) => task({}, { onCancellationRequested: () => disposable }),
	},
	workspace: {
		get workspaceFolders() { return state.folders; },
		getConfiguration: (section: string) => ({
			get: (name: string, fallback?: unknown) => state.config[`${section}.${name}`] ?? fallback,
			inspect: (name: string) => ({ globalValue: state.config[`${section}.${name}`] }),
		}),
		createFileSystemWatcher: () => ({ onDidCreate: () => disposable, onDidChange: () => disposable, onDidDelete: () => disposable, dispose() {} }),
		onDidChangeConfiguration: () => disposable,
		onDidChangeWorkspaceFolders: () => disposable,
		findFiles: async () => [],
	},
	tasks: {
		executeTask: async (task: any) => (state.tasks.push(task), { task }),
		onDidEndTaskProcess: () => disposable,
	},
	extensions: { getExtension: (id: string) => state.extensions.get(id) },
	env: { clipboard: { writeText: async (text: string) => { state.clipboard = text; } } },
};
