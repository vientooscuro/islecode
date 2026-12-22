'use strict';
// CI Status: the GitHub Actions runs of the workspace's repository in a status bar item and a tree under Source
// Control, for the checked-out branch or the whole repository. GitHub is reached through the GitHub CLI only.
const vscode = require('vscode');
const path = require('path');
const { git, findProgram } = require('../agent-workspace/lib/git');
const { createGh, MESSAGES } = require('./lib/gh');
const { Controller } = require('./lib/controller');
const { Poller } = require('./lib/poller');
const { LogStore, SCHEME, logLocation, stepFolds } = require('./lib/logs');
const { createExplain } = require('./lib/explain');
const { statusText } = require('./lib/model');
const { slug } = require('./lib/remotes');
const { guarded } = require('../agent-workspace/lib/notify');

const VIEW = 'rscode.ciStatus.runs';
const CMD = name => `rscode.ciStatus.${name}`;
const SCOPE_LABEL = { branch: 'Current Branch', repository: 'Whole Repository' };

const clamp = (value, min, max, fallback) => (Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback);

function settings() {
	const config = vscode.workspace.getConfiguration('rscode.ciStatus');
	return {
		hosts: ['github.com', ...(config.get('enterpriseHosts') ?? []).filter(host => typeof host === 'string' && host)],
		maxRuns: clamp(config.get('maxRuns'), 1, 100, 20),
		activeMs: clamp(config.get('pollIntervalInProgress'), 10, 3600, 30) * 1000,
		idleMs: clamp(config.get('pollIntervalIdle'), 30, 86400, 120) * 1000,
		logMaxBytes: clamp(config.get('logMaxSizeMB'), 1, 500, 10) * 1024 * 1024,
		notify: config.get('notifyOnFailure') ?? true,
		statusBar: config.get('statusBar') ?? true,
		problems: config.get('problems') ?? true,
		ghPath: config.get('ghPath') || 'gh',
	};
}

const execGit = (root, args) => git(root, args, { maxBuffer: 1024 * 1024, timeout: 15_000 });

const inside = (child, parent) => child === parent || child.startsWith(parent.endsWith(path.sep) ? parent : parent + path.sep);

exports.activate = context => {
	const say = guarded(vscode.window);
	const folder = vscode.workspace.workspaceFolders?.[0];
	if (!folder || folder.uri.scheme !== 'file') {
		return;
	}
	const root = folder.uri.fsPath;
	const disposables = context.subscriptions;
	// By an absolute path: a name alone could run a program of the folder.
	const ghPath = () => {
		const { ghPath: name } = settings();
		const found = path.isAbsolute(name) ? name : findProgram(process.platform === 'win32' ? `${name}.exe` : name);
		if (!found) {
			throw Object.assign(new Error('gh was not found.'), { code: 'ENOENT' });
		}
		return found;
	};
	const gh = createGh({ cwd: root, ghPath });
	let gitRepository;

	const currentBranch = async () => {
		if (gitRepository) {
			return gitRepository.state.HEAD?.name || undefined;
		}
		const name = (await execGit(root, ['rev-parse', '--abbrev-ref', 'HEAD']).catch(() => '')).trim();
		return name && name !== 'HEAD' ? name : undefined;
	};

	const controller = new Controller({
		gh,
		git: args => execGit(root, args),
		currentBranch,
		storage: context.workspaceState,
		settings,
		onChange: () => update(),
		onFailure: run => void notifyFailure(run),
	});
	const poller = new Poller({ refresh: () => controller.refresh(), intervals: () => settings() });
	let discovered;
	const explain = createExplain({
		gh,
		git: args => execGit(root, args),
		folder: root,
		controller,
		settings,
		head: async () => gitRepository?.state.HEAD?.commit ?? ((await execGit(root, ['rev-parse', 'HEAD']).catch(() => '')).trim() || undefined),
		ready: async () => {
			await discovered;
			if (controller.repo && !controller.loaded) {
				await poller.refreshNow();
			}
		},
		openLog: node => openLog(node, false),
		onChange: () => update(),
	});
	const provider = new (require('./lib/view').RunsProvider)(controller, Date.now, explain.failures);
	const treeView = vscode.window.createTreeView(VIEW, { treeDataProvider: provider, showCollapseAll: true });
	const status = vscode.window.createStatusBarItem('rscode.ciStatus', vscode.StatusBarAlignment.Left, 40);
	status.name = 'CI Status';
	status.command = CMD('showView');

	const logChanged = new vscode.EventEmitter();
	const logs = new LogStore({ gh, fire: key => logChanged.fire(vscode.Uri.parse(key)), maxBytes: () => settings().logMaxBytes });

	const contextKeys = new Map();
	const setContext = (key, value) => {
		if (contextKeys.get(key) !== value) {
			contextKeys.set(key, value);
			void vscode.commands.executeCommand('setContext', key, value);
		}
	};

	let disposed = false;
	function update() {
		if (disposed) {
			return;
		}
		const { choice, problem, scope, loaded } = controller;
		const active = choice.kind !== 'none';
		setContext('rscode.ciStatus.active', active);
		setContext('rscode.ciStatus.scope', scope);
		setContext('rscode.ciStatus.problem', problem && !loaded ? problem.kind : choice.kind === 'ask' ? 'selectRepository' : '');
		const summary = controller.summary();
		treeView.description = controller.repo ? `${SCOPE_LABEL[scope]}${summary.branch ? `: ${summary.branch}` : ''}` : '';
		// An error after runs were shown keeps them and says why they are old.
		treeView.message = problem ? problem.message : undefined;
		if (!active || !settings().statusBar) {
			status.hide();
		} else {
			if (choice.kind === 'ask') {
				Object.assign(status, { text: '$(github) CI: Select Repository', tooltip: 'Several remotes are on GitHub: select the repository of CI Status.' });
			} else if (problem && !loaded) {
				Object.assign(status, { text: '$(warning) CI', tooltip: problem.message });
			} else if (!loaded) {
				Object.assign(status, { text: '$(github) CI', tooltip: `CI Status: loading the runs of ${slug(controller.repo)}` });
			} else {
				const { text, tooltip } = statusText(scope, summary);
				const cause = summary.state === 'failure' && explain.firstCause(summary.run.id);
				Object.assign(status, { text, tooltip: `${tooltip}${cause ? `\nFirst cause: ${cause}` : ''}${problem ? `\n${problem.message}` : ''}\n${slug(controller.repo)}` });
			}
			status.show();
		}
		provider.refresh();
		updateActivity();
		void explain.sync();
	}

	function updateActivity() {
		const shown = treeView.visible || (settings().statusBar && controller.choice.kind !== 'none');
		poller.setActive(Boolean(controller.repo) && vscode.window.state.focused && shown);
	}

	async function notifyFailure(run) {
		if (!settings().notify) {
			return;
		}
		const why = 'Show CI Failure';
		const failed = 'View Failed Steps Log';
		const browser = 'Open in Browser';
		const choice = await say.showErrorMessage(`${run.workflow} #${run.number} failed on ${run.branch}: ${run.title}`, why, failed, browser);
		if (choice === why) {
			await explain.showFailure();
		} else if (choice === failed) {
			await openLog({ type: 'run', run }, true);
		} else if (choice === browser) {
			await vscode.env.openExternal(vscode.Uri.parse(run.url));
		}
	}

	/** gh's sign-in and install hints, as a notification with the button that helps. */
	async function showProblem(error) {
		if (error.kind === 'signedOut') {
			if ((await say.showWarningMessage(MESSAGES.signedOut, 'Sign In')) === 'Sign In') {
				await vscode.commands.executeCommand(CMD('signIn'));
			}
		} else if (error.kind === 'missing') {
			if ((await say.showWarningMessage(MESSAGES.missing, 'Install GitHub CLI')) === 'Install GitHub CLI') {
				await vscode.commands.executeCommand(CMD('installGh'));
			}
		} else {
			await say.showErrorMessage(error.message);
		}
	}

	async function openLog(node, failed) {
		if (!node?.run || !controller.repo) {
			return;
		}
		const job = node.job;
		const title = job ? `${node.run.workflow} #${node.run.number} - ${job.name}` : `${node.run.workflow} #${node.run.number}`;
		const { path: logPath, query } = logLocation({ repo: controller.repo, runId: node.run.id, jobId: job?.id, failed, title });
		const document = await vscode.workspace.openTextDocument(vscode.Uri.from({ scheme: SCHEME, path: logPath, query }));
		await vscode.window.showTextDocument(document, { preview: true });
		vscode.languages.setTextDocumentLanguage(document, 'log').then(undefined, () => {});
	}

	async function confirmAndRun(node, { question, action, run, done }) {
		if (!node?.run || !controller.repo) {
			return;
		}
		const answer = await say.showWarningMessage(question(node.run), { modal: true }, action);
		if (answer !== action) {
			return;
		}
		try {
			await run(controller.repo, node.run.id);
			say.showInformationMessage(done(node.run));
		} catch (error) {
			await showProblem(error);
		}
		await poller.refreshNow();
	}

	async function selectRepository() {
		const candidates = controller.candidates();
		if (!candidates.length) {
			await vscode.window.showInformationMessage('No remote of this folder is on GitHub.');
			return;
		}
		const items = candidates.map(repo => ({ label: slug(repo), description: `${repo.remote}${repo.host === 'github.com' ? '' : ` (${repo.host})`}`, repo }));
		const picked = await vscode.window.showQuickPick(items, { placeHolder: 'The GitHub repository of CI Status' });
		if (picked) {
			await controller.pickRepository(slug(picked.repo));
			// The first pick turns polling on, which refreshes already.
			await (poller.running ?? poller.refreshNow());
		}
	}

	async function setScope(scope) {
		await controller.setScope(scope);
		await poller.refreshNow();
	}

	let signInTerminal;
	disposables.push(
		treeView,
		status,
		logChanged,
		{ dispose: () => ((disposed = true), poller.dispose(), logs.dispose(), explain.dispose()) },
		vscode.languages.registerFoldingRangeProvider({ scheme: SCHEME }, { provideFoldingRanges: document => stepFolds(document.getText().split('\n')).map(fold => new vscode.FoldingRange(fold.start, fold.end)) }),
		// Closing a failure stops the download of its log.
		treeView.onDidCollapseElement(({ element }) => explain.failures.cancel({ jobId: element.job?.id, runId: element.type === 'run' ? element.run.id : undefined })),
		vscode.commands.registerCommand(CMD('showFailure'), () => explain.showFailure()),
		vscode.commands.registerCommand(CMD('openCause'), node => explain.openCause(node)),
		vscode.commands.registerCommand(CMD('copySummary'), node => explain.copySummary(node)),
		vscode.commands.registerCommand(CMD('sendToAgents'), node => explain.sendToAgents(node)),
		vscode.workspace.registerTextDocumentContentProvider(SCHEME, { onDidChange: logChanged.event, provideTextDocumentContent: uri => logs.text(uri.toString(), uri.query) }),
		vscode.workspace.onDidCloseTextDocument(document => document.uri.scheme === SCHEME && logs.close(document.uri.toString())),
		treeView.onDidChangeVisibility(() => updateActivity()),
		vscode.window.onDidChangeWindowState(() => updateActivity()),
		vscode.window.onDidCloseTerminal(terminal => {
			if (terminal === signInTerminal) {
				signInTerminal = undefined;
				void poller.refreshNow();
			}
		}),
		vscode.workspace.onDidChangeConfiguration(event => {
			if (event.affectsConfiguration('rscode.ciStatus.enterpriseHosts')) {
				void controller.discover().then(() => poller.refreshNow());
			} else if (event.affectsConfiguration('rscode.ciStatus')) {
				poller.reschedule();
				update();
			}
		}),
		vscode.commands.registerCommand(CMD('refresh'), async () => {
			if (controller.choice.kind === 'ask') {
				return selectRepository();
			}
			await poller.refreshNow();
			if (controller.problem && ['signedOut', 'missing'].includes(controller.problem.kind)) {
				await showProblem(controller.problem);
			}
		}),
		vscode.commands.registerCommand(CMD('showView'), () => vscode.commands.executeCommand(`${VIEW}.focus`)),
		vscode.commands.registerCommand(CMD('showCurrentBranch'), () => setScope('branch')),
		vscode.commands.registerCommand(CMD('showWholeRepository'), () => setScope('repository')),
		vscode.commands.registerCommand(CMD('selectScope'), async () => {
			const items = Object.entries(SCOPE_LABEL).map(([scope, label]) => ({ label, scope, description: scope === controller.scope ? 'Current' : undefined }));
			const picked = await vscode.window.showQuickPick(items, { placeHolder: 'The runs CI Status shows' });
			if (picked) {
				await setScope(picked.scope);
			}
		}),
		vscode.commands.registerCommand(CMD('selectRepository'), selectRepository),
		vscode.commands.registerCommand(CMD('signIn'), () => {
			signInTerminal ??= vscode.window.createTerminal({ name: 'GitHub CLI', cwd: root });
			signInTerminal.show();
			signInTerminal.sendText('gh auth login');
		}),
		vscode.commands.registerCommand(CMD('installGh'), () => vscode.env.openExternal(vscode.Uri.parse('https://cli.github.com'))),
		vscode.commands.registerCommand(CMD('viewLog'), node => openLog(node, false)),
		vscode.commands.registerCommand(CMD('viewFailedLog'), node => openLog(node, true)),
		vscode.commands.registerCommand(CMD('openInBrowser'), node => {
			const url = node?.job?.url || node?.run?.url;
			return url ? vscode.env.openExternal(vscode.Uri.parse(url)) : undefined;
		}),
		vscode.commands.registerCommand(CMD('rerunFailed'), node =>
			confirmAndRun(node, {
				question: run => `Re-run the failed jobs of ${run.workflow} #${run.number}?`,
				action: 'Re-run Failed Jobs',
				run: (repo, id) => gh.rerunFailed(repo, id),
				done: run => `Re-running the failed jobs of ${run.workflow} #${run.number}.`,
			}),
		),
		vscode.commands.registerCommand(CMD('cancel'), node =>
			confirmAndRun(node, {
				question: run => `Cancel ${run.workflow} #${run.number}?`,
				action: 'Cancel Run',
				run: (repo, id) => gh.cancel(repo, id),
				done: run => `Cancelling ${run.workflow} #${run.number}.`,
			}),
		),
	);

	// The built-in git extension tells of a branch switch and a remote change at once; without it the branch is read
	// with git at each refresh and the remotes once.
	async function watchGit() {
		const extension = vscode.extensions.getExtension('vscode.git');
		if (!extension) {
			return;
		}
		const api = (extension.isActive ? extension.exports : await extension.activate())?.getAPI?.(1);
		if (!api || disposed) {
			return;
		}
		const remotesOf = repository => repository.state.remotes.map(remote => `${remote.name} ${remote.fetchUrl}`).join('\n');
		const watch = repository => {
			if (gitRepository || !inside(root, repository.rootUri.fsPath)) {
				return;
			}
			gitRepository = repository;
			let head = repository.state.HEAD?.name;
			let remotes = remotesOf(repository);
			let commit = repository.state.HEAD?.commit;
			disposables.push(
				repository.state.onDidChange(() => {
					if (repository.state.HEAD?.commit !== commit) {
						commit = repository.state.HEAD?.commit;
						void explain.sync();
					}
					const nextRemotes = remotesOf(repository);
					if (nextRemotes !== remotes) {
						remotes = nextRemotes;
						void controller.discover().then(() => poller.refreshNow());
					} else if (repository.state.HEAD?.name !== head) {
						head = repository.state.HEAD?.name;
						void poller.refreshNow();
					}
				}),
			);
		};
		api.repositories.forEach(watch);
		disposables.push(api.onDidOpenRepository(watch));
	}

	update();
	void explain.hasAgents().then(value => setContext('rscode.ciStatus.agents', value), () => {});
	discovered = controller.discover();
	void discovered.then(() => {
		update();
		return watchGit().catch(() => {});
	});
};

exports.deactivate = () => {};
