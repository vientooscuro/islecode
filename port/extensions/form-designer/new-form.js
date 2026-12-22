'use strict';
// New Form...: a toolkit, a name, then the form and its class beside each other.
const vscode = require('vscode');
const { TEMPLATES, newForm, packageOf, namespaceOf } = require('./lib/templates');
const { checkName } = require('./lib/util');

async function create(uri) {
	if (!vscode.workspace.isTrusted) return void vscode.window.showErrorMessage('Trust this workspace to create files in it.');
	const start = uri ?? vscode.workspace.workspaceFolders?.[0]?.uri;
	if (!start) return void vscode.window.showErrorMessage('Open a folder first.');
	const stat = await vscode.workspace.fs.stat(start);
	const folder = stat.type & vscode.FileType.Directory ? start : vscode.Uri.joinPath(start, '..');
	const picked = await vscode.window.showQuickPick(Object.entries(TEMPLATES).map(([kind, { label, detail }]) => ({ kind, label, detail })), { title: 'New Form', placeHolder: 'Choose what the form is for' });
	if (!picked) return;
	const name = await vscode.window.showInputBox({ title: picked.label, prompt: 'Form name', value: { fxml: 'Main', qt: 'Form', avalonia: 'MainWindow' }[picked.kind] ?? 'Form1', validateInput: value => { try { checkName(value); } catch (error) { return error.message; } return undefined; } });
	if (name === undefined) return;
	const entries = await vscode.workspace.fs.readDirectory(folder);
	const texts = [];
	if (['winforms', 'avalonia'].includes(picked.kind)) for (const [file] of entries.filter(([file]) => file.endsWith('.cs')).slice(0, 5)) texts.push(Buffer.from(await vscode.workspace.fs.readFile(vscode.Uri.joinPath(folder, file))).toString('utf8'));
	const space = ['fxml', 'swing'].includes(picked.kind) ? packageOf(folder.path) : namespaceOf(texts, folder.path.split('/').filter(Boolean).at(-1) ?? '');
	const files = Object.entries(newForm(picked.kind, name, space));
	const names = new Set(entries.map(([file]) => file.toLowerCase()));
	const taken = files.find(([file]) => names.has(file.toLowerCase()));
	if (taken) return void vscode.window.showErrorMessage(`${taken[0]} already exists.`);
	const edit = new vscode.WorkspaceEdit();
	for (const [file, text] of files) edit.createFile(vscode.Uri.joinPath(folder, file), { overwrite: false, contents: Buffer.from(text, 'utf8') });
	if (!await vscode.workspace.applyEdit(edit)) return void vscode.window.showErrorMessage('The form was not created.');
	await vscode.commands.executeCommand('rscode.formDesigner.open', vscode.Uri.joinPath(folder, files[0][0]));
}

module.exports = { create };
