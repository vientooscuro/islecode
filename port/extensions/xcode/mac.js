'use strict';
const vscode = require('vscode');
const ui = require('./ui');
const { isMac } = require('./lib/selection');
const { prepareMacSession } = require('./lib/debug');
const { selectedScheme, withScheme } = require('./lib/run-scheme');
const diagnostics = require('./lib/diagnostics');
const xcodebuild = require('./lib/xcodebuild');
const exec = require('./lib/exec');

async function options(env, selection) {
	const folders = (vscode.workspace.workspaceFolders ?? []).map(folder => folder.uri.fsPath);
	const result = withScheme(require('./diagnostics-commands').current(), await selectedScheme(env.container, selection.scheme, folders));
	const problem = diagnostics.validate(result);
	if (problem) throw new Error(problem);
	return result;
}

async function prepare(env, selection, cwd, signal, debug) {
	const runner = ui.runner(env, signal);
	const adapter = debug && await runner.capture('xcrun', ['-f', 'lldb-dap'], { signal });
	signal.throwIfAborted();
	if (debug && (adapter.code !== 0 || !adapter.stdout.trim().startsWith('/'))) throw new Error('Xcode could not find lldb-dap.');
	env.output.show(true);
	const errors = [];
	const launch = await prepareMacSession({
		selection, cwd, signal, runner, container: env.container, diagnostics: await options(env, selection),
		adapterPath: adapter?.stdout?.trim(), sourceMap: debug?.sourceMap,
		log(line) {
			if (/\berror:/.test(line) && errors.length < 10) errors.push(line);
			runner.log(line);
		},
		lastError: () => xcodebuild.firstError(errors),
	});
	require('./lib/xctest-debug').checkMacHost(env, launch.program);
	return launch;
}

async function run(env, { selection: selected, signal: session, onLaunch } = {}) {
	if (vscode.env?.remoteName || !env.root || !env.container) throw new Error('Choose a local Xcode workspace or project.');
	await ui.withProgress(env, 'Xcode: Run on Mac', async progress => {
		const signal = session ? ui.buildSignal(env, progress, session) : progress;
		const selection = selected ?? await ui.resolveSelection(env, { ask: true, signal });
		signal.throwIfAborted();
		if (!selection) return;
		if (!isMac(selection.destination)) throw new Error('The destination changed. Choose a Mac and try again.');
		const signals = env.runSignals ??= new Set();
		signals.add(progress);
		try {
			const launch = await prepare(env, selection, env.root, signal);
			signal.throwIfAborted();
			const { log } = ui.runner(env, signal);
			// Own the executable so Stop only terminates this run. Never log arguments or environment.
			onLaunch?.();
			const result = await exec.run(launch.program, launch.args, {
				cwd: launch.cwd, env: { ...process.env, ...launch.env }, signal, onStdout: log, onStderr: log,
			});
			if (!result.aborted && result.code !== 0) throw new Error('The Mac application exited with an error. See the Xcode output.');
		} finally {
			signals.delete(progress);
		}
	});
}

module.exports = { options, run, prepare };
