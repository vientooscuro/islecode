// One fake of the vscode module shared by the test files: modules load it once, so each file resets this state.
export const state = {
	trusted: true,
	config: {} as Record<string, unknown>,
	messages: [] as string[],
	executed: [] as string[],
	contextKeys: new Map<string, unknown>(),
	registered: new Map<string, (...args: any[]) => any>(),
	debugProviders: [] as { type: string; provider: any; kind: number }[],
	adapterFactories: new Map<string, any>(),
	controllers: [] as any[],
	sweetpad: undefined as any,
	found: [] as { fsPath: string }[],
	files: new Map<string, string>(),
	diagnostics: [] as [string, any[]][],
	watchers: [] as string[],
	folders: undefined as any,
	answer: undefined as any,
	pick: undefined as any,
	input: undefined as any,
	opened: [] as string[],
	panels: [] as any[],
	deleted: [] as string[],
	treeViews: new Map<string, any>(),
	fileEvents: { create: [] as any[], delete: [] as any[], rename: [] as any[] },
};

export function reset() {
	state.trusted = true;
	state.config = {};
	state.messages.length = 0;
	state.executed.length = 0;
	state.contextKeys.clear();
	state.registered.clear();
	state.debugProviders.length = 0;
	state.adapterFactories.clear();
	state.controllers.length = 0;
	state.sweetpad = undefined;
	state.found = [];
	state.files.clear();
	state.diagnostics.length = 0;
	state.watchers.length = 0;
	state.folders = state.answer = state.pick = state.input = undefined;
	state.opened.length = state.deleted.length = state.panels.length = 0;
	state.treeViews.clear();
	state.fileEvents.create.length = state.fileEvents.delete.length = state.fileEvents.rename.length = 0;
}

class Items {
	map = new Map<string, any>();
	get size() { return this.map.size; }
	add(item: any) { this.map.set(item.id, item); }
	replace(items: any[]) { this.map.clear(); items.forEach(item => this.add(item)); }
	get(id: string) { return this.map.get(id); }
	forEach(fn: (item: any) => void) { this.map.forEach(fn); }
	[Symbol.iterator]() { return this.map.entries(); }
}

class Position { constructor(readonly line: number, readonly character: number) {} }

export const vscode = {
	env: {} as { remoteName?: string },
	QuickPickItemKind: { Separator: -1 },
	commands: {
		registerCommand: (id: string, handler: any) => (state.registered.set(id, handler), { dispose() {} }),
		executeCommand: async (id: string, ...args: any[]) => {
			state.executed.push(id);
			if (id === 'setContext') state.contextKeys.set(args[0], args[1]);
		},
		getCommands: async () => ['sweetpad.build.launch'],
	},
	workspace: {
		get isTrusted() { return state.trusted; },
		workspaceFolders: [{ uri: { fsPath: '/w' } }],
		findFiles: async (glob: string) => (glob.includes('swift') ? [...state.files.keys()].map(fsPath => ({ fsPath })) : state.found),
		onDidChangeWorkspaceFolders: () => ({ dispose() {} }),
		onDidChangeConfiguration: () => ({ dispose() {} }),
		getConfiguration: (section: string) => ({ get: (name: string) => state.config[`${section}.${name}`] }),
		fs: { readFile: async (uri: { fsPath: string }) => Buffer.from(state.files.get(uri.fsPath) ?? '') },
	},
	window: {
		showWarningMessage: async (text: string) => (state.messages.push(text), undefined),
		showErrorMessage: async (text: string) => (state.messages.push(text), undefined),
		showInformationMessage: async (text: string) => (state.messages.push(text), undefined),
		showQuickPick: async (items: any[]) => items[0],
		createOutputChannel: () => ({ appendLine() {}, show() {} }),
		registerCustomEditorProvider: () => ({ dispose() {} }),
		withProgress: async (_: unknown, task: (progress: unknown, token: any) => Promise<any>) => task({}, { onCancellationRequested: () => ({ dispose() {} }) }),
	},
	languages: { createDiagnosticCollection: () => ({ clear() {}, set(uri: { fsPath: string }, list: any[]) { state.diagnostics.push([uri.fsPath, list]); } }) },
	Diagnostic: class { constructor(readonly range: any, readonly message: string, readonly severity: number) {} },
	DiagnosticSeverity: { Error: 0, Warning: 1 },
	extensions: { getExtension: (id: string) => (id === 'sweetpad.sweetpad' ? state.sweetpad : undefined) },
	DebugAdapterInlineImplementation: class { constructor(readonly implementation: any) {} },
	tasks: { taskExecutions: [] as any[], onDidStartTask: (_listener: (event: any) => void) => ({ dispose() {} }) },
	debug: {
		registerDebugConfigurationProvider: (type: string, provider: any, kind: number) => (state.debugProviders.push({ type, provider, kind }), { dispose() {} }),
		registerDebugAdapterDescriptorFactory: (type: string, factory: any) => (state.adapterFactories.set(type, factory), { dispose() { state.adapterFactories.delete(type); } }),
	},
	tests: {
		createTestController: (id: string, label: string) => {
			const events: any[] = [];
			const controller: any = {
				id, label, events, profiles: {} as Record<string, any>, items: new Items(), dispose() {},
				createTestItem: (itemId: string, itemLabel: string, uri?: unknown) => ({ id: itemId, label: itemLabel, get uri() { return uri; }, children: new Items() }),
				createRunProfile: (name: string, kind: number, handler: any) => (controller.profiles[name] = { name, kind, handler }),
				createTestRun: () => {
					const record = (kind: string) => (item: any, ...rest: any[]) => events.push([kind, item?.id, ...rest]);
					return { enqueued: record('enqueued'), started: record('started'), passed: record('passed'), failed: record('failed'), errored: record('errored'), skipped: record('skipped'), appendOutput: record('output'), addCoverage: (c: any) => events.push(['coverage', c]), end: () => events.push(['end']) };
				},
			};
			state.controllers.push(controller);
			return controller;
		},
	},
	DebugConfigurationProviderTriggerKind: { Initial: 1, Dynamic: 2 },
	ProgressLocation: { Notification: 15 },
	TestRunProfileKind: { Run: 1, Debug: 2, Coverage: 3 },
	TestRunRequest: class { constructor(readonly include?: any[], readonly exclude?: any[], readonly profile?: any) {} },
	CancellationTokenSource: class { token = { onCancellationRequested: () => ({ dispose() {} }) }; },
	TestMessage: class {
		location: any;
		constructor(readonly text: string) {}
		static diff(text: string, expected: string, actual: string) { return Object.assign(new (vscode.TestMessage as any)(text), { expectedOutput: expected, actualOutput: actual }); }
	},
	Uri: { file: (fsPath: string) => ({ fsPath }) },
	Position,
	Range: class { constructor(readonly startLine: number, readonly startCharacter: number, readonly endLine: number, readonly endCharacter: number) {} },
	Location: class { constructor(readonly uri: any, readonly position: any) {} },
	FileCoverage: class { constructor(readonly uri: any, readonly statementCoverage: any) {} },
	TestCoverageCount: class { constructor(readonly covered: number, readonly total: number) {} },
	StatementCoverage: class { constructor(readonly executed: number, readonly location: any) {} },
};

require('./files-mock').extend(vscode, state);
