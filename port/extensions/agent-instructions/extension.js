'use strict';
// Agent Instructions: what each coding agent loads in this workspace, checks of those files, and the editor help for
// them. Nothing runs before the view, a Markdown file or a command asks for it.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { buildModel, walk, within, posixPath } = require('./lib/model');
const { AGENTS, classify, agentName } = require('./lib/kinds');
const { plan, readers, totalTokens, flatten } = require('./lib/agents');
const { check } = require('./lib/checks');
const { manifests } = require('./lib/commands');
const git = require('./lib/git');
const { sharePlans, describe, apply } = require('./lib/share');
const { transcript } = require('./lib/transcript');
const { tree } = require('./lib/tree');
const editor = require('./lib/editor');
const { formatTokens } = require('./lib/tokens');
const { guarded } = require('../agent-workspace/lib/notify');

const VIEW = 'rscode.agentInstructions.view';
const CMD = name => `rscode.agentInstructions.${name}`;
const SOURCE = 'Agent Instructions';
const WATCH = '**/{AGENTS.md,AGENTS.override.md,CLAUDE.md,CLAUDE.local.md,SKILL.md,copilot-instructions.md,.cursorrules,*.mdc,*.instructions.md,.claude/rules/**/*.md}';

// Delete with its two uses once the workbench fetches the rows under expanded items after a full refresh
// (native/crates/app/src/workbench/tree_view.rs::fetch_tree_children). Until then it is told that the first row,
// which has none, changed, and that makes it ask.
function workAroundMissingTreeRefetch(changed) {
	let timers = [];
	const dispose = () => timers.forEach(clearTimeout);
	return {
		dispose,
		afterRoots: row => {
			dispose();
			timers = row ? [100, 700].map(delay => setTimeout(() => changed.fire(row), delay)) : [];
		},
	};
}

exports.activate = (context, vscode = require('vscode'), home = os.homedir()) => {
	const say = guarded(vscode.window);
	const folder = vscode.workspace.workspaceFolders?.[0];
	if (!folder || folder.uri.scheme !== 'file') {
		return;
	}
	const root = folder.uri.fsPath;
	const push = item => (context.subscriptions.push(item), item);
	const settings = () => {
		const config = vscode.workspace.getConfiguration('rscode.agentInstructions');
		return {
			claudeReadsAgentsMd: config.get('claudeReadsAgentsMd') ?? 'whenNoClaudeMd',
			largeFileTokens: config.get('largeFileTokens') ?? 6000,
			diagnostics: config.get('diagnostics') ?? true,
		};
	};
	const relative = uri => (uri?.scheme === 'file' && within(uri.fsPath, root) ? posixPath(path.relative(root, uri.fsPath)) : undefined);
	const openText = file => vscode.workspace.textDocuments.find(doc => doc.uri.scheme === 'file' && doc.uri.fsPath === file)?.getText();

	let model;
	let building;
	// The list of names is read again only when files appear or go.
	let walked;
	const load = () => (building ??= (async () => {
		walked ??= await walk(root);
		return (model = await buildModel(root, { home, openText, walked }));
	})().catch(error => {
		building = undefined;
		walked = undefined;
		throw error;
	}));
	const current = () => model ?? load();
	let active = '';
	const follow = input => {
		const rel = relative(input?.document.uri);
		// Keep the last real file while the focus is on output, settings or a diff.
		if (rel !== undefined) {
			active = rel;
		}
	};
	follow(vscode.window.activeTextEditor);

	const changed = push(new vscode.EventEmitter());
	const lensChanged = push(new vscode.EventEmitter());
	const diagnostics = push(vscode.languages.createDiagnosticCollection('agent-instructions'));
	let issues = new Map();
	let rows = [];

	const show = () => {
		const header = { id: 'active', kind: 'active', label: active ? path.posix.basename(active) : 'No File', description: 'active file', icon: 'target',
			tooltip: [active || 'Open a file of the workspace to see what its folder adds.'] };
		const next = tree(model, active, settings());
		return next.length ? [header, ...next] : next;
	};
	// The tree is redrawn only when its rows differ.
	const redraw = () => {
		if (model && JSON.stringify(show()) !== JSON.stringify(rows)) {
			changed.fire();
		}
	};
	const refetch = push(workAroundMissingTreeRefetch(changed));
	const provider = {
		onDidChangeTreeData: changed.event,
		getChildren: async row => {
			if (row) {
				return row.children;
			}
			start();
			await current();
			rows = show();
			refetch.afterRoots(rows[0]);
			return rows;
		},
		getTreeItem: row => {
			const State = vscode.TreeItemCollapsibleState;
			const item = new vscode.TreeItem(row.label, !row.children?.length ? State.None : row.kind === 'agent' || row.expanded ? State.Expanded : State.Collapsed);
			item.id = row.id;
			item.description = row.description;
			item.contextValue = row.context;
			item.iconPath = new vscode.ThemeIcon(row.icon, row.partial ? new vscode.ThemeColor('list.warningForeground') : undefined);
			const tooltip = new vscode.MarkdownString();
			// Paths come from the repository: appended as text, never as Markdown.
			row.tooltip.forEach(line => tooltip.appendText(line).appendMarkdown('  \n'));
			item.tooltip = tooltip;
			if (row.abs) {
				item.command = { command: 'vscode.open', title: 'Open', arguments: [vscode.Uri.file(row.abs)] };
			}
			return item;
		},
	};
	const view = push(vscode.window.createTreeView(VIEW, { treeDataProvider: provider, showCollapseAll: true }));

	const range = item => new vscode.Range(item.line, item.start, item.line, item.end);
	const validate = async built => {
		if (!settings().diagnostics) {
			diagnostics.clear();
			issues = new Map();
			return;
		}
		// Git reads the repository's own config, so it waits for trust.
		const trusted = vscode.workspace.isTrusted !== false;
		const found = await check({ ...built, exists: rel => fs.existsSync(path.join(root, rel)) }, {
			...settings(),
			manifests: await manifests(root, built.names),
			renames: trusted ? () => git.renames(root) : undefined,
			ignored: trusted ? paths => git.ignored(root, paths) : undefined,
		});
		if (built !== model) {
			return;
		}
		issues = new Map();
		for (const item of found) {
			const uri = vscode.Uri.file(path.join(root, item.file));
			const key = uri.toString();
			if (!issues.has(key)) {
				issues.set(key, { uri, items: [] });
			}
			const diagnostic = new vscode.Diagnostic(range(item), item.message, item.severity === 'hint' ? vscode.DiagnosticSeverity.Hint : vscode.DiagnosticSeverity.Warning);
			diagnostic.source = SOURCE;
			diagnostic.code = item.code;
			issues.get(key).items.push({ diagnostic, item });
		}
		diagnostics.clear();
		for (const { uri, items } of issues.values()) {
			diagnostics.set(uri, items.map(entry => entry.diagnostic));
		}
	};

	let timer;
	let running = Promise.resolve();
	const refresh = () => {
		clearTimeout(timer);
		timer = undefined;
		building = undefined;
		running = load().then(built => {
			redraw();
			lensChanged.fire();
			return validate(built);
		}).catch(error => console.error(`Agent Instructions: ${error.message}`));
		return running;
	};
	// The walk and the reads wait for the view, an instruction file or a command: any Markdown file activates.
	let started = false;
	const start = () => {
		if (!started) {
			started = true;
			running = load().then(validate).catch(error => console.error(`Agent Instructions: ${error.message}`));
		}
	};
	const schedule = () => {
		clearTimeout(timer);
		if (started || view.visible) {
			timer = setTimeout(refresh, 600);
		} else {
			model = building = undefined;
		}
	};
	push({ dispose: () => clearTimeout(timer) });

	const watcher = push(vscode.workspace.createFileSystemWatcher(WATCH));
	const moved = () => {
		walked = undefined;
		schedule();
	};
	watcher.onDidCreate(moved);
	watcher.onDidDelete(moved);
	watcher.onDidChange(schedule);
	const instruction = doc => {
		const rel = relative(doc.uri);
		return rel !== undefined && (classify(rel) || model?.files.has(rel)) ? rel : undefined;
	};
	push(vscode.workspace.onDidChangeTextDocument(event => instruction(event.document) !== undefined && schedule()));
	push(vscode.workspace.onDidSaveTextDocument(doc => (instruction(doc) !== undefined || /(package\.json|[Mm]akefile|[Jj]ustfile|Taskfile[\w.]*|config\.toml)$/.test(doc.uri.fsPath)) && schedule()));
	push(vscode.workspace.onDidCreateFiles(moved));
	push(vscode.workspace.onDidRenameFiles(moved));
	push(vscode.workspace.onDidDeleteFiles(moved));
	push(vscode.workspace.onDidChangeConfiguration(event => event.affectsConfiguration('rscode.agentInstructions') && schedule()));
	push(vscode.window.onDidChangeActiveTextEditor(input => {
		const before = active;
		follow(input);
		if (before !== active && view.visible) {
			redraw();
		}
	}));

	const selector = { scheme: 'file' };
	push(vscode.languages.registerDocumentLinkProvider(selector, {
		provideDocumentLinks: async doc => {
			const rel = instruction(doc);
			return rel === undefined ? [] : editor.links(await current(), rel, doc.getText())
				.map(item => new vscode.DocumentLink(range(item), vscode.Uri.file(path.join(root, item.target))));
		},
	}));
	push(vscode.languages.registerCompletionItemProvider(selector, {
		provideCompletionItems: async (doc, position) => {
			const rel = instruction(doc);
			if (rel === undefined) {
				return [];
			}
			const before = doc.lineAt(position.line).text.slice(0, position.character);
			return editor.completions(await current(), rel, before).map(item => {
				const completion = new vscode.CompletionItem(item.folder ? `${item.label}/` : item.label, item.folder ? vscode.CompletionItemKind.Folder : vscode.CompletionItemKind.File);
				completion.range = new vscode.Range(position.line, item.start, position.line, position.character);
				return completion;
			});
		},
	}, '`', '@', '/'));
	push(vscode.languages.registerCodeLensProvider(selector, {
		onDidChangeCodeLenses: lensChanged.event,
		provideCodeLenses: async doc => {
			const rel = instruction(doc);
			const title = rel === undefined ? undefined : editor.lens(await current(), rel, doc.getText(), settings());
			return title ? [new vscode.CodeLens(new vscode.Range(0, 0, 0, 0), { title, command: `${VIEW}.focus` })] : [];
		},
	}));
	push(vscode.languages.registerCodeActionsProvider(selector, {
		provideCodeActions: (doc, _range, actionContext) => {
			const known = issues.get(doc.uri.toString())?.items ?? [];
			return actionContext.diagnostics.filter(diagnostic => diagnostic.source === SOURCE).flatMap(diagnostic => {
				const entry = known.find(({ diagnostic: own }) => own.message === diagnostic.message && own.range.start.line === diagnostic.range.start.line);
				const fix = entry?.item.fix;
				if (!fix) {
					return [];
				}
				const action = new vscode.CodeAction(fix.title, vscode.CodeActionKind.QuickFix);
				action.diagnostics = [diagnostic];
				action.edit = new vscode.WorkspaceEdit();
				if (fix.removeLines) {
					action.edit.delete(doc.uri, new vscode.Range(fix.removeLines[0], 0, fix.removeLines[1] + 1, 0));
				} else if (fix.insert) {
					action.edit.insert(doc.uri, new vscode.Position(fix.insert.line, 0), fix.insert.text);
				} else {
					action.edit.replace(doc.uri, diagnostic.range, fix.text);
				}
				return [action];
			});
		},
	}, { providedCodeActionKinds: [vscode.CodeActionKind.QuickFix] }));

	const command = (name, handler) => push(vscode.commands.registerCommand(CMD(name), handler));
	command('refresh', () => {
		walked = undefined;
		return refresh();
	});
	command('copy', async row => {
		let agent = row?.agent;
		if (!agent) {
			const built = await current();
			const picked = await vscode.window.showQuickPick(AGENTS.map(({ id, name }) => {
				const { always } = plan(built, id, active, settings());
				return { label: name, description: `${formatTokens(totalTokens(always))} tokens · ${flatten(always).length} files`, id };
			}), { title: 'Copy What the Agent Sees', placeHolder: active ? `Agent, for ${active}` : 'Agent' });
			agent = picked?.id;
		}
		if (!agent) {
			return;
		}
		await refresh();
		const loaded = plan(model, agent, active, settings());
		await vscode.env.clipboard.writeText(transcript(agent, active, loaded));
		vscode.window.setStatusBarMessage(`Copied what ${agentName(agent)} sees: ${formatTokens(totalTokens(loaded.always))} tokens`, 5000);
	});
	command('share', async row => {
		const built = await current();
		const rel = row?.path ?? relative(vscode.window.activeTextEditor?.document.uri);
		const file = rel === undefined ? undefined : built.files.get(rel);
		if (!file) {
			return void vscode.window.showInformationMessage('Select an instruction file to share.');
		}
		const seen = readers(built, settings()).get(file);
		const choices = sharePlans(built, rel, AGENTS.map(agent => agent.id).filter(id => !seen.includes(id)));
		if (!choices.length) {
			return void say.showInformationMessage(`There is no link or import that would share ${rel}: its format is read by those agents only, or the other files already exist.`);
		}
		const choice = await vscode.window.showQuickPick(choices, { title: `Share ${rel} With Other Agents`, placeHolder: 'How to share it' });
		if (!choice) {
			return;
		}
		const confirm = choice.op.type === 'link' ? 'Create Link' : choice.op.type === 'create' ? 'Create File' : 'Add Line';
		if (await say.showWarningMessage(choice.label, { modal: true, detail: describe(choice.op) }, confirm) !== confirm) {
			return;
		}
		try {
			await apply(root, choice.op);
		} catch (error) {
			return void say.showErrorMessage(`Could not share ${rel}: ${error.message}`);
		}
		walked = undefined;
		await refresh();
	});

	// The first scan waits a tick, so that activation returns at once.
	const startIfNeeded = doc => instruction(doc) !== undefined && start();
	push(vscode.workspace.onDidOpenTextDocument?.(startIfNeeded) ?? { dispose() {} });
	timer = setTimeout(() => {
		if (view.visible) {
			start();
		} else {
			vscode.workspace.textDocuments.forEach(startIfNeeded);
		}
	}, 0);
	return { settled: () => running };
};

exports.deactivate = () => {};
