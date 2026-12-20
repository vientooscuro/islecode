'use strict';
// New Storyboard... and New XIB...: a name, then a file next to the folder chosen (an Explorer folder or the workspace).
const vscode = require('vscode');

async function create(uri, kind) {
	if (!vscode.workspace.isTrusted) {
		void vscode.window.showErrorMessage('Trust this workspace to create files in it.');
		return;
	}
	const { newStoryboard, newXib, checkName } = require('./lib/templates');
	const folder = uri ?? vscode.workspace.workspaceFolders?.[0]?.uri;
	if (!folder) {
		void vscode.window.showErrorMessage('Open a folder first.');
		return;
	}
	const stat = await vscode.workspace.fs.stat(folder);
	const base = stat.type & vscode.FileType.Directory ? folder : vscode.Uri.joinPath(folder, '..');
	const name = await vscode.window.showInputBox({ prompt: kind === 'storyboard' ? 'Storyboard name' : 'XIB name', value: kind === 'storyboard' ? 'Main' : 'View', validateInput: value => { try { checkName(value); return undefined; } catch (error) { return error.message; } } });
	if (name === undefined) {
		return;
	}
	const ext = kind === 'storyboard' ? 'storyboard' : 'xib';
	const target = vscode.Uri.joinPath(base, `${checkName(name)}.${ext}`);
	try {
		const folders = (vscode.workspace.workspaceFolders ?? []).map(item => item.uri.fsPath);
		await require('./lib/new-file').writeNew(target.fsPath, kind === 'storyboard' ? newStoryboard() : newXib(), folders);
	} catch (error) {
		void vscode.window.showErrorMessage(error.message);
		return;
	}
	await vscode.commands.executeCommand('vscode.open', target);
}

module.exports = { create };
