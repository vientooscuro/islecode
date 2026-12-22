// The part of the vscode module Frame Budget uses; each test resets the state.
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
	inputs: [] as (string | undefined)[],
	saveTargets: [] as any[],
	openTargets: [] as any[],
	files: new Map<string, string>(),
	shown: [] as any[],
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
	state.inputs.length = 0;
	state.saveTargets.length = 0;
	state.openTargets.length = 0;
	state.files.clear();
	state.shown.length = 0;
}

const disposable = () => ({ dispose() {} });
const notFound = (path: string) => Object.assign(new Error(`not found: ${path}`), { code: 'FileNotFound' });

export const vscode = {
	FileType: { File: 1, Directory: 2 },
	Uri: {
		joinPath: (base: any, ...parts: string[]) => ({ fsPath: [base.fsPath, ...parts].join('/') }),
		file: (fsPath: string) => ({ fsPath }),
	},
	env: { remoteName: undefined as string | undefined },
	commands: {
		registerCommand: (id: string, handler: any) => (state.commands.set(id, handler), disposable()),
		executeCommand: async (...args: any[]) => void state.executed.push(args),
	},
	workspace: {
		get isTrusted() { return state.trusted; },
		workspaceFolders: undefined as any,
		getConfiguration: (section: string) => ({
			get: (name: string) => state.config[`${section}.${name}`],
			inspect: (name: string) => ({ globalValue: state.globalConfig[`${section}.${name}`], defaultValue: undefined }),
		}),
		onDidChangeConfiguration: (listener: (event: any) => void) => (state.configListeners.push(listener), disposable()),
		onDidGrantWorkspaceTrust: () => disposable(),
		findFiles: async () => state.projects.map(fsPath => ({ fsPath })),
		fs: {
			createDirectory: async () => {},
			writeFile: async (uri: any, bytes: Uint8Array) => void state.files.set(uri.fsPath, new TextDecoder().decode(bytes)),
			readFile: async (uri: any) => {
				if (!state.files.has(uri.fsPath)) throw notFound(uri.fsPath);
				return new TextEncoder().encode(state.files.get(uri.fsPath));
			},
			stat: async (uri: any) => {
				if (!state.files.has(uri.fsPath)) throw notFound(uri.fsPath);
				return { size: state.files.get(uri.fsPath)!.length };
			},
			readDirectory: async (uri: any) => [...state.files.keys()].filter(path => path.startsWith(uri.fsPath + '/')).map(path => [path.slice(uri.fsPath.length + 1), 1]),
		},
	},
	window: {
		registerWebviewViewProvider: (id: string, provider: any) => (state.providers.set(id, provider), disposable()),
		showWarningMessage: async (text: string) => (state.messages.push(text), undefined),
		showErrorMessage: async (text: string) => (state.messages.push(text), undefined),
		showInformationMessage: async (text: string) => (state.messages.push(text), undefined),
		showQuickPick: async (items: any[]) => (state.picks.shift() ?? (list => list[0]))(items),
		showInputBox: async () => state.inputs.shift(),
		showSaveDialog: async () => state.saveTargets.shift(),
		showOpenDialog: async () => state.openTargets.shift(),
		showTextDocument: async (uri: any) => void state.shown.push(uri),
		setStatusBarMessage: (text: string) => (state.messages.push(text), disposable()),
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
	};
	return view;
}
