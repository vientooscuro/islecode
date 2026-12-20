// The part of the vscode module App State uses; each test file resets the state.
export const state = {
	config: {} as Record<string, unknown>,
	messages: [] as string[],
	executed: [] as any[][],
	commands: new Map<string, (...args: any[]) => any>(),
	providers: new Map<string, any>(),
	providerOptions: new Map<string, any>(),
	configListeners: [] as ((event: any) => void)[],
	xcode: undefined as any,
	clipboard: '',
	answers: [] as (string | undefined)[],
	deleted: [] as [string, any][],
};

export function reset() {
	state.config = {};
	state.messages.length = 0;
	state.executed.length = 0;
	state.commands.clear();
	state.providers.clear();
	state.providerOptions.clear();
	state.configListeners.length = 0;
	state.xcode = undefined;
	state.clipboard = '';
	state.answers.length = 0;
	state.deleted.length = 0;
}

const disposable = () => ({ dispose() {} });

export const vscode = {
	QuickPickItemKind: { Separator: -1 },
	Uri: {
		joinPath: (base: any, ...parts: string[]) => ({ fsPath: [base.fsPath, ...parts].join('/') }),
		file: (fsPath: string) => ({ fsPath }),
	},
	env: { clipboard: { writeText: async (text: string) => void (state.clipboard = text) } },
	commands: {
		registerCommand: (id: string, handler: any) => (state.commands.set(id, handler), disposable()),
		executeCommand: async (...args: any[]) => void state.executed.push(args),
	},
	workspace: {
		getConfiguration: (section: string) => ({ get: (name: string) => state.config[`${section}.${name}`] }),
		onDidChangeConfiguration: (listener: (event: any) => void) => (state.configListeners.push(listener), disposable()),
		fs: { delete: async (uri: any, options: any) => void state.deleted.push([uri.fsPath, options]) },
	},
	window: {
		registerWebviewViewProvider: (id: string, provider: any, options: any) => (state.providers.set(id, provider), state.providerOptions.set(id, options), disposable()),
		showWarningMessage: async (text: string, ...rest: any[]) => (state.messages.push(text), state.answers.shift()),
		showErrorMessage: async (text: string) => (state.messages.push(text), undefined),
		showInformationMessage: async (text: string) => (state.messages.push(text), undefined),
		showInputBox: async () => state.answers.shift(),
		showQuickPick: async (items: any[]) => items.find(item => item.udid),
	},
	extensions: { getExtension: (id: string) => (id === 'rscode.xcode' ? state.xcode : undefined) },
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
