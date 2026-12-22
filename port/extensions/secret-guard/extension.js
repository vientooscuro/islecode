'use strict';
// Secret Guard: a warning on every key, token or password that added lines bring into the repository.
// A value lives only for the length of one scan or fix: what is kept, and stored, is a salted hash of it.
const { notify } = require('../agent-workspace/lib/notify');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { git, configure } = require('../agent-workspace/lib/git');
const changes = require('./lib/changes');
const { scan } = require('./lib/detect');
const { moveToEnv, placeholder, variableName } = require('./lib/fix');
const { addToEnv } = require('./lib/env');

const CMD = command => `rscode.secretGuard.${command}`;
const CHECK = '_isle.secrets.check';
const SOURCE = 'Secret Guard';
const MAX_FINDINGS = 200;
const NOISY = /[\\/](\.git|node_modules|target|dist|build|\.venv)[\\/]/;

const count = (n, one) => `${n} ${one}${n === 1 ? '' : 's'}`;

let stop;

exports.activate = (context, vscode = require('vscode')) => {
	configure(vscode.workspace.getConfiguration('git').inspect('path')?.globalValue);
	let salt = context.workspaceState.get('salt');
	if (!salt) {
		salt = crypto.randomBytes(16).toString('hex');
		context.workspaceState.update('salt', salt);
	}
	const hash = value => crypto.createHash('sha256').update(salt).update(value).digest('hex');
	const allowed = new Set(context.workspaceState.get('allowed') ?? []);
	const diagnostics = vscode.languages.createDiagnosticCollection('secret-guard');
	const status = vscode.window.createStatusBarItem('rscode.secretGuard', vscode.StatusBarAlignment.Left, 50);
	status.name = SOURCE;
	status.command = CMD('show');
	const cache = new Map();
	const watched = new Map();
	let byFile = new Map();
	let staged = [];
	let unstaged = [];
	let timer;
	let running;
	let failed = false;
	let again = false;
	let disposed = false;
	const abort = new AbortController();

	/** A finding without its value. */
	const keep = (root, { value, ...finding }) => ({ ...finding, root, path: path.join(root, finding.file), hash: hash(value) });
	const unmarked = list => list.filter(finding => !allowed.has(finding.hash));

	async function repositories() {
		const roots = new Map();
		let failed = false;
		for (const folder of vscode.workspace.workspaceFolders ?? []) {
			if (folder.uri.scheme !== 'file' || !vscode.workspace.getConfiguration('secretGuard', folder.uri).get('enabled', true)) {
				continue;
			}
			const repository = await changes.repositoryOf(folder.uri.fsPath).catch(error => {
				failed = true;
				console.warn(`${SOURCE}: ${error.message.split('\n')[0]}`);
			});
			if (repository) {
				roots.set(repository.root, repository);
			}
		}
		return { found: [...roots.values()], failed };
	}

	/** Staging and commits change no file of the workspace, only the index and HEAD. */
	function watchGit(repositories) {
		for (const { gitDir } of repositories) {
			if (!watched.has(gitDir)) {
				try {
					const watcher = fs.watch(gitDir, (event, file) => (file === 'index' || file === 'HEAD') && schedule());
					watcher.on('error', () => {});
					watched.set(gitDir, watcher);
				} catch {
					// Saves and window focus still rescan.
				}
			}
		}
	}

	async function refresh() {
		const { found, failed: unread } = await repositories();
		watchGit(found);
		const nextStaged = [];
		const nextWorking = [];
		let nextFailed = unread;
		for (const { root } of found) {
			try {
				const index = await changes.staged(root, abort.signal);
				const tree = await changes.working(root, { signal: abort.signal, cache });
				nextStaged.push(...index.map(finding => keep(root, finding)));
				nextWorking.push(...tree.map(finding => keep(root, finding)));
				nextFailed ||= Boolean(index.incomplete || tree.incomplete);
			} catch (error) {
				nextFailed = true;
				// Git's message names paths and refs, never file contents.
				console.warn(`${SOURCE}: ${error.message.split('\n')[0]}`);
			}
		}
		if (disposed) {
			return;
		}
		failed = nextFailed;
		staged = unmarked(nextStaged);
		unstaged = unmarked(nextWorking);
		draw();
	}

	function draw() {
		byFile = new Map();
		for (const finding of unstaged) {
			byFile.set(finding.path, [...byFile.get(finding.path) ?? [], finding]);
		}
		diagnostics.clear();
		for (const [file, list] of byFile) {
			diagnostics.set(vscode.Uri.file(file), list.map(finding => {
				const range = new vscode.Range(finding.line, finding.start, finding.line, finding.end);
				const message = `${finding.what} in an added line${finding.doubtful ? ', but its checksum does not match' : ''}.`;
				const diagnostic = new vscode.Diagnostic(range, message, finding.doubtful ? vscode.DiagnosticSeverity.Information : vscode.DiagnosticSeverity.Warning);
				diagnostic.source = SOURCE;
				diagnostic.code = finding.id;
				return diagnostic;
			}));
		}
		if (staged.length) {
			status.text = `$(warning) ${count(staged.length, 'secret')} staged`;
			status.backgroundColor = staged.every(finding => finding.doubtful) ? undefined : new vscode.ThemeColor('statusBarItem.warningBackground');
			status.show();
		} else if (unstaged.length) {
			// The Commit window commits checked files without staging them, so changes count too.
			status.text = `$(warning) ${count(unstaged.length, 'secret')} in changes`;
			status.backgroundColor = undefined;
			status.show();
		} else if (failed) {
			// Silence would read as a clean result.
			status.text = '$(warning) Secrets not checked';
			status.backgroundColor = undefined;
			status.show();
		} else {
			status.hide();
		}
	}

	/** One scan at a time; a change during it asks for one more. */
	function settled() {
		if (running) {
			again = true;
			return running;
		}
		running = (async () => {
			do {
				again = false;
				await refresh();
			} while (again && !disposed);
		})().catch(error => {
			failed = true;
			console.warn(`${SOURCE}: ${error.message.split('\n')[0]}`);
			draw();
		}).finally(() => (running = undefined));
		return running;
	}

	function schedule(delay = 700) {
		if (!disposed) {
			clearTimeout(timer);
			timer = setTimeout(settled, delay);
		}
	}

	/** Where the finding is now: the file may have been edited since the scan. */
	function locate(document, finding) {
		const text = document.getText().split('\n').map((line, i) => ({ line: i, text: line.replace(/\r$/, '') }));
		const same = scan(text, finding.file).filter(one => hash(one.value) === finding.hash);
		const now = same.find(one => one.line === finding.line) ?? same[0];
		return now && { lines: text.map(one => one.text), now: { ...now, value: undefined } };
	}

	async function reveal(finding) {
		const document = await vscode.workspace.openTextDocument(vscode.Uri.file(finding.path));
		const now = locate(document, finding)?.now ?? finding;
		const range = new vscode.Range(now.line, now.start, now.line, now.end);
		await vscode.window.showTextDocument(document, { selection: range });
	}

	async function replace(document, edits) {
		const edit = new vscode.WorkspaceEdit();
		for (const one of edits) {
			edit.replace(document.uri, new vscode.Range(one.line, one.start, one.endLine ?? one.line, one.end), one.text);
		}
		if (!await vscode.workspace.applyEdit(edit)) {
			throw new Error('The file could not be edited.');
		}
		await document.save();
		schedule(0);
	}

	async function fix(finding, kind) {
		const document = await vscode.workspace.openTextDocument(vscode.Uri.file(finding.path));
		const where = locate(document, finding);
		if (!where) {
			notify(vscode.window, 'Warning', 'The value is no longer there.');
			return;
		}
		const restage = staged.some(one => one.path === finding.path && one.hash === finding.hash) ? ' Stage the file again: the index still holds the value.' : '';
		if (kind === 'placeholder') {
			await replace(document, placeholder(where.lines, finding.file, where.now));
			if (restage) {
				notify(vscode.window, 'Warning', restage.trim());
			}
			return;
		}
		const envFile = path.join(finding.root, '.env');
		if (vscode.workspace.textDocuments.some(one => one.isDirty && one.uri.fsPath === envFile)) {
			notify(vscode.window, 'Warning', 'Save .env first, then move the secret.');
			return;
		}
		let plan = moveToEnv(where.lines, finding.file, where.now);
		if (plan.reason) {
			notify(vscode.window, 'Warning', plan.reason);
			return;
		}
		// The value reaches .env first: a failure there leaves the source as it was.
		const name = await addToEnv(finding.root, plan.name, plan.value);
		if (name !== plan.name) {
			plan = moveToEnv(where.lines, finding.file, where.now, name);
		}
		await replace(document, plan.edits);
		notify(vscode.window, 'Information', restage ? `Moved to ${name}.${restage}` : `Moved to ${name}. Load .env when you run.`);
	}

	const guarded = run => (...args) => run(...args).catch(error => notify(vscode.window, 'Error', `${SOURCE}: ${error.message.split('\n')[0]}`));

	async function mark(finding) {
		allowed.add(finding.hash);
		await context.workspaceState.update('allowed', [...allowed]);
		staged = unmarked(staged);
		unstaged = unmarked(unstaged);
		draw();
	}

	const actions = {
		provideCodeActions(document, range, actionContext) {
			const own = actionContext.diagnostics.filter(diagnostic => diagnostic.source === SOURCE);
			return own.flatMap(diagnostic => {
				const finding = byFile.get(document.uri.fsPath)?.find(one => one.line === diagnostic.range.start.line && one.start === diagnostic.range.start.character);
				if (!finding) {
					return [];
				}
				const where = locate(document, finding);
				const action = (title, command, ...args) => {
					const result = new vscode.CodeAction(title, vscode.CodeActionKind.QuickFix);
					result.command = { command: CMD(command), title, arguments: [finding, ...args] };
					result.diagnostics = [diagnostic];
					return result;
				};
				const movable = where && !moveToEnv(where.lines, finding.file, where.now).reason;
				return [
					...(movable ? [action(`Move to .env and Reference ${variableName(where.lines[where.now.line], where.now)}`, 'fix', 'env')] : []),
					action('Replace With a Placeholder', 'fix', 'placeholder'),
					action('Not a Secret', 'allow'),
				];
			});
		},
	};

	async function show() {
		await settled();
		const isStaged = new Set(staged.map(finding => `${finding.path}\0${finding.hash}`));
		const rows = [
			...staged.map(finding => ({ finding, staged: true })),
			...unstaged.filter(finding => !isStaged.has(`${finding.path}\0${finding.hash}`)).map(finding => ({ finding, staged: false })),
		];
		if (failed) {
			notify(vscode.window, 'Warning', rows.length ? 'Not every repository could be checked: this list may be incomplete.' : 'Secrets not checked: Git could not read a repository.');
		}
		if (!rows.length) {
			if (!failed) {
				notify(vscode.window, 'Information', 'No secrets in the changes.');
			}
			return;
		}
		const unstage = { iconPath: new vscode.ThemeIcon('remove'), tooltip: 'Unstage File' };
		const pick = vscode.window.createQuickPick();
		pick.title = 'Secrets in Changes';
		pick.placeholder = 'Open one to fix it';
		pick.matchOnDescription = true;
		pick.items = rows.map(({ finding, staged }) => ({
			label: `${finding.file}:${finding.line + 1}`,
			description: `${finding.what}${finding.doubtful ? ' · checksum does not match' : ''}${staged ? ' · staged' : ''}`,
			buttons: staged ? [unstage] : [],
			finding,
		}));
		pick.onDidTriggerItemButton(guarded(async ({ item }) => {
			pick.hide();
			// The index alone changes; the file keeps what it holds.
			await git(item.finding.root, ['--literal-pathspecs', 'reset', '-q', '--', item.finding.file]);
			await settled();
		}));
		pick.onDidAccept(guarded(async () => {
			const [item] = pick.selectedItems;
			pick.hide();
			if (item) {
				await reveal(item.finding);
			}
		}));
		pick.onDidHide(() => pick.dispose());
		pick.show();
	}

	async function scanUnpushed() {
		const results = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Scanning commits not pushed', cancellable: true }, async (progress, token) => {
			const controller = new AbortController();
			token.onCancellationRequested(() => controller.abort());
			const out = { commits: 0, truncated: false, failed: false, rows: [] };
			const { found: roots, failed } = await repositories();
			out.failed = failed;
			for (const { root } of roots) {
				const { commits, limit, found } = await changes.unpushed(root, controller.signal);
				out.failed ||= Boolean(found.incomplete);
				out.commits += commits;
				out.truncated ||= commits > limit;
				for (const finding of found) {
					if (!allowed.has(hash(finding.value))) {
						const pushed = await changes.onRemote(root, finding.value, controller.signal);
						const { hash: commit, subject } = finding.commit;
						// A subject can quote the value too.
						const safe = scan([{ line: 0, text: subject }], '').length || subject.includes(finding.value) ? '' : subject;
						out.rows.push({ pushed, finding: keep(root, { ...finding, commit: { hash: commit, subject: safe } }) });
					}
				}
			}
			return out;
		});
		const scanned = `${count(results.commits, 'commit')} not pushed${results.truncated ? ', the newest of them scanned' : ''}`;
		if (results.failed) {
			notify(vscode.window, 'Warning', 'Not everything could be checked: a change was too large or Git could not read a repository.');
		}
		if (!results.rows.length) {
			if (!results.failed) {
				notify(vscode.window, 'Information', `No secrets in ${scanned}.`);
			}
			return results;
		}
		const picked = await vscode.window.showQuickPick(results.rows.map(({ finding, pushed }) => ({
			label: `${finding.file}:${finding.line + 1}`,
			description: `${finding.what} · ${finding.commit.hash} ${finding.commit.subject}`,
			detail: pushed ? 'Already on a remote branch: rotate it now.' : `${pushed === false ? 'Not found at the tips of remote branches' : 'Remote branches could not be checked'}, rotate if it was ever pushed.`,
			finding,
		})), { title: `${count(results.rows.length, 'secret')} in ${scanned}`, placeHolder: 'Open the file', matchOnDescription: true });
		if (picked) {
			await reveal(picked.finding).catch(() => notify(vscode.window, 'Information', 'The file is no longer there; the commit still holds the value.'));
		}
		return results;
	}

	/**
	 * What the app's Commit and Git windows and Push dialog ask before git runs (commit_check.rs). The answer has kinds and places only.
	 * An error means "not checked" to them, so none is swallowed here.
	 */
	async function check({ kind, root, tree, range } = {}, token) {
		if (typeof root !== 'string' || !path.isAbsolute(root) || (kind !== 'commit' && kind !== 'push')) {
			throw new Error('Unknown request.');
		}
		if (!vscode.workspace.getConfiguration('secretGuard', vscode.Uri.file(root)).get('enabled', true)) {
			return { findings: [], off: true };
		}
		const controller = new AbortController();
		const cancelled = token?.onCancellationRequested?.(() => controller.abort());
		const signal = AbortSignal.any([controller.signal, abort.signal]);
		try {
			const found = kind === 'commit' ? await changes.proposed(root, tree, range?.bases, signal) : await changes.inCommits(root, range?.commits, signal);
			const seen = new Set();
			const findings = [];
			for (const { value, file, line, what, doubtful, commit } of found) {
				const id = hash(value);
				// One value of one file is one finding, however many commits move it.
				const key = kind === 'push' ? `${file}\0${id}` : `${file}\0${line}\0${id}`;
				if (!allowed.has(id) && !seen.has(key)) {
					seen.add(key);
					findings.push({ severity: doubtful ? 'warn' : 'block', message: doubtful ? `Possible ${what}, wrong checksum` : what, path: file, line: line + 1, ...(commit && { commit: commit.hash }) });
				}
			}
			findings.sort((a, b) => (a.severity === 'warn') - (b.severity === 'warn'));
			return { findings: findings.slice(0, MAX_FINDINGS), ...(found.incomplete && { incomplete: true }) };
		} finally {
			cancelled?.dispose?.();
		}
	}

	const watcher = vscode.workspace.createFileSystemWatcher('**/*');
	const changed = uri => NOISY.test(uri.fsPath) || schedule();
	context.subscriptions.push(
		diagnostics, status, watcher,
		watcher.onDidChange(changed), watcher.onDidCreate(changed), watcher.onDidDelete(changed),
		vscode.workspace.onDidSaveTextDocument(() => schedule()),
		vscode.workspace.onDidChangeWorkspaceFolders(() => schedule()),
		vscode.workspace.onDidChangeConfiguration(event => event.affectsConfiguration('secretGuard') && schedule()),
		vscode.window.onDidChangeWindowState(state => state.focused && schedule()),
		vscode.languages.registerCodeActionsProvider({ scheme: 'file' }, actions, { providedCodeActionKinds: [vscode.CodeActionKind.QuickFix] }),
		vscode.commands.registerCommand(CHECK, check),
		vscode.commands.registerCommand(CMD('scanChanges'), guarded(show)),
		vscode.commands.registerCommand(CMD('show'), guarded(show)),
		vscode.commands.registerCommand(CMD('scanUnpushed'), guarded(scanUnpushed)),
		vscode.commands.registerCommand(CMD('forget'), guarded(async () => {
			allowed.clear();
			await context.workspaceState.update('allowed', []);
			await settled();
		})),
		vscode.commands.registerCommand(CMD('fix'), guarded(fix)),
		vscode.commands.registerCommand(CMD('allow'), guarded(mark)),
	);
	stop = () => {
		disposed = true;
		clearTimeout(timer);
		abort.abort();
		watched.forEach(watcher => watcher.close());
		watched.clear();
	};
	context.subscriptions.push({ dispose: stop });
	schedule(1500);
	return { settled };
};

exports.deactivate = () => stop?.();
