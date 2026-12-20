// The part of the vscode module Render Compare uses; each test resets the state.
export const state = {
	config: {} as Record<string, unknown>,
	messages: [] as string[],
	executed: [] as any[][],
	commands: new Map<string, (...args: any[]) => any>(),
	configListeners: [] as ((event: any) => void)[],
	panels: [] as any[],
	openDialog: [] as (string | undefined)[],
	saveTarget: undefined as any,
	written: [] as [any, string][],
	uriHandler: undefined as any,
	folders: [] as any[],
};

export function reset() {
	state.config = {};
	state.messages.length = 0;
	state.executed.length = 0;
	state.commands.clear();
	state.configListeners.length = 0;
	state.panels.length = 0;
	state.openDialog.length = 0;
	state.saveTarget = undefined;
	state.written.length = 0;
	state.uriHandler = undefined;
	state.folders = [];
}

const disposable = () => ({ dispose() {} });

function emitter() {
	const listeners: ((value?: any) => void)[] = [];
	const event = (listener: (value?: any) => void) => {
		listeners.push(listener);
		return { dispose: () => listeners.splice(listeners.indexOf(listener) >>> 0, 1) };
	};
	return { event, fire: (value?: any) => [...listeners].forEach(listener => listener(value)), listeners };
}

/** A webview panel: messages from the page go in with `send`, the host's come out in `posted`. */
function fakePanel(viewType: string, title: string, options: any) {
	const message = emitter(), view = emitter(), dispose = emitter();
	const panel = {
		viewType, title, options,
		visible: true,
		disposed: false,
		posted: [] as any[],
		webview: {
			html: '',
			cspSource: 'vscode-resource:',
			asWebviewUri: (uri: any) => ({ toString: () => 'webview:' + uri.fsPath }),
			postMessage: async (item: any) => (panel.posted.push(item), true),
			onDidReceiveMessage: message.event,
		},
		onDidChangeViewState: view.event,
		onDidDispose: dispose.event,
		reveal() {},
		dispose() {
			if (panel.disposed) return;
			panel.disposed = true;
			dispose.fire();
		},
		async send(item: any) {
			await Promise.all(message.listeners.map(listener => listener(item)));
		},
		setVisible(visible: boolean) {
			panel.visible = visible;
			view.fire({ webviewPanel: panel });
		},
		of: (type: string) => panel.posted.filter(item => item.type === type),
	};
	return panel;
}

export const vscode = {
	ViewColumn: { Active: -1, Beside: -2 },
	ProgressLocation: { Window: 10, Notification: 15 },
	Uri: {
		joinPath: (base: any, ...parts: string[]) => ({ fsPath: [base.fsPath, ...parts].join('/'), scheme: 'file' }),
		file: (fsPath: string) => ({ fsPath, scheme: 'file' }),
		parse: (value: string) => ({ fsPath: decodeURIComponent(value.replace(/^file:\/\//, '')), scheme: 'file' }),
	},
	commands: {
		registerCommand: (id: string, handler: any) => (state.commands.set(id, handler), disposable()),
		executeCommand: async (...args: any[]) => void state.executed.push(args),
	},
	workspace: {
		get workspaceFolders() { return state.folders; },
		getConfiguration: (section: string) => ({ get: (name: string) => state.config[`${section}.${name}`] }),
		onDidChangeConfiguration: (listener: (event: any) => void) => {
			state.configListeners.push(listener);
			return { dispose: () => state.configListeners.splice(state.configListeners.indexOf(listener) >>> 0, 1) };
		},
		fs: { writeFile: async (uri: any, bytes: Uint8Array) => void state.written.push([uri, new TextDecoder().decode(bytes)]) },
	},
	window: {
		createWebviewPanel: (viewType: string, title: string, _column: any, options: any) => {
			const panel = fakePanel(viewType, title, options);
			state.panels.push(panel);
			return panel;
		},
		showErrorMessage: async (text: string) => (state.messages.push(text), undefined),
		showOpenDialog: async () => {
			const next = state.openDialog.shift();
			return next ? [{ fsPath: next, scheme: 'file' }] : undefined;
		},
		showSaveDialog: async () => state.saveTarget,
		setStatusBarMessage: (text: string) => (state.messages.push(text), disposable()),
		withProgress: async (_options: any, task: () => any) => task(),
		registerUriHandler: (handler: any) => ((state.uriHandler = handler), disposable()),
	},
};

export function changeConfig(values: Record<string, unknown>) {
	Object.assign(state.config, values);
	for (const listener of [...state.configListeners]) listener({ affectsConfiguration: (section: string) => section === 'rscode.renderCompare' });
}
