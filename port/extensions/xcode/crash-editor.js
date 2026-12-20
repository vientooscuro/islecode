'use strict';
// The editor of *.ips crash reports: the report as readable text with file:line links, symbolicated on request with
// the dSYM found by UUID. Reopen Editor With... opens the JSON as text. It works without an Xcode project; the
// parsing and the symbolication are in lib/crash.js and lib/crash-symbolicate.js.
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vscode = require('vscode');

const VIEW_TYPE = 'rscode.crashReport';

async function archiveDsyms() {
	const root = path.join(os.homedir(), 'Library/Developer/Xcode/Archives');
	const found = [];
	for (const day of await fs.promises.readdir(root).catch(() => [])) {
		for (const archive of (await fs.promises.readdir(path.join(root, day)).catch(() => [])).filter(name => name.endsWith('.xcarchive'))) {
			const folder = path.join(root, day, archive, 'dSYMs');
			found.push(...(await fs.promises.readdir(folder).catch(() => [])).filter(name => name.endsWith('.dSYM')).map(name => path.join(folder, name)));
		}
	}
	return found;
}

// A folder the user picked can hold the dSYM, or be an archive or a build folder with several.
async function dsymsIn(target) {
	if (target.endsWith('.dSYM')) {
		return [target];
	}
	const found = [];
	const walk = async (folder, depth) => {
		for (const entry of await fs.promises.readdir(folder, { withFileTypes: true }).catch(() => [])) {
			const full = path.join(folder, entry.name);
			if (entry.name.endsWith('.dSYM')) {
				found.push(full);
			} else if (entry.isDirectory() && depth < 4) {
				await walk(full, depth + 1);
			}
		}
	};
	await walk(target, 0);
	return found;
}

function resolve(context, document, panel) {
	const { parseIps, render, findLinks } = require('./lib/crash');
	const { symbolicate } = require('./lib/crash-symbolicate');
	const { page } = require('./lib/crash-html');
	const exec = require('./lib/exec');
	const webview = panel.webview;
	webview.options = { enableScripts: true };
	let parsed;
	let symbols;
	let status = '';
	const picked = [];
	const show = () => {
		let text;
		try {
			parsed ??= parseIps(document.getText());
			text = render(parsed, { symbols });
		} catch (error) {
			text = error.message;
		}
		webview.html = page({ nonce: crypto.randomBytes(16).toString('base64'), cspSource: webview.cspSource, text, links: findLinks(text), status });
	};
	const run = (file, args) => exec.capture(file, args, {});
	const work = async () => {
		status = 'Symbolicating...';
		show();
		const result = await symbolicate({ report: parsed.report, run, picked, archiveDsyms });
		symbols = result.symbols;
		status = result.missing.length === 0 ? 'Symbolicated.' : `No dSYM found for ${result.missing.map(item => `${item.name} (${item.uuid})`).join(', ')}. Choose one.`;
		show();
	};
	const messages = webview.onDidReceiveMessage(async message => {
		try {
			if (message.type === 'symbolicate' && parsed) {
				await work();
			} else if (message.type === 'chooseDsym' && parsed) {
				const [folder] = (await vscode.window.showOpenDialog({ canSelectFiles: true, canSelectFolders: true, canSelectMany: false, title: 'Choose a dSYM, an Archive or a Build Folder', openLabel: 'Choose' })) ?? [];
				if (folder) {
					picked.push(...(await dsymsIn(folder.fsPath)));
					await work();
				}
			} else if (message.type === 'openText') {
				await vscode.commands.executeCommand('workbench.action.reopenTextEditor');
			} else if (message.type === 'open' && typeof message.file === 'string' && fs.existsSync(message.file)) {
				const line = Math.max(Number(message.line) - 1, 0);
				await vscode.window.showTextDocument(vscode.Uri.file(message.file), { selection: new vscode.Range(line, 0, line, 0), viewColumn: vscode.ViewColumn.Beside });
			}
		} catch (error) {
			vscode.window.showErrorMessage(`Crash report: ${error.message}`);
		}
	});
	const changes = vscode.workspace.onDidChangeTextDocument(event => {
		if (event.document.uri.toString() === document.uri.toString()) {
			parsed = undefined;
			symbols = undefined;
			show();
		}
	});
	panel.onDidDispose(() => {
		messages.dispose();
		changes.dispose();
	});
	show();
}

const register = context => [vscode.window.registerCustomEditorProvider(VIEW_TYPE, { resolveCustomTextEditor: (document, panel) => resolve(context, document, panel) }, { supportsMultipleEditorsPerDocument: false })];

module.exports = { register, VIEW_TYPE };
