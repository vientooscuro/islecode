'use strict';
// Metal Sandbox: runs a Metal compute or Core Image kernel of the open .metal file on test images with this Mac's GPU,
// shows the result and its GPU time, and puts the compiler's errors in the editor.
const vscode = require('vscode');
const path = require('node:path');
const { SandboxPanel } = require('./lib/panel');

exports.activate = context => {
	const diagnostics = vscode.languages.createDiagnosticCollection('metal-sandbox');
	const panel = new SandboxPanel({ vscode, context, diagnostics });
	context.subscriptions.push(
		diagnostics,
		{ dispose: () => panel.dispose() },
		vscode.commands.registerCommand('rscode.metalSandbox.open', async uri => {
			if (process.platform !== 'darwin') {
				await vscode.window.showErrorMessage('Metal Sandbox runs kernels with the Metal GPU of a Mac.');
				return;
			}
			const target = uri?.fsPath ? uri : vscode.window.activeTextEditor?.document.uri;
			if (!target || target.scheme !== 'file' || path.extname(target.fsPath).toLowerCase() !== '.metal') {
				await vscode.window.showErrorMessage('Metal Sandbox: open a .metal file first.');
				return;
			}
			panel.open(target);
		}),
	);
};

exports.deactivate = () => {};
