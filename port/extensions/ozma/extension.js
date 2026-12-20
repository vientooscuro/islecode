'use strict';

const vscode = require('vscode');

exports.activate = context => {
	if (!vscode.extensions.getExtension('rscode.databases')) return require('./standalone/extension').activate(context, true);
	context.subscriptions.push(
		vscode.commands.registerCommand('rscode.ozma.open', () =>
			vscode.commands.executeCommand('rscode.databases.open', 'ozma')),
		vscode.commands.registerCommand('rscode.ozma.fromEditor', () =>
			vscode.commands.executeCommand('rscode.databases.ozmaEditor'))
	);
};
