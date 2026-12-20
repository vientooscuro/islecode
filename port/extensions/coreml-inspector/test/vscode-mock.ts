// A fake of the parts of the vscode module this extension uses; each test file resets it.
import path from 'node:path';

export const state = {
	config: {} as Record<string, unknown>,
	commands: new Map<string, (...args: any[]) => any>(),
	executed: [] as any[][],
	editors: new Map<string, any>(),
	trees: new Map<string, any>(),
	messages: [] as string[],
	pick: undefined as any,
	found: new Map<string, string[]>(),
	findCalls: [] as any[][],
	watchers: [] as any[],
	workspaceState: new Map<string, unknown>(),
	trusted: true,
	remoteName: undefined as string | undefined,
};

export function reset() {
	state.config = {};
	state.commands.clear();
	state.executed.length = 0;
	state.editors.clear();
	state.trees.clear();
	state.messages.length = 0;
	state.pick = undefined;
	state.found.clear();
	state.findCalls.length = 0;
	state.watchers.length = 0;
	state.workspaceState.clear();
	state.trusted = true;
	state.remoteName = undefined;
}

const disposable = { dispose() {} };

class EventEmitter {
	listeners: ((value: any) => void)[] = [];
	event = (listener: (value: any) => void) => (this.listeners.push(listener), { dispose: () => { this.listeners = this.listeners.filter(item => item !== listener); } });
	fire(value?: any) { this.listeners.forEach(listener => listener(value)); }
	dispose() {}
}

class Uri {
	constructor(readonly scheme: string, readonly fsPath: string) {}
	get path() { return this.fsPath; }
	static file(file: string) { return new Uri('file', path.resolve(file)); }
	static joinPath(base: Uri, ...parts: string[]) { return new Uri(base.scheme, path.join(base.fsPath, ...parts)); }
	toString() { return `${this.scheme}://${this.fsPath}`; }
}

export const vscode = {
	EventEmitter,
	Uri,
	TreeItem: class { description?: string; tooltip?: string; command?: any; iconPath?: any; contextValue?: string; id?: string; constructor(readonly label: string, readonly collapsibleState: number) {} },
	TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
	ThemeIcon: class { constructor(readonly id: string) {} },
	CancellationTokenSource: class {
		cancelled = false;
		token = { isCancellationRequested: false, onCancellationRequested: () => disposable };
		cancel() { this.cancelled = true; this.token.isCancellationRequested = true; }
		dispose() {}
	},
	commands: {
		registerCommand: (id: string, handler: any) => (state.commands.set(id, handler), disposable),
		executeCommand: async (id: string, ...args: any[]) => {
			state.executed.push([id, ...args]);
		},
	},
	window: {
		registerCustomEditorProvider: (viewType: string, provider: any, options: any) => (state.editors.set(viewType, { provider, options }), disposable),
		createTreeView: (id: string, options: any) => {
			const visibility = new EventEmitter();
			const tree = { ...options, description: undefined, message: undefined, onDidChangeVisibility: visibility.event, visibility, dispose() {} };
			state.trees.set(id, tree);
			return tree;
		},
		showQuickPick: async (items: any[]) => items.find(item => item.id === state.pick),
		showWarningMessage: async (text: string) => { state.messages.push(text); },
		showInformationMessage: async (text: string) => { state.messages.push(text); },
		showErrorMessage: async (text: string) => { state.messages.push(text); },
		activeTextEditor: undefined,
	},
	workspace: {
		getConfiguration: (section: string) => ({ get: (name: string, fallback?: unknown) => state.config[`${section}.${name}`] ?? fallback }),
		findFiles: async (include: string, exclude: string, max: number) => {
			state.findCalls.push([include, exclude, max]);
			return (state.found.get(include) ?? []).map(file => Uri.file(file));
		},
		createFileSystemWatcher: (glob: string) => {
			const created = new EventEmitter();
			const deleted = new EventEmitter();
			const watcher = { glob, created, deleted, onDidCreate: created.event, onDidDelete: deleted.event, disposed: false, dispose() { watcher.disposed = true; } };
			state.watchers.push(watcher);
			return watcher;
		},
		asRelativePath: (value: string) => value,
		get isTrusted() { return state.trusted; },
	},
	env: { get remoteName() { return state.remoteName; } },
};

export function context(root: string) {
	return {
		subscriptions: [] as any[],
		extensionUri: Uri.file(path.join(import.meta.dir, '..')),
		globalStorageUri: Uri.file(root),
		workspaceState: { get: (key: string) => state.workspaceState.get(key), update: async (key: string, value: unknown) => { state.workspaceState.set(key, value); } },
	};
}

/** A webview panel whose posted messages are kept and whose page messages the test sends. */
export function panel() {
	const received = new EventEmitter();
	const viewState = new EventEmitter();
	const disposed = new EventEmitter();
	const posted: any[] = [];
	const result = {
		posted,
		visible: true,
		webview: {
			options: undefined as any,
			html: '',
			cspSource: 'vscode-webview:',
			asWebviewUri: (uri: Uri) => uri,
			postMessage: async (message: any) => (posted.push(message), true),
			onDidReceiveMessage: received.event,
		},
		onDidChangeViewState: viewState.event,
		onDidDispose: disposed.event,
		send: (message: any) => received.fire(message),
		hide: () => { result.visible = false; viewState.fire({}); },
		dispose: () => disposed.fire(),
	};
	return result;
}
