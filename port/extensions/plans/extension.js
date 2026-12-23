'use strict';
// Plans: the Markdown files with task lists, which are being worked on and what comes next.
const path = require('node:path');
const { scan, Cache } = require('./lib/scan');
const { configure } = require('./lib/git');
const { PlanProvider } = require('./lib/view');
const { setChecked } = require('./lib/edit');
const { occurrence, locate } = require('./lib/parse');
const { nextStep, copyText } = require('./lib/agent');
const { parser, lensProvider, toggle, nextAt, foldFinished } = require('./lib/editor');

const VIEW = 'rscode.plans.view';
const QUIET = 700;
const keyOf = (plan, task) => ({ line: task.line, text: task.text, nth: occurrence(plan, task) });

exports.activate = (context, vscode = require('vscode'), now = Date.now) => {
	configure(vscode.workspace.getConfiguration('git').inspect?.('path')?.globalValue);
	const cache = new Cache();
	const planOf = parser();
	let plans = [];
	let running;
	let again = false;
	let timer;
	let watchers = [];
	let controller = new AbortController();

	const provider = new PlanProvider(vscode, () => plans, now);
	// Manual checkboxes: a tick must not cascade into the lines of other tasks.
	const view = vscode.window.createTreeView(VIEW, { treeDataProvider: provider, showCollapseAll: true, manageCheckboxStateManually: true });
	const folders = () => (vscode.workspace.workspaceFolders ?? []).filter(folder => folder.uri.scheme === 'file').slice(0, 8);

	function overlay(file) {
		const document = vscode.workspace.textDocuments.find(open => open.isDirty && open.uri.scheme === 'file' && open.uri.fsPath === file);
		return document?.getText();
	}

	async function load() {
		const { signal } = controller;
		const found = [];
		let omitted = 0;
		for (const folder of folders()) {
			const exclude = vscode.workspace.getConfiguration('files', folder.uri).get('exclude');
			const listFiles = async () => {
				const uris = await vscode.workspace.findFiles(new vscode.RelativePattern(folder, '**/*.{md,markdown}'), undefined, 2000);
				return uris.map(uri => path.relative(folder.uri.fsPath, uri.fsPath).split(path.sep).join('/'));
			};
			const result = await scan(folder.uri.fsPath, { cache, exclude, listFiles, overlay, now: now(), signal, trusted: vscode.workspace.isTrusted === true });
			found.push(...result.plans);
			omitted += result.omitted;
		}
		if (signal.aborted) {
			return;
		}
		plans = found;
		view.message = omitted ? `${omitted} Markdown files were not read.` : undefined;
		void vscode.commands.executeCommand('setContext', 'rscode.plans.state', plans.length ? 'ready' : 'empty');
		provider.refresh();
	}

	/** One scan at a time; a change seen while scanning asks for one more. */
	function refresh() {
		if (running) {
			again = true;
			return running;
		}
		running = (async () => {
			do {
				again = false;
				await vscode.window.withProgress({ location: { viewId: VIEW } }, load);
			} while (again);
		})().finally(() => {
			running = undefined;
		});
		return running;
	}

	function schedule() {
		if (view.visible) {
			clearTimeout(timer);
			timer = setTimeout(() => void refresh(), QUIET);
		}
	}

	function stop() {
		clearTimeout(timer);
		watchers.forEach(watcher => watcher.dispose());
		watchers = [];
	}

	function visibility() {
		if (!view.visible) {
			stop();
			return;
		}
		if (!watchers.length) {
			// Commits move evidence and ages, so git's refs are watched with the Markdown.
			watchers = folders().flatMap(folder => ['**/*.{md,markdown}', '.git/{HEAD,index}', '.git/refs/**'].map(glob => {
				const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(folder, glob));
				watcher.onDidCreate(schedule);
				watcher.onDidChange(schedule);
				watcher.onDidDelete(schedule);
				return watcher;
			}));
		}
		void refresh();
	}

	async function tick(items) {
		const byPlan = new Map();
		for (const [node, state] of items) {
			if (node.type === 'task') {
				const changes = byPlan.get(node.plan) ?? [];
				changes.push({ key: keyOf(node.plan, node.task), checked: state === vscode.TreeItemCheckboxState.Checked });
				byPlan.set(node.plan, changes);
			}
		}
		for (const [plan, changes] of byPlan) {
			if (!(await setChecked(vscode, provider.uri(plan), changes))) {
				void vscode.window.showWarningMessage('The plan changed and the task was not found. The list was read again.');
			}
		}
		await refresh();
	}

	/** From a tree row, a lens or the cursor of a Markdown editor. */
	async function findNextStep(target) {
		const editor = vscode.window.activeTextEditor;
		const uri = target?.plan ? provider.uri(target.plan) : target?.uri ?? editor?.document.uri;
		if (!uri) {
			return;
		}
		const document = await vscode.workspace.openTextDocument(uri);
		const plan = planOf(document);
		let task;
		if (target?.task) {
			task = locate(plan, keyOf(target.plan, target.task));
		} else if (target?.plan) {
			task = nextAt(plan, -1);
		} else {
			task = nextAt(plan, target?.line ?? editor.selection.active.line);
		}
		if (!task) {
			void vscode.window.showInformationMessage('There is no open step.');
			return;
		}
		return [vscode.workspace.asRelativePath(uri, false), document.getText(), plan, task];
	}

	async function copyNextStep(target) {
		const step = await findNextStep(target);
		if (step) {
			await vscode.env.clipboard.writeText(copyText(...step));
			void vscode.window.setStatusBarMessage('Next step copied', 3000);
		}
	}

	async function sendNextStep(target) {
		const step = await findNextStep(target);
		if (step) {
			const { request, text } = nextStep(...step);
			await vscode.commands.executeCommand('_isle.agents.attach', { label: `Plan: ${step[0].split('/').at(-1).slice(0, 100)}:${step[3].line + 1}`, text, draft: request });
		}
	}

	const command = (name, run) => vscode.commands.registerCommand(`rscode.plans.${name}`, run);
	context.subscriptions.push(
		view,
		view.onDidChangeVisibility(visibility),
		...(vscode.workspace.onDidGrantWorkspaceTrust ? [vscode.workspace.onDidGrantWorkspaceTrust(schedule)] : []),
		view.onDidChangeCheckboxState(event => tick(event.items)),
		vscode.languages.registerCodeLensProvider({ language: 'markdown' }, lensProvider(vscode, planOf)),
		vscode.workspace.onDidChangeTextDocument(event => {
			if (plans.some(plan => provider.uri(plan).fsPath === event.document.uri.fsPath)) {
				schedule();
			}
		}),
		command('refresh', refresh),
		command('copyNextStep', copyNextStep),
		command('sendNextStep', sendNextStep),
		command('toggleTask', () => toggle(vscode, planOf)),
		command('foldFinished', () => foldFinished(vscode, planOf)),
		command('revealLine', (uri, line) => vscode.commands.executeCommand('vscode.open', uri, { selection: new vscode.Range(line, 0, line, 0) })),
		{
			dispose: () => {
				controller.abort();
				stop();
			},
		},
	);
	visibility();
	// Read-only, for Pull Request Brief.
	return { brief: (folder, options) => require('./lib/brief').brief(folder, options) };
};
