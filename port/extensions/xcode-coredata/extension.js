'use strict';
const vscode = require('vscode');

const VIEW_TYPE = 'rscode.coredata';

exports.activate = context => {
	// Nothing is loaded until a model opens or a command runs.
	const commands = () => require('./commands');
	const run = name => (...args) => commands()[name](context, ...args);
	context.subscriptions.push(
		vscode.window.registerCustomEditorProvider(VIEW_TYPE, { resolveCustomTextEditor: (document, panel) => require('./editor').resolve(context, document, panel) }, { supportsMultipleEditorsPerDocument: false }),
		vscode.commands.registerCommand('rscode.xcodeCoreData.openModel', run('openModel')),
		vscode.commands.registerCommand('rscode.xcodeCoreData.newModel', run('newModel')),
		vscode.commands.registerCommand('rscode.xcodeCoreData.reopenAsText', () => vscode.commands.executeCommand('workbench.action.reopenTextEditor')),
		vscode.commands.registerCommand('rscode.xcodeCoreData.switchVersion', run('switchVersion')),
		vscode.commands.registerCommand('rscode.xcodeCoreData.addVersion', run('addVersion')),
		vscode.commands.registerCommand('rscode.xcodeCoreData.setCurrentVersion', run('setCurrentVersion')),
		vscode.commands.registerCommand('rscode.xcodeCoreData.compareVersions', run('compareVersions')),
		vscode.commands.registerCommand('rscode.xcodeCoreData.generateSubclasses', run('generateSubclasses')),
	);
	if (process.platform === 'darwin') context.subscriptions.push(vscode.commands.registerCommand('rscode.xcodeCoreData.validate', run('validate')));
};
