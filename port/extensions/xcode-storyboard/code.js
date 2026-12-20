'use strict';
// The workspace side of connections to code: finding a class in Swift and Objective-C files (through the language
// server's workspace symbols, with a text scan as the fallback) and writing the document and the code in one edit.
const vscode = require('vscode');
const { declaresClass } = require('./lib/codeconn');

const EXCLUDE = '**/{node_modules,Pods,.build,build,DerivedData,Carthage,.git}/**';
const MAX_FILES = 4000;
const MAX_BYTES = 2 * 1024 * 1024;
const decoder = new TextDecoder();

const inWorkspace = uri => Boolean(vscode.workspace.getWorkspaceFolder(uri)) && uri.scheme === 'file';

async function read(uri) {
	try {
		const bytes = await vscode.workspace.fs.readFile(uri);
		return bytes.byteLength > MAX_BYTES ? undefined : decoder.decode(bytes);
	} catch {
		return undefined;
	}
}

/** { files: [{ path, text }] } for the files that declare the class, with the header or implementation beside an Objective-C one. */
async function classSource(className) {
	const short = className.split('.').pop();
	const found = new Map();
	const add = async uri => {
		if (!inWorkspace(uri) || found.has(uri.fsPath)) {
			return;
		}
		const text = await read(uri);
		if (text !== undefined) {
			found.set(uri.fsPath, { path: uri.fsPath, text });
		}
	};
	let symbols = [];
	try {
		symbols = (await vscode.commands.executeCommand('vscode.executeWorkspaceSymbolProvider', short)) ?? [];
	} catch {}
	for (const symbol of symbols) {
		if (symbol.name === short && /\.(swift|h|m|mm)$/.test(symbol.location.uri.path)) {
			await add(symbol.location.uri);
		}
	}
	const declared = () => [...found.values()].some(file => declaresClass(file.text, className));
	if (!declared()) {
		found.clear();
		const uris = await vscode.workspace.findFiles('**/*.{swift,h,m,mm}', EXCLUDE, MAX_FILES);
		for (const uri of uris) {
			const text = await read(uri);
			if (text !== undefined && text.includes(short) && declaresClass(text, className)) {
				found.set(uri.fsPath, { path: uri.fsPath, text });
			}
		}
	}
	// An Objective-C class lives in a pair of files.
	for (const file of [...found.values()]) {
		const match = /^(.*)\.(h|m|mm)$/.exec(file.path);
		if (match) {
			for (const ext of ['h', 'm', 'mm']) {
				await add(vscode.Uri.file(`${match[1]}.${ext}`));
			}
		}
	}
	return { files: [...found.values()].filter(file => declaresClass(file.text, className) || /\.(h|m|mm)$/.test(file.path)) };
}

async function gotoCode(className, member) {
	const { files } = await classSource(className);
	const file = files.find(item => declaresClass(item.text, className));
	if (!file) {
		throw new Error(`The class ${className} was not found in the workspace.`);
	}
	const document = await vscode.workspace.openTextDocument(vscode.Uri.file(file.path));
	let offset = new RegExp(`\\b(?:class|@interface|@implementation)\\s+${className.split('.').pop()}\\b`).exec(file.text)?.index ?? 0;
	if (member) {
		const base = member.replace(/:$/, '');
		const at = new RegExp(`\\b${base}\\b`).exec(file.text.slice(offset));
		if (at) {
			offset += at.index;
		}
	}
	const position = document.positionAt(offset);
	await vscode.window.showTextDocument(document, { selection: new vscode.Range(position, position), viewColumn: vscode.ViewColumn.Beside });
}

/** The document edits and the code edits in one WorkspaceEdit, so one failure writes nothing. */
async function applyAll(document, docEdits, codeEdits) {
	const change = new vscode.WorkspaceEdit();
	for (const item of docEdits) {
		change.replace(document.uri, new vscode.Range(document.positionAt(item.start), document.positionAt(item.end)), item.text);
	}
	for (const item of codeEdits) {
		const uri = vscode.Uri.file(item.path);
		if (!inWorkspace(uri)) {
			throw new Error('The class file is outside the workspace.');
		}
		const target = await vscode.workspace.openTextDocument(uri);
		change.replace(uri, new vscode.Range(target.positionAt(item.start), target.positionAt(item.end)), item.text);
	}
	return vscode.workspace.applyEdit(change);
}

module.exports = { classSource, gotoCode, applyAll };
