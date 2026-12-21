'use strict';
const vscode = require('vscode');

// F5 waits for onDebug. The process tracker must not start an Xcode project search.
exports.activate = context => {
	if (process.platform !== 'darwin') return;
	const env = {
		context, running: new Set(),
		webviewRoot: vscode.Uri.joinPath(context.extensionUri, '..', 'xcode', 'webview'),
	};
	const processes = require('./debug-processes');
	processes.track(env);
	context.subscriptions.push(
		vscode.commands.registerCommand('rscode.debug.monitorProcess', () => processes.pick(env)),
		vscode.commands.registerCommand('rscode.debug.stopMonitoring', () => env.metrics?.stopMonitoring('process')),
		{ dispose() { for (const controller of env.running) controller.abort(); } },
	);
};
