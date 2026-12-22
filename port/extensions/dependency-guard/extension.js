'use strict';
// Dependency Guard: what the branch and the working tree added to the manifests and lockfiles, what is worth a look in
// it, and on request what the public registries know. It only reads: no package manager is ever run.
const vscode = require('vscode');
const path = require('path');
const { scanRepository } = require('./lib/repository');
const { arrange, ignoreKey, weightOf, SERIOUS } = require('./lib/compare');
const { privateRules, skipReason } = require('./lib/private');
const { createClient, onlineFindings, registryPage } = require('./lib/online');
const { report, hoverMarkdown, count } = require('./lib/report');
const { DependenciesProvider } = require('./lib/view');
const { guarded } = require('../agent-workspace/lib/notify');

const VIEW = 'rscode.newDependencies.view';
const CMD = name => `rscode.dependencyGuard.${name}`;
const FILES = '{package.json,package-lock.json,npm-shrinkwrap.json,pnpm-lock.yaml,yarn.lock,bun.lock,bun.lockb,Cargo.toml,Cargo.lock,pyproject.toml,*requirements*.txt,uv.lock,poetry.lock,go.mod,Package.swift,Package.resolved,Gemfile,Gemfile.lock,composer.json,composer.lock}';
const MANIFEST_FILES = '**/{package.json,Cargo.toml,pyproject.toml,*requirements*.txt,go.mod,Package.swift,Gemfile,composer.json}';
const IGNORED = 'ignored';
const ACCEPTED = 'onlineAccepted';
const SENT =
	'The names and versions of the added and changed packages, transitive ones too, are sent to their public registry (registry.npmjs.org, crates.io, pypi.org, proxy.golang.org, rubygems.org, packagist.org) and to api.osv.dev. Nothing else is sent. Packages of private scopes and registries are skipped.';

const answerKey = item => `${item.ecosystem}:${item.key}@${item.version ?? ''}`;
const empty = model => !model || !(model.added.length || model.major.length || model.transitive.length);

exports.activate = (context, { client = createClient(), delay = 800, startDelay = 3000 } = {}) => {
	const say = guarded(vscode.window);
	const folder = vscode.workspace.workspaceFolders?.[0];
	if (!folder || folder.uri.scheme !== 'file') {
		return;
	}
	const root = folder.uri.fsPath;
	const answers = new Map();
	const state = { model: undefined, online: item => answers.get(answerKey(item)) };
	let scanned;
	let running;
	let again = false;
	let timer;
	let disposed = false;

	const provider = new DependenciesProvider(state);
	const treeView = vscode.window.createTreeView(VIEW, { treeDataProvider: provider, showCollapseAll: true });
	const diagnostics = vscode.languages.createDiagnosticCollection('dependency-guard');
	const abort = new AbortController();

	const uriOf = file => vscode.Uri.file(path.join(scanned.root, file));

	/** The line that names the dependency, wherever an edit since the scan moved it. */
	function lineOf(document, item) {
		const names = [item.name, item.name.toLowerCase()];
		const has = line => line < document.lineCount && names.some(name => document.lineAt(line).text.toLowerCase().includes(name.toLowerCase()));
		if (has(item.line)) {
			return item.line;
		}
		for (let distance = 1; distance < 200; distance++) {
			if (item.line - distance >= 0 && has(item.line - distance)) {
				return item.line - distance;
			}
			if (has(item.line + distance)) {
				return item.line + distance;
			}
		}
		return Math.max(0, Math.min(item.line, document.lineCount - 1));
	}

	function publish() {
		if (disposed || !scanned) {
			return;
		}
		const ignored = new Set(context.workspaceState.get(IGNORED, []));
		state.model = arrange(scanned, ignored, item => {
			const answer = state.online(item);
			return answer && !answer.skipped ? onlineFindings(item, answer) : [];
		});
		const items = [...state.model.added, ...state.model.major];
		const files = new Map();
		for (const item of items) {
			const serious = item.findings.filter(found => found.weight >= SERIOUS);
			if (serious.length) {
				const found = files.get(item.file) ?? files.set(item.file, []).get(item.file);
				const diagnostic = new vscode.Diagnostic(
					new vscode.Range(item.line, 0, item.line, 1000),
					`${item.name}: ${serious.slice(0, 3).map(entry => entry.title.replace(/\?$/, '')).join(', ')}${serious.length > 3 ? `, ${serious.length - 3} more` : ''}`,
					vscode.DiagnosticSeverity.Warning,
				);
				diagnostic.source = 'Dependency Guard';
				diagnostic.code = serious[0].kind;
				found.push(diagnostic);
			}
		}
		diagnostics.clear();
		files.forEach((list, file) => diagnostics.set(uriOf(file), list));

		void vscode.commands.executeCommand('setContext', 'rscode.dependencyGuard.hasNew', !empty(state.model));
		void vscode.commands.executeCommand('setContext', 'rscode.dependencyGuard.hasIgnored', ignored.size > 0);
		const toCheck = [...items, ...state.model.transitive].filter(item => weightOf(item) >= SERIOUS).length;
		treeView.badge = toCheck ? { value: toCheck, tooltip: `${count(toCheck, 'new package')} to check` } : undefined;
		treeView.description = scanned.ref ? `since ${scanned.ref}` : 'not committed';
		const skipped = items.filter(item => state.online(item)?.skipped).length;
		const notes = [...scanned.problems.slice(0, 3), skipped ? `${count(skipped, 'private or non-registry package')} not checked online.` : ''];
		treeView.message = notes.filter(Boolean).join(' ') || undefined;
		provider.refresh();
	}

	/** One scan at a time; a change during it asks for one more. */
	function scan() {
		if (running) {
			again = true;
			return running;
		}
		running = (async () => {
			do {
				again = false;
				try {
					scanned = await scanRepository(root, { signal: abort.signal });
				} catch {
					// No repository, or no git: there is nothing to compare with.
					scanned = { root, added: [], major: [], transitive: [], problems: [], files: [] };
				}
				publish();
			} while (again && !disposed);
			running = undefined;
		})();
		return running;
	}

	function scheduleScan() {
		clearTimeout(timer);
		timer = setTimeout(() => void scan(), delay);
	}

	async function checkOnline() {
		await scan();
		if (empty(state.model)) {
			await vscode.window.showInformationMessage('No new dependencies to check.');
			return;
		}
		if (!context.workspaceState.get(ACCEPTED)) {
			const answer = await vscode.window.showInformationMessage('Check new dependencies online?', { modal: true, detail: SENT }, 'Check Online');
			if (answer !== 'Check Online') {
				return;
			}
			await context.workspaceState.update(ACCEPTED, true);
		}
		await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Checking new dependencies online', cancellable: true }, async (_progress, token) => {
			const cancel = new AbortController();
			token?.onCancellationRequested(() => cancel.abort());
			const signal = AbortSignal.any([abort.signal, cancel.signal]);
			const items = [...scanned.added, ...scanned.major];
			const transitive = scanned.transitive;
			const rules = await privateRules(scanned.root, [...new Set([...items, ...transitive].map(item => path.posix.dirname(item.file)))]);
			try {
				await Promise.all(
					items.map(async item => {
						const skipped = skipReason(rules, item);
						const answer = skipped ? { skipped } : await client.check(item, signal);
						answers.set(answerKey(item), answer);
						publish();
					}),
				);
				const open = transitive.filter(item => !skipReason(rules, { ...item, url: item.url ?? '' }));
				const ids = await client.batch(open, signal);
				const flagged = open.filter((_, i) => ids[i]?.length);
				for (const item of flagged.slice(0, 50)) {
					answers.set(answerKey(item), { vulns: await client.vulnerabilities(item, signal) });
				}
				publish();
			} catch (error) {
				if (!signal.aborted) {
					await say.showWarningMessage(`Dependency Guard could not finish the online check: ${error.message}`);
				}
			}
		});
	}

	const itemsAt = document => {
		if (!state.model || document.uri.scheme !== 'file') {
			return [];
		}
		return [...state.model.added, ...state.model.major].filter(item => uriOf(item.file).fsPath === document.uri.fsPath);
	};

	const watcher = vscode.workspace.createFileSystemWatcher(`**/${FILES}`);
	const changed = uri => /[\\/](node_modules|vendor|\.build)[\\/]/.test(uri.fsPath) || scheduleScan();

	context.subscriptions.push(
		treeView,
		diagnostics,
		watcher,
		{ dispose: () => ((disposed = true), clearTimeout(timer), abort.abort()) },
		watcher.onDidChange(changed),
		watcher.onDidCreate(changed),
		watcher.onDidDelete(changed),
		vscode.languages.registerHoverProvider(
			{ scheme: 'file', pattern: MANIFEST_FILES },
			{
				provideHover(document, position) {
					const item = itemsAt(document).find(item => lineOf(document, item) === position.line);
					return item && new vscode.Hover(new vscode.MarkdownString(hoverMarkdown(item, state.online(item))), document.lineAt(position.line).range);
				},
			},
		),
		vscode.commands.registerCommand(CMD('show'), async () => {
			await scan();
			if (empty(state.model)) {
				await vscode.window.showInformationMessage('No new dependencies.');
			} else {
				await vscode.commands.executeCommand(`${VIEW}.focus`);
			}
		}),
		vscode.commands.registerCommand(CMD('refresh'), scan),
		vscode.commands.registerCommand(CMD('checkOnline'), checkOnline),
		vscode.commands.registerCommand(CMD('openManifest'), async node => {
			const item = node?.item;
			if (!item?.file) {
				return;
			}
			const document = await vscode.workspace.openTextDocument(uriOf(item.file));
			const line = item.line === undefined ? 0 : lineOf(document, item);
			const range = document.lineAt(line).range;
			const editor = await vscode.window.showTextDocument(document, { preview: true });
			editor.selection = new vscode.Selection(range.start, range.start);
			// Centred, so sticky scroll does not cover the line.
			editor.revealRange(range, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
		}),
		vscode.commands.registerCommand(CMD('openRegistryPage'), node => {
			const url = node?.item && registryPage(node.item);
			return url ? vscode.env.openExternal(vscode.Uri.parse(url)) : undefined;
		}),
		vscode.commands.registerCommand(CMD('copyReport'), async () => {
			await scan();
			if (empty(state.model)) {
				await vscode.window.showInformationMessage('No new dependencies to report.');
				return;
			}
			await vscode.env.clipboard.writeText(report(state.model, state.online));
			vscode.window.setStatusBarMessage('Dependency report copied.', 3000);
		}),
		vscode.commands.registerCommand(CMD('ignoreFinding'), async node => {
			if (!node?.finding) {
				return;
			}
			const ignored = new Set(context.workspaceState.get(IGNORED, []));
			ignored.add(ignoreKey(node.item, node.finding));
			await context.workspaceState.update(IGNORED, [...ignored]);
			publish();
		}),
		vscode.commands.registerCommand(CMD('restoreIgnored'), async () => {
			await context.workspaceState.update(IGNORED, []);
			publish();
		}),
	);

	// A commit or a branch switch changes what is new without touching a file.
	async function watchGit() {
		const extension = vscode.extensions.getExtension('vscode.git');
		const api = extension && (extension.isActive ? extension.exports : await extension.activate())?.getAPI?.(1);
		if (!api || disposed) {
			return;
		}
		const watch = repository => {
			const at = () => `${repository.state.HEAD?.name} ${repository.state.HEAD?.commit}`;
			let head = at();
			context.subscriptions.push(
				repository.state.onDidChange(() => {
					if (at() !== head) {
						head = at();
						scheduleScan();
					}
				}),
			);
		};
		api.repositories.forEach(watch);
		context.subscriptions.push(api.onDidOpenRepository(watch));
	}

	// The badge can wait: the first scan stays out of the window's startup unless the view is already on screen.
	let started;
	const ready = new Promise(resolve => {
		started = () => void scan().then(resolve);
	});
	const startTimer = setTimeout(started, treeView.visible ? 0 : startDelay);
	context.subscriptions.push(
		{ dispose: () => clearTimeout(startTimer) },
		treeView.onDidChangeVisibility?.(event => event.visible && !scanned && void scan()) ?? { dispose() {} },
	);
	void watchGit().catch(() => {});
	// `brief` is read-only, for Pull Request Brief.
	return { ready, brief: (root, options) => require('./lib/brief').brief(root, { ignored: context.workspaceState.get(IGNORED, []), ...options }) };
};

exports.deactivate = () => {};
