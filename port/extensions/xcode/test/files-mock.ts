// What the project tree and the file commands need of the vscode module, added to the shared fake by vscode-mock.ts.
export function extend(vscode: any, state: any) {
	class EventEmitter {
		listeners: ((value: any) => void)[] = [];
		event = (listener: (value: any) => void) => (this.listeners.push(listener), { dispose() {} });
		fire(value: any) { this.listeners.forEach(listener => listener(value)); }
		dispose() {}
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
	});
	Object.assign(vscode.window, {
		createTreeView: (id: string, options: any) => (state.treeViews.set(id, options), { dispose() {} }),
	});
	Object.assign(vscode, {
		EventEmitter,
		TreeItem: class { constructor(readonly label: string, readonly collapsibleState: number) {} },
		ThemeIcon: Object.assign(class { constructor(readonly id: string) {} }, { Folder: { id: 'folder' } }),
	});
	vscode.Uri.file = (fsPath: string) => ({ fsPath, scheme: 'file', path: fsPath, toString: () => `file://${fsPath}` });
}
