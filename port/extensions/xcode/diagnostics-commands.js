'use strict';
// Scheme Diagnostics: the settings rscode.xcode.diagnostics.* read for Run, Debug and Test, and the command that sets them.
const vscode = require('vscode');
const diagnostics = require('./lib/diagnostics');
const ui = require('./ui');

const LABELS = {
	addressSanitizer: 'Address Sanitizer',
	threadSanitizer: 'Thread Sanitizer',
	undefinedBehaviorSanitizer: 'Undefined Behavior Sanitizer',
	mainThreadChecker: 'Main Thread Checker',
	mallocScribble: 'Malloc Scribble',
	mallocGuardEdges: 'Malloc Guard Edges',
	mallocStackLogging: 'Malloc Stack Logging',
	zombieObjects: 'Zombie Objects',
};
const SETTINGS = 'rscode.xcode.diagnostics';

function current() {
	const settings = vscode.workspace.getConfiguration(SETTINGS);
	return diagnostics.fromSettings(name => settings.get(name));
}

async function configure(env) {
	if (!(await ui.requireTrust())) {
		return;
	}
	const now = current();
	const edit = { label: 'Edit Arguments and Environment in Settings...', alwaysShow: true };
	const picked = await vscode.window.showQuickPick(
		[...diagnostics.BOOLEANS.map(name => ({ label: LABELS[name], name, picked: now[name] })), edit],
		{ title: 'Scheme Diagnostics', placeHolder: 'Options for Run, Debug and Test', canPickMany: true },
	);
	if (!picked) {
		return;
	}
	const next = Object.fromEntries(diagnostics.BOOLEANS.map(name => [name, picked.some(item => item.name === name)]));
	const invalid = diagnostics.validate({ ...now, ...next });
	if (invalid) {
		vscode.window.showErrorMessage(invalid);
		return;
	}
	const settings = vscode.workspace.getConfiguration(SETTINGS);
	for (const name of diagnostics.BOOLEANS) {
		if (next[name] !== now[name]) {
			await settings.update(name, next[name] || undefined, vscode.ConfigurationTarget.Workspace);
		}
	}
	if (picked.includes(edit)) {
		await vscode.commands.executeCommand('workbench.action.openSettings', SETTINGS);
	}
}

const register = env => [vscode.commands.registerCommand('rscode.xcode.configureDiagnostics', () => configure(env))];

module.exports = { current, configure, register };
