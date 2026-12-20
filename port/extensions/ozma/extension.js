'use strict';

const vscode = require('vscode');

exports.activate = context => {
	context.subscriptions.push(vscode.commands.registerCommand('rscode.ozma.open', () =>
		vscode.commands.executeCommand('rscode.databases.open', 'ozma')));
};
