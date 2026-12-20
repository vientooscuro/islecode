// New Asset...: a folder with a Contents.json inside an .xcassets folder, opened in the Asset Catalog editor.
const vscode = require('vscode');
const { assetNameError, newContents } = require('./xcassets');

const TYPES = [
	{ label: 'Image Set', kind: 'imageset' },
	{ label: 'Color Set', kind: 'colorset' },
	{ label: 'App Icon', kind: 'appiconset' },
];

async function newAsset(target) {
	if (!target?.path || !/\.xcassets(\/|$)/.test(target.path)) {
		void vscode.window.showErrorMessage('Run New Asset on an .xcassets folder in the Explorer.');
		return;
	}
	const entries = await vscode.workspace.fs.readDirectory(target);
	const taken = entries.map(([name]) => name);
	const type = await vscode.window.showQuickPick(TYPES, { placeHolder: 'Asset Type' });
	if (!type) {
		return;
	}
	const name = await vscode.window.showInputBox({ prompt: `Name of the new ${type.label}`, validateInput: value => assetNameError(value, taken, type.kind) });
	if (!name) {
		return;
	}
	const folder = vscode.Uri.joinPath(target, `${name}.${type.kind}`);
	const contents = vscode.Uri.joinPath(folder, 'Contents.json');
	await vscode.workspace.fs.createDirectory(folder);
	await vscode.workspace.fs.writeFile(contents, new TextEncoder().encode(newContents(type.kind)));
	await vscode.commands.executeCommand('vscode.openWith', contents, 'rscode.xcassets');
}

module.exports = { newAsset };
