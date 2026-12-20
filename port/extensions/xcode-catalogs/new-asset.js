// New Asset...: a folder with a Contents.json inside an .xcassets folder, opened in the Asset Catalog editor.
'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const { leaf, localFolder } = require('./catalog-files');
const { AssetError, assetNameError, newContents, safeFileName } = require('./xcassets');

const TYPES = [
	{ label: 'Image Set', kind: 'imageset' },
	{ label: 'Color Set', kind: 'colorset' },
	{ label: 'App Icon', kind: 'appiconset' },
];

function validUri(uri) {
	return typeof uri?.scheme === 'string' && /^[a-z][a-z0-9+.-]*$/.test(uri.scheme) &&
		typeof uri.path === 'string' && uri.path.startsWith('/') && !uri.query && !uri.fragment &&
		!/[\\\x00-\x1f]/.test(uri.path) && !uri.path.split('/').some(part => part === '.' || part === '..');
}

function groupUri(uri) {
	if (!validUri(uri)) return false;
	const parts = uri.path.split('/');
	const catalog = parts.findIndex(part => part.endsWith('.xcassets'));
	return catalog >= 0 && parts.slice(catalog + 1).every(part => leaf(part) && !path.extname(part));
}

async function localPath(vscode, uri, folder) {
	const workspace = vscode.workspace.getWorkspaceFolder(uri)?.uri;
	if (uri.authority || workspace?.scheme !== 'file' || workspace.authority ||
		typeof uri.fsPath !== 'string' || path.basename(uri.fsPath) !== path.posix.basename(uri.path) ||
		(process.platform !== 'win32' && uri.fsPath !== uri.path)) {
		throw new AssetError('Choose an asset inside the local workspace.');
	}
	return localFolder(folder, workspace.fsPath);
}

async function names(vscode, target) {
	if (!groupUri(target)) throw new AssetError('Run New Asset on an .xcassets folder in the Explorer.');
	if (target.scheme !== 'file') {
		const items = await vscode.workspace.fs.readDirectory(target);
		return { taken: items.map(([name]) => name) };
	}
	const dir = await localPath(vscode, target, target.fsPath);
	const taken = [];
	for await (const item of await fs.opendir(dir)) {
		if (taken.length >= 12000) throw new AssetError('This group contains too many items.');
		taken.push(item.name);
	}
	return { dir, taken };
}

async function unchanged(file, original) {
	const current = await fs.lstat(file);
	return original.ino === current.ino && original.dev === current.dev && await fs.realpath(file) === file;
}

async function writeLocal(file, bytes) {
	if (await fs.realpath(path.dirname(file)) !== path.dirname(file)) throw new AssetError('The asset folder changed.');
	const handle = await fs.open(file, 'wx');
	let created;
	try {
		created = await handle.stat();
		if (!await unchanged(file, created)) throw new AssetError('The asset folder changed.');
		await handle.writeFile(bytes);
	} catch (error) {
		// Never remove somebody else's replacement or a file that existed before the import.
		if (created && await unchanged(file, created).catch(() => false)) await fs.unlink(file).catch(() => {});
		throw error;
	} finally {
		await handle.close();
	}
}

async function writeProvider(vscode, target, contents) {
	const edit = new vscode.WorkspaceEdit();
	edit.createFile(target, { contents, overwrite: false, ignoreIfExists: false });
	if (!await vscode.workspace.applyEdit(edit)) throw new AssetError('The file could not be created. Check for a name conflict.');
}

function failure(error) {
	if (error instanceof AssetError) return error;
	return new AssetError(error?.code === 'EEXIST' ? 'A file or folder with this name already exists.' : 'Cannot create the asset in this folder.');
}

// The slot editor has already chosen a free name. Another import can still win the race.
async function writeAssetFile(target, bytes, vscode = require('vscode')) {
	try {
		if (!validUri(target)) throw new AssetError('Invalid image location.');
		const file = path.posix.basename(target.path);
		const set = path.posix.basename(path.posix.dirname(target.path));
		if (!leaf(file) || !safeFileName(file) || !leaf(set) || !/\.(imageset|appiconset)$/.test(set)) {
			throw new AssetError('Choose an image in an image set or app icon.');
		}
		if (!(bytes instanceof Uint8Array) || bytes.byteLength > 64 * 1024 * 1024) throw new AssetError('Choose a file up to 64 MB.');
		if (target.scheme !== 'file') return await writeProvider(vscode, target, bytes);
		const dir = await localPath(vscode, target, path.dirname(target.fsPath));
		if (path.basename(dir) !== set) throw new AssetError('Invalid image location.');
		await writeLocal(path.join(dir, file), bytes);
	} catch (error) {
		throw failure(error);
	}
}

async function newAsset(target, vscode = require('vscode')) {
	let contents;
	try {
		const { taken, dir: initial } = await names(vscode, target);
		const original = initial && await fs.lstat(initial);
		const choice = await vscode.window.showQuickPick(TYPES.map(type => ({ ...type })), { placeHolder: 'Asset Type' });
		if (!choice) return;
		const type = TYPES.find(item => item.kind === choice.kind);
		if (!type) throw new AssetError('Choose a supported asset type.');
		const name = await vscode.window.showInputBox({
			prompt: `Name of the new ${type.label}`,
			validateInput: value => assetNameError(value, taken, type.kind),
		});
		if (name === undefined) return;
		const { dir, taken: current } = await names(vscode, target);
		const problem = assetNameError(name, current, type.kind);
		if (problem || !leaf(name)) throw new AssetError(problem || 'Invalid asset name.');
		const bundle = `${name}.${type.kind}`;
		const folder = vscode.Uri.joinPath(target, bundle);
		contents = vscode.Uri.joinPath(folder, 'Contents.json');
		const bytes = new TextEncoder().encode(newContents(type.kind));
		if (dir !== initial || (dir && !await unchanged(dir, original))) throw new AssetError('The asset folder changed.');
		if (dir) {
			const set = path.join(dir, bundle);
			await fs.mkdir(set);
			const created = await fs.lstat(set);
			try {
				await writeLocal(path.join(set, 'Contents.json'), bytes);
			} catch (error) {
				if (created.isDirectory() && await unchanged(set, created).catch(() => false)) await fs.rmdir(set).catch(() => {});
				throw error;
			}
		} else {
			await vscode.workspace.fs.createDirectory(folder);
			await writeProvider(vscode, contents, bytes);
		}
	} catch (error) {
		void vscode.window.showErrorMessage(failure(error).message);
		return;
	}
	try {
		await vscode.commands.executeCommand('vscode.openWith', contents, 'rscode.xcassets');
	} catch {
		void vscode.window.showErrorMessage('The asset was created but could not be opened.');
	}
	return contents;
}

module.exports = { newAsset, writeAssetFile };
