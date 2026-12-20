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

async function perform(env, title, job) {
	if (vscode.env?.remoteName || !env.root || !env.container) throw new Error('Choose a local Xcode workspace or project.');
	await ui.withProgress(env, title, async signal => {
		const selection = await ui.resolveSelection(env, { ask: true, signal });
		signal.throwIfAborted();
		if (!selection) return;
		if (!isMac(selection.destination)) throw new Error('The destination changed. Choose a Mac and try again.');
		await job(selection, signal);
	});
}

async function build(env, action) {
	return perform(env, action === 'clean' ? 'Xcode: Clean' : 'Xcode: Build', async (selection, signal) => {
		const runner = ui.runner(env, signal);
		const flags = action === 'build' ? diagnostics.buildFlags(await options(env, selection)) : [];
		const args = [...xcodebuild.selectionArgs({ ...selection, container: env.container }), ...flags, action];
		env.output.show(true);
		const result = await runner.stream('xcodebuild', args, { cwd: env.root, signal, onStdout: runner.log, onStderr: runner.log });
		if (!result.aborted && result.code !== 0) throw new Error(`Mac ${action} failed. See the Xcode output.`);
	});
}

async function run(env) {
	return perform(env, 'Xcode: Run on Mac', async (selection, signal) => {
		const signals = env.runSignals ??= new Set();
		signals.add(signal);
		try {
			const launch = await prepare(env, selection, env.root, signal);
			signal.throwIfAborted();
			const { log } = ui.runner(env, signal);
			// Own the executable so Stop only terminates this run. Never log arguments or environment.
			const result = await exec.run(launch.program, launch.args, {
				cwd: launch.cwd, env: { ...process.env, ...launch.env }, signal, onStdout: log, onStderr: log,
			});
			if (!result.aborted && result.code !== 0) throw new Error('The Mac application exited with an error. See the Xcode output.');
		} finally {
			signals.delete(signal);
		}
	});
}

module.exports = { build, run, prepare };
