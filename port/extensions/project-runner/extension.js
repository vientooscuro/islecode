'use strict';

const TYPE = 'rscode-project';

// Activation only registers: every module is loaded by the first request.
exports.activate = context => {
	const vscode = require('vscode');
	let runner;
	const get = () => runner ??= require('./lib/runner').createRunner(vscode, context);
	context.subscriptions.push(
		vscode.commands.registerCommand('rscode.projects.build', argument => get().build(argument)),
		vscode.commands.registerCommand('rscode.projects.stop', () => runner?.stop()),
		// For the Agents chat, whose tasks work in a copy of the folder.
		vscode.commands.registerCommand('_isle.projects.buildCommand', request => get().command(request)),
		vscode.debug.registerDebugConfigurationProvider(TYPE, {
			resolveDebugConfiguration: (folder, config, token) => get().resolve(folder, config, token),
		}),
		vscode.debug.registerDebugAdapterDescriptorFactory(TYPE, {
			createDebugAdapterDescriptor: session => {
				const { RunAdapter } = require('./lib/adapter');
				return new vscode.DebugAdapterInlineImplementation(new RunAdapter(vscode, get(), session));
			},
		}),
		{ dispose: () => runner?.stop() },
	);
};
