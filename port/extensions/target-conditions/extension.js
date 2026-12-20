'use strict';
const vscode = require('vscode');

function activate(context) {
	const fs = require('node:fs/promises');
	const { Controller } = require('./lib/controller');
	const { capture } = require('./lib/exec');
	const controller = new Controller(vscode, context, {
		run: async (file, args, options) => {
			const api = vscode.extensions.getExtension('rscode.xcode')?.exports;
			const tool = typeof api?.tool === 'function' ? api.tool(file) : file;
			return capture(tool, args, options);
		},
		readFile: file => fs.readFile(file, 'utf8'),
		stat: file => fs.stat(file).then(stats => stats.mtimeMs, () => undefined),
		readdir: folder => fs.readdir(folder),
	});
	controller.start();
	context.subscriptions.push(...controller.disposables);
}

function deactivate() {}

module.exports = { activate, deactivate };
