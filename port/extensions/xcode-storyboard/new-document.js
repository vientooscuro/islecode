'use strict';
// New Storyboard... and New XIB...: a name, then a file next to the folder chosen (an Explorer folder or the workspace).
const vscode = require('vscode');
const path = require('node:path');

async function create(uri, kind) {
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
		await vscode.workspace.fs.stat(target);
		void vscode.window.showErrorMessage(`${path.basename(target.path)} already exists.`);
		return;
	} catch {}
	await vscode.workspace.fs.writeFile(target, new TextEncoder().encode(kind === 'storyboard' ? newStoryboard() : newXib()));
	await vscode.commands.executeCommand('vscode.open', target);
}

module.exports = { create };
