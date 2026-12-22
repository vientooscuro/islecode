'use strict';

const { cancelled, until } = require('./errors');

const TYPE = 'rscode-project';

function execution(vscode, step, resolved, platform) {
	const options = { cwd: step.cwd, env: step.env };
	// A batch file cannot be spawned: the shell runs it, with every word quoted.
	if (platform === 'win32' && /\.(cmd|bat)$/i.test(resolved)) {
		const quoted = value => ({ value, quoting: vscode.ShellQuoting.Strong });
		return new vscode.ShellExecution(quoted(resolved), step.args.map(quoted), options);
	}
	return new vscode.ProcessExecution(resolved, step.args, options);
}

/** Ends what an earlier extension host left running: the same task would not start twice. */
async function endLeftover(vscode, definition, signal) {
	const same = other => other.type === TYPE && other.action === definition.action && other.dir === definition.dir && other.step === definition.step;
	const left = new Set();
	let finish;
	const done = new Promise(resolve => (finish = resolve));
	const listener = vscode.tasks.onDidEndTask(event => left.delete(event.execution) && !left.size && finish());
	try {
		for (const execution of vscode.tasks.taskExecutions) {
			if (same(execution.task.definition)) left.add(execution);
		}
		if (!left.size) return;
		for (const execution of left) execution.terminate();
		await until(done, signal);
	} finally {
		listener.dispose();
	}
}

/**
 * One step as a task in the terminal. Resolves with its exit code once it ended; an aborted signal terminates it and
 * still waits for that end.
 */
async function runTask(vscode, project, step, resolved, { action, signal, onStart, platform = process.platform }) {
	if (signal.aborted) throw cancelled();
	const name = `${action === 'build' ? 'Build' : 'Run'} ${project.name}`;
	const scope = vscode.workspace.workspaceFolders?.find(folder => folder.uri.fsPath === project.folder) ?? vscode.TaskScope.Workspace;
	const definition = { type: TYPE, action, dir: project.dir, step: step.id ?? step.command };
	const task = new vscode.Task(definition, scope, name, 'Project', execution(vscode, step, resolved, platform), step.matcher ? [step.matcher] : []);
	if (action === 'build') task.group = vscode.TaskGroup.Build;
	task.presentationOptions = { reveal: vscode.TaskRevealKind.Always, panel: vscode.TaskPanelKind.Dedicated, clear: true, showReuseMessage: false };
	await endLeftover(vscode, definition, signal);

	let running;
	let finish;
	let code;
	const done = new Promise(resolve => (finish = resolve));
	const matches = event => {
		const other = event.execution.task.definition;
		return event.execution === running || (other.type === TYPE && other.action === action && other.dir === definition.dir && other.step === definition.step);
	};
	const listeners = [
		vscode.tasks.onDidStartTaskProcess(event => matches(event) && onStart?.()),
		vscode.tasks.onDidEndTaskProcess(event => {
			if (!matches(event)) return;
			code = event.exitCode;
			finish();
		}),
		// A task that never got a process ends with this one only.
		vscode.tasks.onDidEndTask(event => matches(event) && finish()),
	];
	const stop = () => running?.terminate();
	signal.addEventListener('abort', stop, { once: true });
	try {
		running = await vscode.tasks.executeTask(task);
		if (signal.aborted) stop();
		await done;
		if (signal.aborted) throw cancelled();
		return code;
	} finally {
		signal.removeEventListener('abort', stop);
		listeners.forEach(listener => listener.dispose());
	}
}

module.exports = { runTask, TYPE };
