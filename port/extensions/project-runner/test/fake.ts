// One fake of the editor, the disk and the tools, so CI needs no toolchain.
export function disk(files: Record<string, string>, modes: Record<string, number> = {}) {
	const all = new Map(Object.entries(files));
	const times = new Map<string, number>();
	const isDir = (path: string) => [...all.keys()].some(file => file.startsWith(path + '/'));
	return {
		all, times, modes,
		async list(dir: string) {
			const names = new Map<string, boolean>();
			for (const file of all.keys()) {
				if (!file.startsWith(dir + '/')) continue;
				const [name, ...rest] = file.slice(dir.length + 1).split('/');
				names.set(name, rest.length > 0);
			}
			return [...names].map(([name, folder]) => ({ name, isDirectory: () => folder }));
		},
		read: async (path: string, limit = 1 << 20) => (all.get(path) ?? '').slice(0, limit),
		async stat(path: string) {
			const file = all.has(path);
			return file || isDir(path) ? { isFile: () => file, mode: modes[path] ?? 0o644, mtimeMs: times.get(path) ?? 1 } : undefined;
		},
		write: async (path: string, text: string) => void all.set(path, text),
	};
}

export type Ran = { action: string; command: string; args: string[]; cwd: string; line: string };

export function editor(options: { folders?: string[]; debuggers?: string[]; trusted?: boolean } = {}) {
	const listeners = { start: new Set<any>(), process: new Set<any>(), end: new Set<any>() };
	const on = (set: Set<any>) => (listener: any) => (set.add(listener), { dispose: () => set.delete(listener) });
	const state = {
		trusted: options.trusted ?? true,
		folders: options.folders ?? ['/w'],
		debuggers: options.debuggers ?? ['lldb-dap', 'node'],
		file: undefined as string | undefined,
		ran: [] as Ran[],
		running: [] as any[],
		errors: [] as string[],
		commands: [] as [string, ...any[]][],
		keys: [] as boolean[],
		choice: undefined as string | undefined,
		picks: [] as string[][],
		/** A QuickPick that stays open until its token cancels. */
		holdPick: false,
		holdSave: false,
		memory: new Map<string, unknown>(),
		/** The exit code of a task, or 'hold' to leave it running. */
		exit: ((_ran: Ran) => 0) as (ran: Ran) => number | 'hold',
	};
	const end = (execution: any, exitCode: number | undefined) => {
		if (!state.running.includes(execution)) return;
		state.running.splice(state.running.indexOf(execution), 1);
		listeners.process.forEach(listener => listener({ execution, exitCode }));
		listeners.end.forEach(listener => listener({ execution }));
	};
	class Execution {
		constructor(readonly process: any, readonly args: any, readonly options: any) {}
	}
	const vscode = {
		ProcessExecution: Execution,
		ShellExecution: Execution,
		ShellQuoting: { Strong: 2 },
		TaskScope: { Workspace: 2 },
		TaskGroup: { Build: 'build' },
		TaskRevealKind: { Always: 1 },
		TaskPanelKind: { Dedicated: 2 },
		Task: class {
			group?: string;
			presentationOptions?: any;
			constructor(readonly definition: any, readonly scope: any, readonly name: string, readonly source: string, readonly execution: any, readonly problemMatchers: string[]) {}
		},
		EventEmitter: class {
			listeners: any[] = [];
			event = (listener: any) => (this.listeners.push(listener), { dispose() {} });
			fire(value: any) { this.listeners.forEach(listener => listener(value)); }
			dispose() {}
		},
		DebugAdapterInlineImplementation: class { constructor(readonly implementation: any) {} },
		CancellationTokenSource: class {
			listeners: (() => void)[] = [];
			token = { onCancellationRequested: (listener: () => void) => (this.listeners.push(listener), { dispose() {} }) };
			cancel() { this.listeners.forEach(listener => listener()); }
			dispose() {}
		},
		tasks: {
			get taskExecutions() { return [...state.running]; },
			async executeTask(task: any) {
				const { process: command, args, options } = task.execution;
				const ran = { action: task.definition.action, command, args, cwd: options.cwd, line: [command, ...args].join(' ') };
				const execution: any = { task, terminate: () => setTimeout(() => end(execution, undefined)) };
				state.ran.push(ran);
				state.running.push(execution);
				setTimeout(() => {
					if (!state.running.includes(execution)) return;
					listeners.start.forEach(listener => listener({ execution }));
					const code = state.exit(ran);
					if (code !== 'hold') end(execution, code);
				});
				return execution;
			},
			onDidStartTaskProcess: on(listeners.start),
			onDidEndTaskProcess: on(listeners.process),
			onDidEndTask: on(listeners.end),
		},
		commands: {
			async executeCommand(id: string, ...args: any[]) {
				if (id === 'setContext') state.keys.push(args[1]);
				else state.commands.push([id, ...args]);
			},
		},
		workspace: {
			get isTrusted() { return state.trusted; },
			get workspaceFolders() { return state.folders.map(fsPath => ({ uri: { fsPath, scheme: 'file' } })); },
			saveAll: () => state.holdSave ? new Promise<boolean>(() => {}) : Promise.resolve(true),
		},
		window: {
			get activeTextEditor() { return state.file ? { document: { uri: { fsPath: state.file, scheme: 'file' } } } : undefined; },
			async showErrorMessage(message: string, action?: string) {
				state.errors.push(message);
				return action;
			},
			async showQuickPick(items: any[], _options: unknown, token: any) {
				state.picks.push(items.map(item => item.label));
				if (state.holdPick) return new Promise(done => token.onCancellationRequested(() => done(undefined)));
				return state.choice === undefined ? items[0] : items.find(item => item.label === state.choice);
			},
		},
		get extensions() {
			return { all: [{ packageJSON: { contributes: { debuggers: state.debuggers.map(type => ({ type })) } } }] };
		},
	};
	const context = {
		workspaceState: { get: (key: string) => state.memory.get(key), update: async (key: string, value: unknown) => void state.memory.set(key, value) },
		subscriptions: [] as any[],
	};
	return { vscode, context, state, finish: (code = 0) => end(state.running[0], code) };
}

export const settle = () => new Promise(done => setTimeout(done, 15));
