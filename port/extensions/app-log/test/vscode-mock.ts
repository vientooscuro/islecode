// The part of the vscode module App Log uses; each test file resets the state.
export const state = {
	trusted: true,
	config: {} as Record<string, unknown>,
	globalConfig: {} as Record<string, unknown>,
	messages: [] as string[],
	executed: [] as any[][],
	projects: [] as string[],
	commands: new Map<string, (...args: any[]) => any>(),
	trackers: new Map<string, any>(),
	providers: new Map<string, any>(),
	configListeners: [] as ((event: any) => void)[],
	xcode: undefined as any,
	picks: [] as ((items: any[]) => any)[],
	input: undefined as string | undefined,
	saveTarget: undefined as any,
	written: [] as [any, string][],
	clipboard: '',
	status: [] as string[],
};

export function reset() {
	state.trusted = true;
	state.config = {};
	state.globalConfig = {};
	state.messages.length = 0;
	state.executed.length = 0;
	state.projects.length = 0;
	state.commands.clear();
	state.trackers.clear();
	state.providers.clear();
	state.configListeners.length = 0;
	state.xcode = undefined;
	state.picks.length = 0;
	state.input = undefined;
	state.saveTarget = undefined;
	state.written.length = 0;
	state.clipboard = '';
	state.status.length = 0;
}

const disposable = () => ({ dispose() {} });

export const vscode = {
	QuickPickItemKind: { Separator: -1 },
	Uri: {
		joinPath: (base: any, ...parts: string[]) => ({ fsPath: [base.fsPath, ...parts].join('/') }),
		file: (fsPath: string) => ({ fsPath }),
	},
	env: {
		remoteName: undefined as string | undefined,
		clipboard: { writeText: async (text: string) => void (state.clipboard = text) },
	},
	commands: {
		registerCommand: (id: string, handler: any) => (state.commands.set(id, handler), disposable()),
		executeCommand: async (...args: any[]) => void state.executed.push(args),
	},
	workspace: {
		get isTrusted() { return state.trusted; },
		getConfiguration: (section: string) => ({
			get: (name: string) => state.config[`${section}.${name}`],
			inspect: (name: string) => ({ globalValue: state.globalConfig[`${section}.${name}`], defaultValue: undefined }),
			update: async (name: string, value: unknown) => void (state.config[`${section}.${name}`] = value),
		}),
		onDidChangeConfiguration: (listener: (event: any) => void) => (state.configListeners.push(listener), disposable()),
		onDidGrantWorkspaceTrust: () => disposable(),
		findFiles: async () => state.projects.map(fsPath => ({ fsPath })),
		fs: { writeFile: async (uri: any, bytes: Uint8Array) => void state.written.push([uri, new TextDecoder().decode(bytes)]) },
	},
	window: {
		registerWebviewViewProvider: (id: string, provider: any) => (state.providers.set(id, provider), disposable()),
		showWarningMessage: async (text: string) => (state.messages.push(text), undefined),
		showErrorMessage: async (text: string) => (state.messages.push(text), undefined),
		showQuickPick: async (items: any[]) => (state.picks.shift() ?? (list => list[0]))(items),
		showInputBox: async (options: any) => (state.input !== undefined && options.validateInput(state.input) === undefined ? state.input : undefined),
		showSaveDialog: async () => state.saveTarget,
		setStatusBarMessage: (text: string) => (state.status.push(text), disposable()),
	},
	debug: {
		registerDebugAdapterTrackerFactory: (type: string, factory: any) => (state.trackers.set(type, factory), disposable()),
	},
	extensions: {
		getExtension: (id: string) => (id === 'rscode.xcode' ? state.xcode : undefined),
	},
};

/** A webview view the provider resolves: messages from the page go in with `send`, the host's come out in `posted`. */
export function fakeView() {
	const listeners: Record<string, ((value?: any) => void)[]> = { message: [], visibility: [], dispose: [] };
	const on = (name: string) => (listener: (value?: any) => void) => (listeners[name].push(listener), disposable());
	const view = {
		visible: true,
		posted: [] as any[],
		webview: {
			html: '',
			options: undefined as any,
			cspSource: 'vscode-resource:',
			asWebviewUri: (uri: any) => ({ toString: () => 'webview:' + uri.fsPath }),
			postMessage: async (message: any) => (view.posted.push(message), true),
			onDidReceiveMessage: on('message'),
		},
		onDidChangeVisibility: on('visibility'),
		onDidDispose: on('dispose'),
		async send(message: any) {
			for (const listener of listeners.message) await listener(message);
		},
		setVisible(visible: boolean) {
			view.visible = visible;
			listeners.visibility.forEach(listener => listener());
		},
		dispose() {
			listeners.dispose.forEach(listener => listener());
		},
	};
	return view;
}
