'use strict';
const vscode = require('vscode');
const { scanPreviews } = require('./lib/scan');

const ACTIVE_KEY = 'rscode.xcodePreviews.active';
let shutdown;

async function xcodeApi() {
	const extension = vscode.extensions.getExtension('rscode.xcode');
	return extension ? extension.activate() : undefined;
}

class LensProvider {
	provideCodeLenses(document) {
		if (!vscode.workspace.getConfiguration('rscode.xcodePreviews').get('codeLens', true)) {
			return [];
		}
		return scanPreviews(document.getText()).map(item => new vscode.CodeLens(new vscode.Range(item.line, 0, item.line, 0), { title: 'Preview', command: 'rscode.xcodePreviews.show', arguments: [document.uri, item.line] }));
	}
}

exports.activate = async context => {
	await vscode.commands.executeCommand('setContext', ACTIVE_KEY, false);
	if (process.platform !== 'darwin') {
		return;
	}
	const api = await xcodeApi();
	if (!api) {
		return;
	}
	await vscode.commands.executeCommand('setContext', ACTIVE_KEY, true);
	let preview;
	const panel = () => {
		preview ??= new (require('./panel').PreviewPanel)(context, api);
		return preview;
	};
	let hierarchy;
	const hierarchies = () => {
		hierarchy ??= require('./hierarchy-command');
		return hierarchy;
	};
	let memoryGraph;
	let closing;
	shutdown = () => closing ??= Promise.all([preview?.stop(), hierarchy?.dispose(), memoryGraph?.dispose()]);
	context.subscriptions.push(
		vscode.commands.registerCommand('rscode.xcodePreviews.show', async (uri, line) => {
			const document = uri instanceof vscode.Uri ? await vscode.workspace.openTextDocument(uri) : undefined;
			if (!closing) {
				return panel().show({ document, line });
			}
		}),
		vscode.commands.registerCommand('rscode.xcodePreviews.refresh', () => panel().refresh()),
		vscode.commands.registerCommand('rscode.xcodePreviews.stop', () => preview?.stop()),
		vscode.commands.registerCommand('rscode.xcodePreviews.viewHierarchy', () => hierarchies().run(context, api)),
		vscode.commands.registerCommand('rscode.xcodePreviews.openMemoryGraph', () => {
			if (!closing) {
				memoryGraph ??= require('./memory-graph-command');
				return memoryGraph.run(context, api);
			}
		}),
		vscode.languages.registerCodeLensProvider({ language: 'swift' }, new LensProvider()),
		{ dispose: shutdown },
	);
};

exports.deactivate = () => shutdown?.();
