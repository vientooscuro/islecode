'use strict';
// Affected Tests: runs the tests the current change can break, and says whether they passed for this state of the code.
const { plan, LIMITS } = require('./lib/select');
const repo = require('./lib/repo');
const { commandLine, duration, markdown } = require('./lib/evidence');

const CMD = name => `rscode.affectedTests.${name}`;
const LAST = 'last';
const APPROVED = 'approved';
const LABEL = { running: ['sync~spin', 'running'], passed: ['pass', 'passed'], failed: ['error', 'failed'], outdated: ['history', 'outdated'] };

exports.activate = (context, vscode = require('vscode')) => {
	const folder = vscode.workspace.workspaceFolders?.[0];
	const status = vscode.window.createStatusBarItem('rscode.affectedTests', vscode.StatusBarAlignment.Left, 39);
	status.name = 'Affected Tests';
	status.command = CMD('showResult');
	// The worktree's own state: each worktree is its own workspace.
	let last = context.workspaceState.get(LAST);
	let running;
	let outdated = false;
	let timer;
	let watcher;
	let terminal;

	const info = message => void vscode.window.showInformationMessage(message);
	const root = () => folder.uri.fsPath;

	function show(state) {
		if (!state) {
			status.hide();
			return;
		}
		const [icon, word] = LABEL[state];
		status.text = `$(${icon}) Affected Tests: ${word}`;
		status.backgroundColor = state === 'failed' ? new vscode.ThemeColor('statusBarItem.errorBackground') : undefined;
		const tip = new vscode.MarkdownString();
		if (state !== 'running') {
			tip.appendText(`${last.label}, ${new Date(last.at).toLocaleString()}, ${duration(last.ms)}`);
			tip.appendMarkdown('\n\n');
			tip.appendText(state === 'outdated' ? 'The files changed since this run.' : `${last.uncovered.length} changes are not covered by the selection.`);
		}
		status.tooltip = tip;
		status.show();
	}

	const settled = () => (last ? (outdated ? 'outdated' : last.passed ? 'passed' : 'failed') : undefined);

	async function check() {
		if (!last || running) {
			return;
		}
		const current = await repo.fingerprint(last.root, last.base).catch(() => '');
		outdated = current !== last.fingerprint;
		show(settled());
	}

	function changed(uri) {
		if (last && !running && !/[\\/](\.git|node_modules|target|__pycache__)[\\/]/.test(uri?.fsPath ?? '')) {
			clearTimeout(timer);
			timer = setTimeout(() => void check(), 500);
		}
	}

	/** Edits by agents and terminals too, once there is a result they could make old. */
	function watch() {
		if (watcher || !folder) {
			return;
		}
		watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(folder, '**/*'));
		watcher.onDidChange(changed);
		watcher.onDidCreate(changed);
		watcher.onDidDelete(changed);
		context.subscriptions.push(watcher);
	}

	/** One step as a task in the terminal; resolves with its exit code. No shell reads the arguments. */
	async function runTask(step, planned, token) {
		const [program, ...args] = step.argv;
		const cwd = step.cwd ? `${planned.root}/${step.cwd}` : planned.root;
		const task = new vscode.Task({ type: 'affected-tests', tool: step.tool, cwd: step.cwd }, folder, `${step.tool}${step.cwd ? ` in ${step.cwd}` : ''}`, 'Affected Tests', new vscode.ProcessExecution(program, args, { cwd, env: step.env }), [step.matcher]);
		task.presentationOptions = { reveal: vscode.TaskRevealKind.Always, clear: false, panel: vscode.TaskPanelKind.Shared };
		let execution;
		let resolve;
		const done = new Promise(finish => (resolve = finish));
		const ended = [];
		const matches = event => event.execution === execution || (event.execution.task.definition.type === 'affected-tests' && event.execution.task.name === task.name);
		const listeners = [
			vscode.tasks.onDidEndTaskProcess(event => matches(event) && resolve(event.exitCode)),
			// A task that never got a process ends without the event above.
			vscode.tasks.onDidEndTask(event => matches(event) && ended.push(setTimeout(() => resolve(undefined), 500))),
			vscode.window.onDidOpenTerminal(opened => (terminal = opened)),
			token.onCancellationRequested(() => {
				execution?.terminate();
				resolve(undefined);
			}),
		];
		try {
			execution = await vscode.tasks.executeTask(task);
			return await done;
		} finally {
			ended.forEach(clearTimeout);
			listeners.forEach(listener => listener.dispose());
		}
	}

	/** The plan, when more than one tool applies: each with its reasons, unpickable. */
	async function choose(planned) {
		if (planned.steps.length < 2) {
			return planned.steps;
		}
		const picks = planned.steps.map(step => ({ label: `${step.tool}${step.cwd ? ` in ${step.cwd}` : ''}`, description: step.whole ? 'Whole suite' : 'Selected', detail: step.reasons.join('; '), picked: true, step }));
		const chosen = await vscode.window.showQuickPick(picks, { canPickMany: true, title: 'Affected Tests', placeHolder: `${planned.label}: choose what to run` });
		if (!chosen?.length) {
			return [];
		}
		// What was left out must show in the evidence.
		planned.uncovered.push(...picks.filter(pick => !chosen.includes(pick)).map(pick => `${pick.label}: selected but not run`));
		return chosen.map(pick => pick.step);
	}

	/** Asked once per exact command shape in this workspace: these run the project's code. */
	async function approve(steps, planned) {
		const shape = step => `${step.tool}\0${step.cwd}\0${step.argv[0]}`;
		const approved = new Set(context.workspaceState.get(APPROVED, []));
		const fresh = steps.filter(step => !approved.has(shape(step)));
		if (!fresh.length) {
			return true;
		}
		const detail = `${fresh.map(step => commandLine(step, planned.root)).join('\n\n')}\n\nThese commands run code from this folder. Later runs with the same tools start without asking.`;
		const answer = await vscode.window.showWarningMessage('Run the affected tests?', { modal: true, detail: detail.slice(0, 4000) }, 'Run');
		if (answer !== 'Run') {
			return false;
		}
		await context.workspaceState.update(APPROVED, [...approved, ...fresh.map(shape)]);
		return true;
	}

	async function execute(branch, token) {
		const controller = new AbortController();
		token.onCancellationRequested(() => controller.abort());
		await vscode.workspace.saveAll(false);
		const planned = await plan(root(), { branch, signal: controller.signal });
		if (!planned.changed) {
			info(branch ? 'The branch has no changes.' : 'There are no uncommitted changes.');
			return;
		}
		if (!planned.steps.length) {
			info(`No test was selected. ${planned.uncovered.slice(0, 3).join('; ') || 'Only documentation changed.'}`);
			return;
		}
		const steps = await choose(planned);
		if (!steps.length || !(await approve(steps, planned))) {
			return;
		}
		const fingerprint = await repo.fingerprint(planned.root, planned.base, controller.signal);
		const at = Date.now();
		show('running');
		const results = [];
		for (const step of steps) {
			const exit = token.isCancellationRequested ? undefined : await runTask(step, planned, token);
			results.push({ tool: step.tool, whole: Boolean(step.whole), reasons: step.reasons, note: step.note, command: commandLine(step, planned.root), exit });
		}
		if (token.isCancellationRequested) {
			return;
		}
		const dirty = await repo.git(planned.root, ['status', '--porcelain', '-z']);
		last = {
			root: planned.root,
			base: planned.base,
			head: planned.head,
			commit: dirty ? undefined : planned.head,
			fingerprint,
			label: planned.label,
			changed: planned.changed,
			uncovered: planned.uncovered,
			steps: results,
			passed: results.every(result => result.exit === 0),
			at,
			ms: Date.now() - at,
		};
		await context.workspaceState.update(LAST, last);
		watch();
	}

	async function run(branch) {
		if (!folder || folder.uri.scheme !== 'file' || !vscode.workspace.isTrusted) {
			info('Affected Tests needs a trusted folder on this computer.');
			return;
		}
		if (running) {
			info('Affected tests are already running.');
			return;
		}
		running = true;
		try {
			await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: 'Affected Tests', cancellable: true }, (_, token) => execute(branch, token));
		} catch (error) {
			if (error.name !== 'AbortError') {
				void vscode.window.showErrorMessage(`Affected Tests: ${String(error.stderr || error.message).trim().split('\n')[0].slice(0, 300)}`);
			}
		} finally {
			running = false;
			show(settled());
			await check();
		}
	}

	async function showResult() {
		if (running) {
			terminal?.show();
			return;
		}
		if (!last) {
			return run(false);
		}
		await check();
		if (!last.passed && !outdated && terminal && vscode.window.terminals.includes(terminal)) {
			terminal.show();
			return;
		}
		const items = [
			{ label: '$(play) Run Affected Tests', run: () => run(false) },
			{ label: '$(git-branch) Run Affected Tests Against the Default Branch', run: () => run(true) },
			{ label: '$(copy) Copy Test Evidence', run: copy },
			...last.steps.map(step => ({ label: `$(${step.exit === 0 ? 'pass' : 'error'}) ${step.tool}`, description: step.whole ? 'Whole suite' : 'Selected', detail: step.reasons.join('; ') })),
			...last.uncovered.slice(0, 20).map(line => ({ label: '$(warning) Not covered', detail: line })),
			{ label: '$(info) Limits of the Selection', detail: LIMITS },
		];
		const pick = await vscode.window.showQuickPick(items, { title: `Affected Tests: ${LABEL[settled()][1]}`, placeHolder: `${last.label}, ${duration(last.ms)}` });
		await pick?.run?.();
	}

	async function copy() {
		if (!last) {
			info('Run the affected tests first.');
			return;
		}
		await check();
		await vscode.env.clipboard.writeText(markdown(last, { outdated }));
		void vscode.window.setStatusBarMessage('Test evidence copied', 3000);
	}

	context.subscriptions.push(
		status,
		vscode.commands.registerCommand(CMD('run'), () => run(false)),
		vscode.commands.registerCommand(CMD('runAgainstDefaultBranch'), () => run(true)),
		vscode.commands.registerCommand(CMD('showResult'), showResult),
		vscode.commands.registerCommand(CMD('copyEvidence'), copy),
		vscode.workspace.onDidSaveTextDocument(document => changed(document.uri)),
		{ dispose: () => clearTimeout(timer) },
	);
	if (last && folder && vscode.workspace.isTrusted) {
		watch();
		return check();
	}
};
