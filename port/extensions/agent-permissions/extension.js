'use strict';
const fs = require('fs/promises');
const os = require('os');
const path = require('path');
const { scan } = require('./lib/scan');
const { collect } = require('./lib/repo');
const { tree, report, unseen } = require('./lib/tree');
const { removeRule, replaceRule } = require('./lib/edit');
const { words, parseRule } = require('./lib/rules');
const { inside } = require('./lib/files');
const { codeBlock, escapeMarkdown, visible } = require('./lib/text');
const { guarded } = require('../agent-workspace/lib/notify');

const VIEW = 'rscode.agentPermissions.view';
const SEEN = 'seen';
const WATCHED = '{.claude/**,.codex/**,.cursor/*.json,.vscode/{tasks,settings,mcp}.json,.devcontainer/**,.devcontainer.json,.mcp.json,.husky/*,.githooks/*}';

const MANAGED = process.platform === 'darwin' ? '/Library/Application Support/ClaudeCode/managed-settings.json'
	: process.platform === 'win32' ? 'C:\\Program Files\\ClaudeCode\\managed-settings.json' : '/etc/claude-code/managed-settings.json';

// Set by activate: tests hand in their own, the host has `require`.
let vscode;
let host;

const environment = () => ({
	home: host.home ?? os.homedir(), managed: host.managed ?? MANAGED, trusted: vscode.workspace.isTrusted,
	claudeHome: (host.env ?? process.env).CLAUDE_CONFIG_DIR || undefined, codexHome: (host.env ?? process.env).CODEX_HOME || undefined,
});

const folders = () => (vscode.workspace.workspaceFolders ?? []).filter(folder => folder.uri.scheme === 'file').map(folder => folder.uri.fsPath);

function treeItem(row) {
	const state = vscode.TreeItemCollapsibleState;
	const item = new vscode.TreeItem(row.label, row.children?.length ? (row.expanded ? state.Expanded : state.Collapsed) : state.None);
	item.id = row.id;
	item.description = row.description;
	item.iconPath = new vscode.ThemeIcon(row.icon, row.color ? new vscode.ThemeColor(row.color) : undefined);
	item.contextValue = row.context;
	if (row.tooltip) {
		const markdown = new vscode.MarkdownString();
		markdown.appendMarkdown([row.tooltip.title, ...row.tooltip.lines.filter(Boolean)].map(line => escapeMarkdown(line)).join('\n\n'));
		if (row.tooltip.code) {
			markdown.appendMarkdown(`\n\n${codeBlock(row.tooltip.code)}`);
		}
		item.tooltip = markdown;
	}
	if (row.open) {
		item.command = { command: 'rscode.agentPermissions.open', title: 'Open Rule', arguments: [row] };
	}
	return item;
}

/** Writes through a link and keeps the file's mode. */
async function replaceFile(file, text) {
	const target = await fs.realpath(file);
	const temporary = `${target}.${process.pid}.tmp`;
	await fs.writeFile(temporary, text, { mode: (await fs.stat(target)).mode, flag: 'wx' });
	await fs.rename(temporary, target);
}

async function edit(files, change) {
	const roots = await Promise.all(folders().map(root => fs.realpath(root)));
	for (const file of files) {
		// A link may have appeared since the scan.
		const root = roots.find(folder => inside(folder, file));
		if (root && !inside(root, await fs.realpath(file))) {
			throw new Error(`${file} is a link that leaves the folder. It was not changed.`);
		}
		if (vscode.workspace.textDocuments.some(document => document.isDirty && document.uri.fsPath === file)) {
			throw new Error(`${file} has unsaved changes. Save or revert it first.`);
		}
		// Read again: the list on screen may be older than the file.
		const after = change(await fs.readFile(file, 'utf8'));
		if (after !== undefined) {
			await replaceFile(file, after);
		}
	}
}

function activate(context, injected = {}) {
	host = injected;
	vscode = injected.vscode ?? require('vscode');
	const say = guarded(vscode.window);
	const changed = new vscode.EventEmitter();
	let rows = [];
	let models = [];
	let generation = 0;
	let timer;
	let latest;
	let pending = 0;
	let stale = true;

	const view = vscode.window.createTreeView(VIEW, {
		showCollapseAll: true,
		treeDataProvider: {
			onDidChangeTreeData: changed.event,
			getChildren: async row => {
				if (row) {
					return row.children ?? [];
				}
				if (stale) {
					// Showing the view starts a scan and asks for the rows at once: one scan serves both.
					await (pending ? latest : load());
				}
				return rows;
			},
			getTreeItem: treeItem,
		},
	});

	const seen = () => context.workspaceState.get(SEEN, {});
	const setBadge = perFolder => {
		const count = perFolder.reduce((sum, [root, items]) => sum + unseen(items, seen()[root]).length, 0);
		view.badge = count ? { value: count, tooltip: `${count} ${count === 1 ? 'thing' : 'things'} this repository runs that you have not seen` } : undefined;
	};

	/** The whole model, for a view that is, or is about to be, on screen. */
	function load() {
		const current = ++generation;
		const env = environment();
		const roots = folders();
		pending++;
		latest = Promise.all((roots.length ? roots : [env.home]).map(root => scan(root, env))).finally(() => pending--).then(found => {
			// A newer scan has started: this one's caller waits for that one.
			if (current !== generation) {
				return latest;
			}
			models = found;
			stale = false;
			rows = tree(models, seen());
			setBadge(models.map(model => [model.root, model.repo]));
			view.message = undefined;
		});
		return latest;
	}

	/** Behind a hidden view only what the badge counts is read. It never cancels a scan someone is waiting for. */
	async function count() {
		const env = environment();
		// What is on screen stays, for Mark as Seen; the next look reads it again.
		stale = true;
		setBadge(await Promise.all(folders().map(async root => {
			const real = await fs.realpath(root).catch(() => root);
			return [real, (await collect(real, env, [])).items];
		})));
	}

	const reload = async () => {
		try {
			await (view.visible ? load() : count());
		} catch (error) {
			view.message = `Permissions could not be read: ${visible(error.message)}`;
		}
		changed.fire();
	};
	const schedule = () => {
		clearTimeout(timer);
		timer = setTimeout(reload, 300);
	};

	const watch = () => {
		const env = environment();
		const patterns = [
			...folders().map(root => new vscode.RelativePattern(vscode.Uri.file(root), WATCHED)),
			new vscode.RelativePattern(vscode.Uri.file(env.claudeHome ?? path.join(env.home, '.claude')), 'settings.json'),
			new vscode.RelativePattern(vscode.Uri.file(env.codexHome ?? path.join(env.home, '.codex')), '{config.toml,rules/*.rules}'),
		];
		return patterns.map(pattern => {
			const watcher = vscode.workspace.createFileSystemWatcher(pattern);
			watcher.onDidCreate(schedule);
			watcher.onDidChange(schedule);
			watcher.onDidDelete(schedule);
			return watcher;
		});
	};
	let watchers = watch();

	const act = handler => async row => {
		try {
			await handler(row ?? view.selection[0]);
		} catch (error) {
			await say.showErrorMessage(visible(error.message));
		}
	};
	const commands = {
		refresh: reload,
		open: act(async row => {
			if (!row?.open?.path) {
				return;
			}
			const position = new vscode.Position(row.open.line, 0);
			await vscode.window.showTextDocument(vscode.Uri.file(row.open.path), { selection: new vscode.Range(position, position), preview: true });
		}),
		removeRule: act(async row => {
			const target = row?.rule;
			if (!target) {
				return;
			}
			const button = 'Remove Rule';
			const answer = await say.showWarningMessage(`Remove the allow rule ${visible(target.text)}?`,
				{ modal: true, detail: `The agent asks again before: ${words(parseRule(target.text))}.\n\nRemoved from:\n${target.files.join('\n')}` }, button);
			if (answer === button) {
				await edit(target.files, text => removeRule(text, target.text));
				await reload();
			}
		}),
		tighten: act(async row => {
			const target = row?.rule;
			if (!target?.narrower.length) {
				return;
			}
			const picked = await vscode.window.showQuickPick(
				target.narrower.map(rule => ({ label: rule, description: words(parseRule(rule)), picked: /git (status|diff|log)|test/.test(rule) })),
				{ canPickMany: true, title: `Tighten ${visible(target.text)}`, placeHolder: 'Keep only these; everything else asks again' });
			if (!picked?.length) {
				return;
			}
			const rules = picked.map(item => item.label);
			const button = 'Replace Rule';
			const answer = await say.showWarningMessage(`Replace ${visible(target.text)} with ${rules.length} narrower ${rules.length === 1 ? 'rule' : 'rules'}?`,
				{ modal: true, detail: `- ${visible(target.text)}\n${rules.map(rule => `+ ${rule}`).join('\n')}\n\nIn:\n${target.files.join('\n')}` }, button);
			if (answer === button) {
				await edit(target.files, text => replaceRule(text, target.text, rules));
				await reload();
			}
		}),
		copyReport: act(async () => {
			if (stale) {
				await load();
			}
			await vscode.env.clipboard.writeText(report(models, seen()));
			vscode.window.setStatusBarMessage('Permissions report copied', 3000);
		}),
		markSeen: act(async () => {
			// What is on screen is what was looked at, not what is on disk by now.
			const state = { ...seen() };
			for (const model of models) {
				state[model.root] = Object.fromEntries(model.repo.map(item => [item.id, item.hash]));
			}
			await context.workspaceState.update(SEEN, state);
			rows = tree(models, state);
			setBadge(models.map(model => [model.root, model.repo]));
			changed.fire();
		}),
	};

	context.subscriptions.push(
		view, changed,
		...Object.entries(commands).map(([name, handler]) => vscode.commands.registerCommand(`rscode.agentPermissions.${name}`, handler)),
		view.onDidChangeVisibility(event => event.visible && reload()),
		// A pull in a terminal may change only a script a hook runs, which no watcher above covers.
		vscode.window.onDidChangeWindowState(state => state.focused && schedule()),
		vscode.workspace.onDidChangeWorkspaceFolders(() => {
			watchers.forEach(watcher => watcher.dispose());
			watchers = watch();
			schedule();
		}),
		vscode.workspace.onDidGrantWorkspaceTrust(reload),
		{ dispose: () => { clearTimeout(timer); watchers.forEach(watcher => watcher.dispose()); } },
	);
	// Activated by a committed file: the badge has to be there before anyone opens the view.
	if (!view.visible) {
		schedule();
	}
}

module.exports = { activate, deactivate() {} };
