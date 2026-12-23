import { afterAll, expect, mock, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// The extension end to end against a fake vscode, real git in a scratch repository and a gh script that prints the
// recorded output and writes down each call.
const fixtures = join(import.meta.dir, 'fixtures');
const scratch = mkdtempSync(join(tmpdir(), 'ci-status-test-'));
const callsFile = join(scratch, 'gh-calls');
const gh = join(scratch, 'gh');
writeFileSync(
	gh,
	`#!/bin/sh
echo "$*" >> '${callsFile}'
if [ -f own-runs.json ]; then
  case "$*" in *"actions/runs?"*) cat own-runs.json; exit 0 ;; esac
fi
case "$*" in
  *"/logs"*) cat '${fixtures}/log-job.txt' ;;
  *"/jobs"*) cat '${fixtures}/jobs.json' ;;
  *"actions/runs"*) cat '${fixtures}/runs-branch.json' ;;
  *".default_branch"*) echo main ;;
  "run view"*) cat '${fixtures}/log.txt' ;;
esac
`,
);
chmodSync(gh, 0o755);
const ghCalls = () => (existsSync(callsFile) ? readFileSync(callsFile, 'utf8').trim().split('\n') : []);

function gitRepo(name: string, remote: string) {
	const dir = join(scratch, name);
	Bun.spawnSync(['git', 'init', '-q', dir]);
	Bun.spawnSync(['git', '-C', dir, 'remote', 'add', 'origin', remote]);
	return dir;
}

const state = {
	folder: '',
	focused: true,
	contextKeys: new Map<string, unknown>(),
	commands: new Map<string, (...args: any[]) => any>(),
	providers: new Map<string, any>(),
	treeViews: new Map<string, any>(),
	statusItems: [] as any[],
	warnings: [] as { text: string; modal: boolean }[],
	answer: undefined as string | undefined,
	infos: [] as string[],
	opened: [] as any[],
	external: [] as string[],
	problems: new Map<string, any[]>(),
	attached: [] as { label: string; text: string; draft: string }[],
	executed: [] as string[],
	clipboard: '',
	picks: [] as any[][],
};

class EventEmitter {
	listeners: ((value: any) => void)[] = [];
	event = (listener: (value: any) => void) => (this.listeners.push(listener), { dispose() {} });
	fire(value: any) { this.listeners.forEach(listener => listener(value)); }
	dispose() {}
}
const uri = (parts: { scheme: string; path: string; query?: string }) => ({ ...parts, query: parts.query ?? '', toString: () => `${parts.scheme}:${parts.path}?${parts.query ?? ''}` });
const none = { dispose() {} };

mock.module('vscode', () => ({
	EventEmitter,
	TreeItem: class { constructor(readonly label: string, readonly collapsibleState: number) {} },
	TreeItemCollapsibleState: { None: 0, Collapsed: 1 },
	ThemeIcon: class { constructor(readonly id: string, readonly color?: any) {} },
	ThemeColor: class { constructor(readonly id: string) {} },
	StatusBarAlignment: { Left: 1 },
	ProgressLocation: { Notification: 15 },
	QuickPickItemKind: { Separator: -1 },
	DiagnosticSeverity: { Error: 0 },
	Range: class { constructor(readonly startLine: number, readonly startColumn: number) {} },
	Diagnostic: class { constructor(readonly range: any, readonly message: string) {} },
	FoldingRange: class { constructor(readonly start: number, readonly end: number) {} },
	Uri: { from: uri, parse: (text: string) => ({ toString: () => text }), file: (fsPath: string) => ({ fsPath }) },
	env: { openExternal: async (target: any) => void state.external.push(target.toString()), clipboard: { writeText: async (text: string) => void (state.clipboard = text) } },
	languages: {
		setTextDocumentLanguage: async () => undefined,
		registerFoldingRangeProvider: () => none,
		createDiagnosticCollection: () => ({ set: (target: any, list: any[]) => void state.problems.set(target.fsPath, list), clear: () => state.problems.clear(), dispose: () => state.problems.clear() }),
	},
	extensions: { getExtension: () => undefined },
	commands: {
		registerCommand: (id: string, handler: any) => (state.commands.set(id, handler), none),
		getCommands: async () => ['islecode.agents.focus'],
		executeCommand: async (id: string, ...args: any[]) => {
			state.executed.push(id);
			if (id === '_isle.agents.attach') state.attached.push(args[0]);
			if (id === 'setContext') state.contextKeys.set(args[0], args[1]);
		},
	},
	workspace: {
		get workspaceFolders() { return [{ uri: { scheme: 'file', fsPath: state.folder } }]; },
		getConfiguration: () => ({ get: (name: string) => ({ ghPath: gh, notifyOnFailure: true, statusBar: true } as any)[name] }),
		registerTextDocumentContentProvider: (scheme: string, provider: any) => (state.providers.set(scheme, provider), none),
		onDidCloseTextDocument: () => none,
		onDidChangeConfiguration: () => none,
		openTextDocument: async (target: any) => target,
	},
	window: {
		state: { get focused() { return state.focused; } },
		onDidChangeWindowState: () => none,
		onDidCloseTerminal: () => none,
		createTreeView: (id: string, options: any) => {
			const view = { ...options, visible: true, message: undefined, description: '', onDidChangeVisibility: () => none, onDidCollapseElement: () => none, dispose() {} };
			state.treeViews.set(id, view);
			return view;
		},
		createStatusBarItem: (id: string) => {
			const item = { id, text: '', tooltip: '', shown: false, show() { this.shown = true; }, hide() { this.shown = false; }, dispose() {} };
			state.statusItems.push(item);
			return item;
		},
		showWarningMessage: async (text: string, ...rest: any[]) => (state.warnings.push({ text, modal: Boolean(rest[0]?.modal) }), state.answer),
		showErrorMessage: async () => undefined,
		showInformationMessage: async (text: string) => void state.infos.push(text),
		showQuickPick: async (items: any[]) => (state.picks.push(items), items.find(item => !item.kind)?.repo ? items[0] : undefined),
		setStatusBarMessage: () => none,
		withProgress: async (_: any, task: any) => task({ report() {} }, { isCancellationRequested: false, onCancellationRequested: () => none }),
		showTextDocument: async (document: any) => void state.opened.push(document),
	},
}));

const extension = await import('../extension.js');
const manifest = JSON.parse(readFileSync(join(import.meta.dir, '../package.json'), 'utf8'));

async function until(check: () => boolean, what: string) {
	for (let i = 0; i < 200 && !check(); i++) await new Promise(resolve => setTimeout(resolve, 10));
	expect([what, check()]).toEqual([what, true]);
}

function activate(folder: string) {
	state.folder = folder;
	state.contextKeys.clear();
	state.commands.clear();
	state.treeViews.clear();
	state.statusItems.length = 0;
	const context = { subscriptions: [] as { dispose(): void }[], workspaceState: { values: new Map(), get(key: string) { return this.values.get(key); }, async update(key: string, value: unknown) { this.values.set(key, value); } } };
	extension.activate(context);
	return context;
}

afterAll(() => rmSync(scratch, { recursive: true, force: true }));

test('every command the manifest names is registered, and every menu names a declared command', () => {
	const context = activate(gitRepo('commands', 'https://gitlab.com/example-org/widgets.git'));
	const declared = manifest.contributes.commands.map((command: any) => command.command).sort();
	expect([...state.commands.keys()].sort()).toEqual(declared);
	const used = Object.values(manifest.contributes.menus).flat().map((item: any) => item.command);
	expect(used.filter((id: string) => !declared.includes(id))).toEqual([]);
	expect(manifest.contributes.views.scm.map((view: any) => view.id)).toEqual([...state.treeViews.keys()]);
	context.subscriptions.forEach(item => item.dispose());
});

test('a folder whose remotes are not on GitHub shows nothing and runs no gh', async () => {
	const context = activate(gitRepo('gitlab', 'https://gitlab.com/example-org/widgets.git'));
	await until(() => state.contextKeys.get('rscode.ciStatus.active') === false, 'inactive');
	await new Promise(resolve => setTimeout(resolve, 50));
	expect(ghCalls()).toEqual([]);
	expect(state.statusItems[0].shown).toBe(false);
	context.subscriptions.forEach(item => item.dispose());
});

test('a GitHub folder shows its branch in the status bar and the tree, with logs, re-run and cancel', async () => {
	const folder = gitRepo('github', 'git@github.com:example-org/widgets.git');
	Bun.spawnSync(['git', '-C', folder, 'checkout', '-q', '-b', 'feature/login']);
	Bun.spawnSync(['git', '-C', folder, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'init']);
	const context = activate(folder);
	const status = state.statusItems[0];
	await until(() => status.text === '$(sync~spin) feature/login: CI', 'status text');
	expect(status.shown).toBe(true);
	expect(status.command).toBe('rscode.ciStatus.showView');
	expect(state.contextKeys.get('rscode.ciStatus.active')).toBe(true);
	expect(state.contextKeys.get('rscode.ciStatus.scope')).toBe('branch');
	expect(ghCalls()).toEqual(['api repos/example-org/widgets/actions/runs?per_page=20&exclude_pull_requests=true&branch=feature%2Flogin --jq ' + require('../lib/gh').RUNS_JQ]);

	const view = state.treeViews.get('rscode.ciStatus.runs');
	expect(view.description).toBe('Current Branch: feature/login');
	const runs = await view.treeDataProvider.getChildren();
	expect(runs.map((node: any) => node.run.id)).toEqual([9003, 9002, 9001]);
	const item = view.treeDataProvider.getTreeItem(runs[2]);
	expect([item.label, item.contextValue, item.iconPath.id]).toEqual(['Start login screen', 'run-failure', 'error']);
	expect(item.description).toMatch(/^CI #57 · feature\/login · pull_request · other-dev · 7m 30s · /);
	const jobs = await view.treeDataProvider.getChildren(runs[2]);
	const steps = await view.treeDataProvider.getChildren(jobs[0]);
	expect(steps.map((node: any) => view.treeDataProvider.getTreeItem(node).label)).toEqual(['Reading the log...', '1. Set up job', '2. Run tests', '3. Upload results']);

	// Opening the failed job read its log: the cause is a row above the steps, and the status bar names it.
	let rows: any[] = [];
	await until(() => (void view.treeDataProvider.getChildren(jobs[0]).then((next: any[]) => (rows = next)), rows[0]?.type === 'cause'), 'cause rows');
	const cause = view.treeDataProvider.getTreeItem(rows[0]);
	expect([cause.contextValue, cause.command.command]).toEqual(['cause', 'rscode.ciStatus.openCause']);
	await state.commands.get('rscode.ciStatus.copySummary')!(rows[0]);
	expect(state.clipboard).toContain('## CI failure: CI #57');
	await state.commands.get('rscode.ciStatus.sendToAgents')!(rows[0]);
	const [attached] = state.attached;
	expect([attached.label, attached.draft]).toEqual(['CI: CI #57 · build (macos)', 'Why did this CI run fail? Suggest a fix.']);
	expect(attached.text).toContain('## CI failure: CI #57');
	expect(state.infos).toEqual([]);
	await state.commands.get('rscode.ciStatus.showFailure')!();
	expect(state.picks.at(-1)!.map((item: any) => item.label)).toContain('Copy Failure Summary');

	await state.commands.get('rscode.ciStatus.viewFailedLog')!(jobs[0]);
	const document = state.opened.at(-1);
	expect([document.scheme, document.path]).toEqual(['ci-status', '/CI #57 - build (macos) (Failed Steps).log']);
	const provider = state.providers.get('ci-status');
	provider.provideTextDocumentContent(document);
	await until(() => provider.provideTextDocumentContent(document).includes('Error: Process completed with exit code 1.'), 'log text');
	expect(ghCalls().at(-1)).toBe('run view --job 7001 --log-failed -R example-org/widgets');

	await state.commands.get('rscode.ciStatus.openInBrowser')!(runs[2]);
	expect(state.external).toEqual(['https://github.com/example-org/widgets/actions/runs/9001']);

	const before = ghCalls().length;
	state.answer = undefined;
	await state.commands.get('rscode.ciStatus.rerunFailed')!(runs[2]);
	expect(state.warnings.at(-1)).toEqual({ text: 'Re-run the failed jobs of CI #57?', modal: true });
	expect(ghCalls().length).toBe(before);
	state.answer = 'Re-run Failed Jobs';
	await state.commands.get('rscode.ciStatus.rerunFailed')!(runs[2]);
	expect(ghCalls()).toContain('run rerun 9001 --failed -R example-org/widgets');
	state.answer = 'Cancel Run';
	await state.commands.get('rscode.ciStatus.cancel')!(runs[0]);
	expect(state.warnings.at(-1)).toEqual({ text: 'Cancel CI #58?', modal: true });
	expect(ghCalls()).toContain('run cancel 9003 -R example-org/widgets');

	await state.commands.get('rscode.ciStatus.showWholeRepository')!();
	expect(context.workspaceState.get('rscode.ciStatus.scope')).toBe('repository');
	expect(state.contextKeys.get('rscode.ciStatus.scope')).toBe('repository');
	expect(view.description).toBe('Whole Repository: main');
	context.subscriptions.forEach(item => item.dispose());
});

test('a failed run of the checked-out commit: the status bar names its first cause, Problems list it, a click opens the line', async () => {
	const folder = gitRepo('failed', 'https://github.com/example-org/widgets.git');
	mkdirSync(join(folder, 'src'));
	writeFileSync(join(folder, 'src/login.ts'), 'a\nb\nc\n');
	Bun.spawnSync(['git', '-C', folder, 'checkout', '-q', '-b', 'feature/login']);
	Bun.spawnSync(['git', '-C', folder, 'add', 'src']);
	const commit = (message: string) => Bun.spawnSync(['git', '-C', folder, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', message]);
	commit('one');
	const sha = Bun.spawnSync(['git', '-C', folder, 'rev-parse', 'HEAD']).stdout.toString().trim();
	writeFileSync(join(folder, 'own-runs.json'), JSON.stringify([{ id: 1, name: 'CI', run_number: 1, status: 'completed', conclusion: 'failure', head_branch: 'feature/login', head_sha: sha, created_at: '2026-01-02T03:00:00Z' }]));
	writeFileSync(join(folder, 'src/login.ts'), 'new\na\nb\nc\n');
	state.problems.clear();
	state.opened.length = 0;
	const context = activate(folder);
	const status = state.statusItems[0];
	await until(() => status.text === '$(error) feature/login: CI', 'failing status');
	await state.commands.get('rscode.ciStatus.showFailure')!();
	await until(() => state.problems.size === 1, 'problems');
	const [[file, problems]] = [...state.problems];
	expect([file.endsWith('src/login.ts'), problems[0].range.startLine, problems[0].source]).toEqual([true, 3, 'CI']);
	expect(status.tooltip).toContain("First cause: TS2322: Type 'string' is not assignable to type 'number'. - src/login.ts:4");

	const picked = state.picks.at(-1)!.find((item: any) => item.description?.startsWith('src/login.ts:4'));
	await picked.run();
	expect(state.opened.at(-1).fsPath.endsWith('src/login.ts')).toBe(true);

	// The commit moved on: its problems go.
	commit('two');
	await state.commands.get('rscode.ciStatus.refresh')!();
	await until(() => state.problems.size === 0, 'problems cleared');
	context.subscriptions.forEach(item => item.dispose());
});
