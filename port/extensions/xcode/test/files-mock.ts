// What the project tree and the file commands need of the vscode module, added to the shared fake by vscode-mock.ts.
export function extend(vscode: any, state: any) {
	class EventEmitter {
		listeners: ((value: any) => void)[] = [];
		event = (listener: (value: any) => void) => {
			this.listeners.push(listener);
			return { dispose: () => { this.listeners = this.listeners.filter(item => item !== listener); } };
		};
		fire(value: any) { return Promise.all(this.listeners.map(listener => listener(value))); }
		dispose() { this.listeners.length = 0; }
	}
	const watcher = () => {
		const make = () => (listener: any) => ({ dispose() {} });
		return { onDidChange: make(), onDidCreate: make(), onDidDelete: make(), dispose() {} };
	};
	Object.assign(vscode.workspace, {
		createFileSystemWatcher: (glob: string) => (state.watchers.push(glob), watcher()),
		onDidCreateFiles: (listener: any) => (state.fileEvents.create.push(listener), { dispose() {} }),
		onDidDeleteFiles: (listener: any) => (state.fileEvents.delete.push(listener), { dispose() {} }),
		onDidRenameFiles: (listener: any) => (state.fileEvents.rename.push(listener), { dispose() {} }),
		textDocuments: [],
		applyEdit: async (edit: any) => { for (const [from, to] of edit.renames) require('node:fs').renameSync(from.fsPath, to.fsPath); return true; },
	});
	Object.defineProperty(vscode.workspace, 'workspaceFolders', { get: () => (state.folders ?? [{ uri: { fsPath: '/w' } }]).map((fsPath: any) => (typeof fsPath === 'string' ? { uri: { fsPath } } : fsPath)), configurable: true });
	// Prompts answer from `state.answer(kind, text, buttons)`; unset, they answer nothing (a dismissed notification).
	const ask = (kind: string) => async (text: string, ...rest: any[]) => {
		state.messages.push(text);
		const buttons = rest.filter(item => typeof item === 'string');
		return state.answer?.(kind, text, buttons);
	};
	const tree = () => state.treeViews.get('rscode.xcode.project');
	Object.defineProperty(vscode.window, 'activeTextEditor', { get: () => tree()?.editor, configurable: true });
	Object.assign(vscode.window, {
		onDidChangeActiveTextEditor: (listener: any) => tree().editors.event(listener),
		tabGroups: {
			get all() { return tree()?.groups ?? []; },
			get activeTabGroup() { return this.all[0]; },
			onDidChangeTabs: (listener: any) => tree().tabs.event(listener),
			onDidChangeTabGroups: (listener: any) => tree().tabGroups.event(listener),
		},
		showWarningMessage: ask('warning'),
		showErrorMessage: ask('error'),
		showInformationMessage: ask('info'),
		showQuickPick: async (items: any[], options: any) => (state.pick ? state.pick(items, options) : options?.canPickMany ? items.filter(item => item.picked) : items[0]),
		showInputBox: async (options: any) => state.input?.(options),
		showTextDocument: async (uri: any) => state.opened.push(uri.fsPath),
		createWebviewPanel: (type: string, title: string) => { const panel: any = { type, title, posted: [] as any[], disposeHandlers: [] as any[], webview: { html: '', cspSource: 'csp:', options: undefined, asWebviewUri: (uri: any) => ({ toString: () => `webview:${uri.fsPath}` }), postMessage: async (m: any) => panel.posted.push(m), onDidReceiveMessage: (listener: any) => { panel.receive = listener; return { dispose() {} }; } }, reveal() { panel.revealed = (panel.revealed ?? 0) + 1; }, onDidDispose: (h: any) => { panel.disposeHandlers.push(h); return { dispose() {} }; } }; state.panels.push(panel); return panel; },
		createTreeView: (id: string, options: any) => {
			const visibility = new EventEmitter();
			const view = {
				...options,
				visible: false, visibility, onDidChangeVisibility: visibility.event,
				editors: new EventEmitter(), tabs: new EventEmitter(), tabGroups: new EventEmitter(),
				reveals: [] as any[],
				async reveal(item: any, options: any) { this.reveals.push({ item, options }); },
				dispose() {},
			};
			state.treeViews.set(id, view);
			return view;
		},
	});
	Object.assign(vscode, {
		ViewColumn: { Active: -1 },
		EventEmitter,
		ConfigurationTarget: { Global: 1 },
		WorkspaceEdit: class { renames: any[] = []; renameFile(from: any, to: any) { this.renames.push([from, to]); } },
		TreeItem: class { constructor(readonly label: string, readonly collapsibleState: number) {} },
		ThemeColor: class { constructor(readonly id: string) {} },
		ThemeIcon: Object.assign(class { constructor(readonly id: string, readonly color?: { id: string }) {} }, { Folder: { id: 'folder' } }),
	});
	Object.assign(vscode.workspace.fs, {
		writeFile: async (uri: any, data: Uint8Array) => require('node:fs').writeFileSync(uri.fsPath, data),
		delete: async (uri: any) => { state.deleted.push(uri.fsPath); require('node:fs').rmSync(uri.fsPath, { recursive: true }); },
	});
	vscode.Uri.joinPath = (base: any, ...parts: string[]) => vscode.Uri.file([base.fsPath, ...parts].join('/'));
	vscode.Uri.file = (fsPath: string) => ({ fsPath, scheme: 'file', path: fsPath, toString: () => `file://${fsPath}` });
}
