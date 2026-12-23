'use strict';
// Already Exists: a new function, constant or type that the repository already has.
const path = require('node:path');
const { createHash } = require('node:crypto');

const SOURCE = 'Already Exists';
const SCHEME = 'already-exists';
const SELECTOR = ['javascript', 'javascriptreact', 'typescript', 'typescriptreact', 'python', 'rust', 'go', 'swift', 'kotlin', 'java'];
const IGNORED = 'alreadyExists.ignored';
const MAX_IGNORED = 500;
const MAX_DIAGNOSTICS = 100;
const DELAY = 700;
const CMD = name => `rscode.alreadyExists.${name}`;

const keyOf = ({ entry, other }) => createHash('sha1').update([entry.path, entry.name, other.path, other.name].join('\0')).digest('base64');

exports.activate = (context, vscode = require('vscode'), { delay = DELAY } = {}) => {
	const say = require('../agent-workspace/lib/notify').guarded(vscode.window);
	const { Index, check, readSource } = require('./lib/index');
	const { included } = require('./lib/rules');
	const { gitIn, mergeBase, changedFiles } = require('./lib/git');
	const { configure } = require('../agent-workspace/lib/git');
	const { message, request, clean } = require('./lib/text');

	const diagnostics = vscode.languages.createDiagnosticCollection('already-exists');
	const folders = new Map();
	const findings = new WeakMap();
	const snippets = new Map();
	let ignored = new Set(context.workspaceState.get(IGNORED, []));
	let timer;
	let controller;
	let running = Promise.resolve();
	const pending = new Set();

	const gitFor = (folder, signal) => {
		configure(vscode.workspace.getConfiguration('git').get('path'));
		return gitIn(folder.uri.fsPath, { signal });
	};

	function publish(folder, state) {
		const prefix = folder.uri.fsPath + path.sep;
		diagnostics.forEach(uri => {
			if (uri.fsPath.startsWith(prefix)) {
				diagnostics.delete(uri);
			}
		});
		const perFile = new Map();
		let count = 0;
		for (const finding of state.findings) {
			if (ignored.has(keyOf(finding)) || count >= MAX_DIAGNOSTICS) {
				continue;
			}
			count++;
			const { entry, other } = finding;
			const range = new vscode.Range(entry.line, entry.column, entry.line, entry.column + entry.name.length);
			const severity = finding.how === 'name' ? vscode.DiagnosticSeverity.Hint : vscode.DiagnosticSeverity.Information;
			const diagnostic = new vscode.Diagnostic(range, message(finding), severity);
			diagnostic.source = SOURCE;
			const there = vscode.Uri.file(path.join(folder.uri.fsPath, other.path));
			diagnostic.relatedInformation = [new vscode.DiagnosticRelatedInformation(new vscode.Location(there, new vscode.Position(other.line, other.column)), `${clean(other.name, 80)} is declared here`)];
			findings.set(diagnostic, { ...finding, folder });
			if (!perFile.has(entry.path)) {
				perFile.set(entry.path, []);
			}
			perFile.get(entry.path).push(diagnostic);
		}
		for (const [file, list] of perFile) {
			diagnostics.set(vscode.Uri.file(path.join(folder.uri.fsPath, file)), list);
		}
		return count;
	}

	async function runFolder(folder, signal) {
		let state = folders.get(folder.uri.fsPath);
		if (!state) {
			state = { index: new Index(folder.uri.fsPath), findings: [] };
			folders.set(folder.uri.fsPath, state);
		}
		state.findings = (await check(state.index, gitFor(folder, signal), signal)).findings;
		return publish(folder, state);
	}

	/** One check at a time; a newer one cancels the older. */
	function run(wanted) {
		controller?.abort();
		controller = new AbortController();
		const { signal } = controller;
		for (const folder of wanted) {
			pending.add(folder);
		}
		const next = running.then(async () => {
			let count = 0;
			for (const folder of [...pending]) {
				signal.throwIfAborted();
				count += await runFolder(folder, signal);
				pending.delete(folder);
			}
			return count;
		});
		running = next.catch(() => {});
		return next;
	}

	/** A file that was opened or saved starts a check only when the change touches it, unless the folder is already watched. */
	async function touched(document, saved) {
		if (document.uri.scheme !== 'file') {
			return;
		}
		const folder = vscode.workspace.getWorkspaceFolder(document.uri);
		if (!folder || folder.uri.scheme !== 'file') {
			return;
		}
		const file = path.relative(folder.uri.fsPath, document.uri.fsPath).split(path.sep).join('/');
		if (!included(file)) {
			return;
		}
		const known = folders.has(folder.uri.fsPath);
		if (known && !saved) {
			return;
		}
		if (!known) {
			const git = gitFor(folder);
			const changed = await changedFiles(git, await mergeBase(git));
			if (!changed.has(file)) {
				return;
			}
		}
		pending.add(folder);
		clearTimeout(timer);
		timer = setTimeout(() => run([]).catch(() => {}), delay);
	}

	async function checkCommand() {
		const wanted = (vscode.workspace.workspaceFolders ?? []).filter(folder => folder.uri.scheme === 'file');
		if (!wanted.length) {
			return vscode.window.showInformationMessage('Open a folder to check for existing code.');
		}
		try {
			const count = await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: 'Checking for existing code' }, () => run(wanted));
			if (!count) {
				return vscode.window.showInformationMessage('Nothing this change adds was found elsewhere.');
			}
			const show = 'Show Problems';
			if (await say.showInformationMessage(count === 1 ? '1 addition resembles existing code.' : `${count} additions resemble existing code.`, show) === show) {
				await vscode.commands.executeCommand('workbench.actions.view.problems');
			}
		} catch (error) {
			if (error.name !== 'AbortError') {
				await say.showWarningMessage(`Existing code was not checked: ${clean(error.message.split('\n')[0])}`);
			}
		}
	}

	/** The lines of one declaration as a document of its own, named after its file so it is highlighted. */
	async function snippet(folder, entry) {
		const text = await readSource(path.join(folder.uri.fsPath, entry.path)) ?? '';
		const lines = text.split('\n').slice(entry.start, entry.end + 1);
		const uri = vscode.Uri.from({ scheme: SCHEME, path: `/${clean(entry.name, 60)}/${entry.path}` });
		// Only the two sides of the latest few diffs are kept.
		snippets.delete(uri.toString());
		snippets.set(uri.toString(), lines.join('\n'));
		while (snippets.size > 10) {
			snippets.delete(snippets.keys().next().value);
		}
		return uri;
	}

	async function openSideBySide(finding) {
		const { folder, entry, other } = finding;
		const [existing, added] = [await snippet(folder, other), await snippet(folder, entry)];
		await vscode.commands.executeCommand('vscode.diff', existing, added, `${clean(other.name, 60)} (existing) ↔ ${clean(entry.name, 60)} (new)`);
	}

	async function sendToAgent(finding) {
		await vscode.commands.executeCommand('_isle.agents.attach', {
			label: `Similar Code: ${clean(finding.other.name, 80)} in ${clean(finding.other.path, 120)}`,
			text: request(finding),
			draft: 'Should this reuse the code that exists? Then point the callers at it and delete the copy.',
		});
	}

	async function copyRequest(finding) {
		await vscode.env.clipboard.writeText(request(finding));
		vscode.window.setStatusBarMessage('Request copied.', 3000);
	}

	async function ignore(finding) {
		ignored.add(keyOf(finding));
		ignored = new Set([...ignored].slice(-MAX_IGNORED));
		await context.workspaceState.update(IGNORED, [...ignored]);
		publish(finding.folder, folders.get(finding.folder.uri.fsPath));
	}

	const actions = {
		provideCodeActions(document, range, { diagnostics: shown }) {
			const result = [];
			for (const diagnostic of shown) {
				const finding = findings.get(diagnostic) ?? (diagnostic.source === SOURCE ? diagnostics.get(document.uri)?.map(d => findings.get(d)).find(f => f && f.entry.line === diagnostic.range.start?.line && message(f) === diagnostic.message) : undefined);
				if (!finding) {
					continue;
				}
				for (const [title, command] of [['Open Side by Side', 'openSideBySide'], ['Send to Agent', 'sendToAgent'], ['Copy Request for an Agent', 'copyRequest'], ['Ignore', 'ignore']]) {
					const action = new vscode.CodeAction(title, vscode.CodeActionKind.QuickFix);
					action.diagnostics = [diagnostic];
					action.command = { title, command: CMD(command), arguments: [finding] };
					result.push(action);
				}
			}
			return result;
		},
	};

	context.subscriptions.push(
		diagnostics,
		vscode.languages.registerCodeActionsProvider(SELECTOR.map(language => ({ language, scheme: 'file' })), actions, { providedCodeActionKinds: [vscode.CodeActionKind.QuickFix] }),
		vscode.workspace.registerTextDocumentContentProvider(SCHEME, { provideTextDocumentContent: uri => snippets.get(uri.toString()) ?? '' }),
		vscode.commands.registerCommand(CMD('check'), checkCommand),
		vscode.commands.registerCommand(CMD('openSideBySide'), openSideBySide),
		vscode.commands.registerCommand(CMD('sendToAgent'), sendToAgent),
		vscode.commands.registerCommand(CMD('copyRequest'), copyRequest),
		vscode.commands.registerCommand(CMD('ignore'), ignore),
		vscode.workspace.onDidOpenTextDocument(document => touched(document, false).catch(() => {})),
		vscode.workspace.onDidSaveTextDocument(document => touched(document, true).catch(() => {})),
		{
			dispose() {
				clearTimeout(timer);
				controller?.abort();
			},
		},
	);
	// The document whose opening activated the extension.
	for (const document of vscode.workspace.textDocuments) {
		void touched(document, false).catch(() => {});
	}
};
