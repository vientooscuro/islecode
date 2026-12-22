'use strict';
// Project Setup: what keeps this folder from running, as a short list in the Agent Workspace. Checks run when the view
// or the command is used, and again when a file they read changes while the view shows.
const os = require('os');
const path = require('path');
const { runChecks } = require('./lib/checks');
const { missingFiles, copyFiles } = require('./lib/worktree');
const { addToEnv } = require('./lib/variables');
const { createGit } = require('./lib/run');
const { report } = require('./lib/report');
const { guarded } = require('../agent-workspace/lib/notify');

const VIEW = 'rscode.projectSetup.view';
const CMD = name => `rscode.projectSetup.${name}`;
const DISMISSED = 'dismissed';
// The files the checks read, at the root; creating node_modules or .venv counts too.
const WATCHED = /^(?:\.env(?:\..*)?|env\.example|example\.env|\.nvmrc|\.node-version|\.python-version|\.ruby-version|\.java-version|\.xcode-version|\.tool-versions|\.?mise\.toml|rust-toolchain(?:\.toml)?|go\.mod|global\.json|Gemfile|package\.json|package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|pyproject\.toml|requirements\.txt|uv\.lock|Podfile(?:\.lock)?|composer\.(?:json|lock)|Package\.(?:swift|resolved)|Cargo\.toml|(?:docker-)?compose\.ya?ml|Dockerfile.*|node_modules|\.venv|venv|vendor|Pods|\.build)$/;
const ICONS = { error: ['error', 'problemsErrorIcon.foreground'], warning: ['warning', 'problemsWarningIcon.foreground'], info: ['info', 'descriptionForeground'] };

function treeItem(vscode, node) {
	const { finding, item } = node;
	if (item) {
		const row = new vscode.TreeItem(item.label);
		row.description = item.description;
		row.iconPath = new vscode.ThemeIcon(item.file ? 'symbol-variable' : 'file');
		row.contextValue = 'item';
		if (item.file) {
			row.command = { command: CMD('openFile'), title: 'Open File', arguments: [node] };
		}
		return row;
	}
	const row = new vscode.TreeItem(finding.title, finding.items ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None);
	row.id = finding.id;
	row.description = finding.detail;
	const [icon, color] = ICONS[finding.severity];
	row.iconPath = new vscode.ThemeIcon(icon, new vscode.ThemeColor(color));
	const tooltip = new vscode.MarkdownString();
	tooltip.appendText(`${finding.title}\n${finding.detail}`);
	if (finding.action?.kind === 'terminal') {
		tooltip.appendCodeblock(finding.action.command, 'shell');
	}
	row.tooltip = tooltip;
	row.contextValue = `finding.${finding.action?.kind ?? 'none'}`;
	if (finding.file) {
		row.command = { command: CMD('openFile'), title: 'Open File', arguments: [node] };
	}
	return row;
}

// The API, the environment and the home folder are parameters so a test never reads the machine's own.
exports.activate = (context, vscode = require('vscode'), { env = process.env, home = os.homedir() } = {}) => {
	const say = guarded(vscode.window);
	const changed = new vscode.EventEmitter();
	const git = createGit(env);
	const contexts = context.subscriptions;
	let findings = [];
	let checked = false;
	let requested = false;
	let dirty = false;
	let running;
	let timer;
	let clean;

	const folder = () => {
		const first = vscode.workspace.workspaceFolders?.[0];
		return first?.uri.scheme === 'file' ? first : undefined;
	};
	const dismissed = () => new Set(context.workspaceState.get(DISMISSED, []));
	const shown = () => {
		const hidden = dismissed();
		return findings.filter(finding => !hidden.has(finding.id));
	};

	const view = vscode.window.createTreeView(VIEW, {
		showCollapseAll: false,
		treeDataProvider: {
			onDidChangeTreeData: changed.event,
			getTreeItem: node => treeItem(vscode, node),
			getChildren: node => node ? node.finding.items?.map(item => ({ finding: node.finding, item })) ?? [] : shown().map(finding => ({ finding })),
		},
	});

	const setClean = value => {
		if (clean !== value) {
			clean = value;
			void vscode.commands.executeCommand('setContext', 'rscode.projectSetup.clean', value);
		}
	};

	function render() {
		const rows = shown();
		const errors = rows.filter(finding => finding.severity === 'error').length;
		view.badge = errors ? { value: errors, tooltip: `${errors} setup ${errors === 1 ? 'problem' : 'problems'} to fix` } : undefined;
		view.message = vscode.workspace.isTrusted ? undefined : 'Restricted Mode: only static checks.';
		if (checked) {
			void vscode.commands.executeCommand('setContext', 'rscode.projectSetup.checked', true);
			void vscode.commands.executeCommand('setContext', 'rscode.projectSetup.dismissed', rows.length < findings.length);
			setClean(!rows.length && !requested);
		}
		changed.fire();
	}

	// One run at a time: a newer one cancels the older.
	function check() {
		const root = folder()?.uri.fsPath;
		running?.abort.abort();
		if (!root) {
			return Promise.resolve();
		}
		dirty = false;
		const abort = new AbortController();
		const promise = vscode.window.withProgress({ location: { viewId: VIEW } }, async () => {
			const result = await runChecks({ root, trusted: vscode.workspace.isTrusted, signal: abort.signal, env, home });
			if (abort.signal.aborted) {
				return;
			}
			findings = result.findings;
			checked = true;
			for (const failure of result.failed) {
				console.warn(`Project Setup: ${failure}`);
			}
			render();
		});
		running = { abort, promise };
		return promise;
	}

	function fileChanged(uri) {
		if (!WATCHED.test(path.basename(uri.fsPath))) {
			return;
		}
		dirty = true;
		clearTimeout(timer);
		timer = view.visible ? setTimeout(() => void check(), 800) : undefined;
	}

	const root = folder();
	if (root) {
		for (const pattern of ['*', 'node_modules/.package-lock.json', 'Pods/Manifest.lock']) {
			const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(root, pattern));
			contexts.push(watcher, watcher.onDidCreate(fileChanged), watcher.onDidChange(fileChanged), watcher.onDidDelete(fileChanged));
		}
	}

	const uriOf = file => vscode.Uri.joinPath(folder().uri, file);

	async function openFile(node) {
		const at = node?.item ?? node?.finding;
		if (!at?.file || !folder()) {
			return;
		}
		const position = new vscode.Position(Math.max(0, (at.line ?? 1) - 1), 0);
		await vscode.window.showTextDocument(uriOf(at.file), { selection: new vscode.Range(position, position), preview: true });
	}

	// The command is typed, not run: the person reads it and presses Enter.
	function runInTerminal(node) {
		const command = node?.finding.action?.command;
		if (!command || /[\x00-\x1f\x7f]/.test(command) || !folder()) {
			return;
		}
		const terminal = vscode.window.createTerminal({ name: 'Project Setup', cwd: folder().uri });
		terminal.show();
		terminal.sendText(command, false);
	}

	async function copyMissing() {
		if (!vscode.workspace.isTrusted) {
			void vscode.window.showInformationMessage('Trust the workspace to copy files from its main worktree.');
			return;
		}
		const root = folder()?.uri.fsPath;
		const result = root && await missingFiles(root, git);
		if (!result) {
			void vscode.window.showInformationMessage('This folder is not a linked worktree.');
			return;
		}
		if (!result.files.length) {
			void vscode.window.showInformationMessage('No ignored file of the main worktree is missing here.');
			return;
		}
		const items = result.files.map(file => ({
			label: file.path,
			description: [file.size < 1024 ? `${file.size} B` : `${Math.round(file.size / 1024)} KB`, file.ignored ? '' : 'not ignored on this branch'].filter(Boolean).join(' · '),
			picked: file.recommended && file.ignored,
		}));
		const picked = await vscode.window.showQuickPick(items, { canPickMany: true, title: 'Copy Missing Files from the Main Worktree', placeHolder: 'Choose the files to copy; nothing is overwritten' });
		if (!picked?.length) {
			return;
		}
		const { copied, failed } = await copyFiles(result, picked.map(item => item.label));
		if (failed.length) {
			void say.showWarningMessage(`Copied ${copied.length}, not ${failed.length}: ${failed.slice(0, 3).map(f => `${f.file} (${f.reason})`).join(', ')}`);
		} else {
			vscode.window.setStatusBarMessage(`Copied ${copied.length} ${copied.length === 1 ? 'file' : 'files'} from the main worktree`, 5000);
		}
		await check();
	}

	async function addVariables(node) {
		const names = node?.finding.action?.names;
		if (!names || !folder()) {
			return;
		}
		try {
			await addToEnv(folder().uri.fsPath, names);
		} catch (error) {
			void say.showErrorMessage(`Could not add to .env: ${error.message}`);
			return;
		}
		await vscode.window.showTextDocument(uriOf('.env'));
		await check();
	}

	async function copyReport() {
		if (!folder()) {
			return;
		}
		if (!checked || dirty) {
			await check();
		}
		await vscode.env.clipboard.writeText(report(folder().name, shown(), { trusted: vscode.workspace.isTrusted }));
		vscode.window.setStatusBarMessage('Setup report copied', 3000);
	}

	async function dismiss(node) {
		if (node?.finding) {
			await context.workspaceState.update(DISMISSED, [...dismissed(), node.finding.id].slice(-200));
			render();
		}
	}

	async function restore() {
		await context.workspaceState.update(DISMISSED, []);
		render();
	}

	const commands = {
		check: async () => {
			requested = true;
			setClean(false);
			await vscode.commands.executeCommand(`${VIEW}.focus`);
			await check();
		},
		refresh: () => check(),
		openFile,
		runInTerminal,
		copyMissingFiles: copyMissing,
		addToEnv: addVariables,
		copyReport,
		dismiss,
		restoreDismissed: restore,
	};
	contexts.push(view, changed,
		...Object.entries(commands).map(([name, handler]) => vscode.commands.registerCommand(CMD(name), handler)),
		view.onDidChangeVisibility(event => {
			if (event.visible && (!checked && !running || dirty)) {
				void check();
			}
		}),
		vscode.workspace.onDidGrantWorkspaceTrust(() => void check()),
		{ dispose: () => { clearTimeout(timer); running?.abort.abort(); } });
	if (view.visible) {
		void check();
	}
};
