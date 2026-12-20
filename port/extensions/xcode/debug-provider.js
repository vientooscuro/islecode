'use strict';
const vscode = require('vscode');
const { chooseDebugRoute, prepareSimulatorSession } = require('./lib/debug');
const xcodebuild = require('./lib/xcodebuild');
const ui = require('./ui');

const LLDB_DAP = 'llvm-vs-code-extensions.lldb-dap';

// Builds and launches on the chosen simulator, then answers an lldb-dap attach configuration for the paused process.
async function resolve(env, folder, config) {
	if (!(await ui.requireTrust())) {
		return undefined;
	}
	if (!vscode.extensions.getExtension(LLDB_DAP)) {
		vscode.window.showErrorMessage('Debugging needs the LLDB DAP extension (llvm-vs-code-extensions.lldb-dap), which is not installed or disabled.');
		return undefined;
	}
	try {
		return await ui.withProgress(env, 'Xcode: preparing the simulator session', async signal => {
			const chosen = await ui.resolveSelection(env, { ask: true, overrides: { scheme: config.scheme, configuration: config.configuration, destination: config.destination }, signal });
			if (!chosen || chosen.missing.length > 0) {
				return undefined;
			}
			if (chooseDebugRoute({ destination: chosen.destination }) === 'unsupported') {
				throw new Error(`Debugging on ${chosen.destination.type} is not supported yet. Choose an iOS simulator.`);
			}
			const runner = ui.runner(env, signal);
			const lines = [];
			const adapter = await runner.capture('xcrun', ['-f', 'lldb-dap'], { signal });
			env.output.show(true);
			return prepareSimulatorSession({
				runner,
				container: env.container,
				selection: chosen,
				adapterPath: adapter.code === 0 ? adapter.stdout.trim() || undefined : undefined,
				cwd: folder?.uri.fsPath ?? env.root,
				derivedDataPath: ui.derivedDataPath(env),
				signal,
				// Only the tail of the build log is kept: the first error is all the message needs.
				log: line => {
					lines.push(line);
					lines.splice(0, Math.max(0, lines.length - 500));
					runner.log(line);
				},
				lastError: () => xcodebuild.firstError(lines),
			});
		});
	} catch (error) {
		if (!/^Cancelled$/.test(error.message)) {
			vscode.window.showErrorMessage(`Xcode: ${error.message}`);
		}
		return undefined;
	}
}

module.exports = { resolve };
