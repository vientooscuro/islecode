'use strict';
// The workspace side of connections to code: finding a class in Swift and Objective-C files (through the language
// server's workspace symbols, with a text scan as the fallback) and writing the document and the code in one edit.
const vscode = require('vscode');
const { constants, promises: fs } = require('node:fs');
const path = require('node:path');
const { insideWorkspace } = require('../xcode/lib/safe');
const { declaresClass, validClass, locate } = require('./lib/codeconn');

const EXCLUDE = '**/{node_modules,Pods,.build,build,DerivedData,Carthage,.git}/**';
const MAX_FILES = 4000;
const MAX_BYTES = 2 * 1024 * 1024;
const decoder = new TextDecoder();

async function inWorkspace(uri, root) {
	if (uri?.scheme !== 'file' || uri.authority || !vscode.workspace.isTrusted) return false;
	const folder = vscode.workspace.getWorkspaceFolder(uri)?.uri;
	return folder?.scheme === 'file' && (!root || folder.fsPath === root) && insideWorkspace(uri.fsPath, [folder.fsPath]);
}

async function read(uri, budget) {
	let file;
	try {
		const limit = budget ? Math.min(budget.bytes, 1024 * 1024) : MAX_BYTES;
		if (!limit || !await inWorkspace(uri, budget?.root)) return;
		const open = vscode.workspace.textDocuments.find(doc => doc.uri.fsPath === uri.fsPath && doc.uri.scheme === 'file');
		if (open) {
			const text = open.getText();
			const size = Buffer.byteLength(text);
			if (size > limit) return;
			if (budget) budget.bytes -= size;
			return text;
		}
		file = await fs.open(uri.fsPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		const stat = await file.stat();
		if (!stat.isFile() || stat.size > limit || !await inWorkspace(uri, budget?.root)) return;
		if (budget) budget.bytes -= stat.size;
		const bytes = Buffer.alloc(stat.size);
		const result = await file.read(bytes, 0, stat.size, 0);
		return result.bytesRead === stat.size ? decoder.decode(bytes) : undefined;
	} catch {
		return undefined;
	} finally {
		await file?.close();
	}
}

/** Only property descriptors go back to the panel. Do not evaluate the class or load a project's code. */
async function inspectables(className, document, signal) {
	if (!validClass(className) || !await inWorkspace(document) || signal.aborted) return [];
	const root = vscode.workspace.getWorkspaceFolder(document).uri.fsPath;
	const { files } = await classSource(className, { root, signal, bytes: 8 * 1024 * 1024 });
	if (!files.length || signal.aborted) return [];
	const { inspectableProperties } = require('./lib/inspectable');
	const fields = new Map();
	for (const file of files) {
		const language = file.path.endsWith('.swift') ? 'swift' : 'objective-c';
		for (const { name, type } of inspectableProperties(file.text, language, className)) {
			if (!fields.has(name)) fields.set(name, type);
			else if (fields.get(name) !== type) fields.set(name, null);
		}
	}
	return [...fields].filter(([, type]) => type).slice(0, 256).map(([name, type]) => ({ name, type }));
}

/** { files: [{ path, text }] } for the files that declare the class, with the header or implementation beside an Objective-C one. */
async function classSource(className, budget) {
	if (!validClass(className) || !vscode.workspace.isTrusted) return { files: [] };
	const short = className.split('.').pop();
	const found = new Map();
	const seen = new Set();
	const cancelled = () => found.size >= 16 || (budget && (budget.signal.aborted || !budget.bytes || seen.size >= 256));
	const add = async (uri, companion = false) => {
		if (cancelled() || uri?.scheme !== 'file' || !/\.(swift|h|m|mm)$/.test(uri.path) || seen.has(uri.fsPath)) return;
		seen.add(uri.fsPath);
		const text = await read(uri, budget);
		if (text !== undefined && (companion || (text.includes(short) && (budget ? text.includes('IBInspectable') : declaresClass(text, className))))) {
			found.set(uri.fsPath, { path: uri.fsPath, text });
		}
	};
	for (const document of vscode.workspace.textDocuments) {
		if (!document.isClosed && document.uri.scheme === 'file' && document.isDirty) await add(document.uri);
	}
	if (!budget && !found.size) {
		let symbols = [];
		try {
			symbols = (await vscode.commands.executeCommand('vscode.executeWorkspaceSymbolProvider', short)) ?? [];
		} catch {}
		for (const symbol of symbols.slice(0, 128)) {
			if (symbol.name === short) await add(symbol.location?.uri);
		}
	}
	if ((budget || !found.size) && !cancelled()) {
		const uris = await vscode.workspace.findFiles('**/*.{swift,h,m,mm}', EXCLUDE, MAX_FILES);
		// A Swift extension or an Objective-C category may supply inspectables from a second file.
		const named = uri => path.basename(uri.fsPath).includes(short);
		for (const uri of [...uris.filter(named), ...uris.filter(uri => !named(uri))]) {
			if (cancelled()) break;
			if (!budget || vscode.workspace.getWorkspaceFolder(uri)?.uri.fsPath === budget.root) await add(uri);
		}
	}
	if (budget) return { files: [...found.values()] };
	for (const file of [...found.values()]) {
		const match = /^(.*)\.(h|m|mm)$/.exec(file.path);
		if (match) {
			for (const ext of ['h', 'm', 'mm']) await add(vscode.Uri.file(`${match[1]}.${ext}`), true);
		}
	}
	return { files: [...found.values()] };
}

async function gotoCode(className, member) {
	if (!validClass(className)) {
		throw new Error('The class name is not valid.');
	}
	const { files } = await classSource(className);
	const file = files.find(item => declaresClass(item.text, className));
	if (!file) {
		throw new Error(`The class ${className} was not found in the workspace.`);
	}
	const document = await vscode.workspace.openTextDocument(vscode.Uri.file(file.path));
	const offset = locate(file.text, className, member) ?? 0;
	const position = document.positionAt(offset);
	await vscode.window.showTextDocument(document, { selection: new vscode.Range(position, position), viewColumn: vscode.ViewColumn.Beside });
}

/** The document edits and the code edits in one WorkspaceEdit, so one failure writes nothing. */
async function applyAll(document, docEdits, codeEdits, sources) {
	const version = document.version;
	const checked = new Map();
	const change = new vscode.WorkspaceEdit();
	for (const item of docEdits) {
		change.replace(document.uri, new vscode.Range(document.positionAt(item.start), document.positionAt(item.end)), item.text);
	}
	for (const item of codeEdits) {
		const uri = vscode.Uri.file(item.path);
		if (!await inWorkspace(uri)) {
			throw new Error('The class file is outside the workspace.');
		}
		const target = await vscode.workspace.openTextDocument(uri);
		if (target.getText() !== sources.find(source => source.path === item.path)?.text) return false;
		checked.set(target, target.version);
		change.replace(uri, new vscode.Range(target.positionAt(item.start), target.positionAt(item.end)), item.text);
	}
	if (document.version !== version || [...checked].some(([target, previous]) => target.isClosed || target.version !== previous)) return false;
	return vscode.workspace.applyEdit(change);
}

module.exports = { inspectables, classSource, gotoCode, applyAll };
