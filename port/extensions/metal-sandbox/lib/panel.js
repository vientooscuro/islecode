'use strict';
// The sandbox panel: one webview beside the editor and one helper process behind it. Opening another .metal file
// moves the panel to it. Nothing runs while the panel is hidden; closing it stops the helper, clears the diagnostics
// and removes the scratch folder.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { SandboxSession } = require('./session');
const { HelperClient } = require('./helper-client');
const { ensureHelper } = require('./helper-build');
const { run } = require('./exec');
const { page, makeNonce } = require('./page');

const VIEW_TYPE = 'rscode.metalSandbox';
const STORE_KEY = 'rscode.metalSandbox.state';
const IMAGE_FILTERS = { Images: ['png', 'jpg', 'jpeg', 'heic', 'heif', 'tif', 'tiff', 'webp'] };

/** `includePaths` as absolute folders: `${workspaceFolder}` and `~` expanded, relative ones from the file's folder. */
function includeDirs(values, { workspaceFolder, fileDir, home = os.homedir() }) {
	if (!Array.isArray(values)) return [];
	return values
		.filter(value => typeof value === 'string' && value.trim())
		.map(value => {
			let dir = value.trim().replace(/\$\{workspaceFolder\}/g, workspaceFolder ?? fileDir).replace(/^~(?=$|\/)/, home);
			if (!path.isAbsolute(dir)) dir = path.resolve(workspaceFolder ?? fileDir, dir);
			return path.normalize(dir);
		});
}

class SandboxPanel {
	constructor({ vscode, context, diagnostics }) {
		this.vscode = vscode;
		this.context = context;
		this.diagnostics = diagnostics;
		this.panel = undefined;
		this.session = undefined;
		this.client = undefined;
		this.diagnosed = new Set();
		this.subscriptions = [];
	}

	open(uri) {
		const { vscode } = this;
		if (!this.panel) this.create();
		if (this.session?.file !== uri.fsPath) {
			this.session?.dispose();
			this.clearDiagnostics();
			this.session = new SandboxSession({ file: uri.fsPath, services: this.services(uri) });
			this.session.setVisible(this.panel.visible !== false);
			this.panel.title = `Sandbox: ${path.basename(uri.fsPath)}`;
			// A page already loaded for another file asks for nothing; tell it about this one.
			this.session.post(this.session.modelMessage());
		}
		this.panel.reveal(vscode.ViewColumn.Beside, true);
		this.session.request('source', 0);
	}

	create() {
		const { vscode } = this;
		const folder = vscode.Uri.joinPath(this.context.extensionUri, 'webview');
		this.panel = vscode.window.createWebviewPanel(VIEW_TYPE, 'Metal Sandbox', { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true }, { enableScripts: true, localResourceRoots: [folder] });
		const { webview } = this.panel;
		const uri = file => webview.asWebviewUri(vscode.Uri.joinPath(folder, file)).toString();
		webview.html = page({ nonce: makeNonce(), cspSource: webview.cspSource, scriptUri: uri('sandbox.js'), styleUri: uri('sandbox.css') });
		this.subscriptions.push(
			webview.onDidReceiveMessage(message => void this.session?.receive(message)),
			this.panel.onDidChangeViewState(() => this.session?.setVisible(Boolean(this.panel?.visible))),
			this.panel.onDidDispose(() => this.dispose()),
			vscode.workspace.onDidSaveTextDocument(document => {
				const runOnSave = vscode.workspace.getConfiguration('rscode.metalSandbox').get('runOnSave') !== false;
				if (runOnSave && this.session?.watches(document.uri.fsPath)) this.session.request('source');
			}),
		);
	}

	services(uri) {
		const { vscode, context } = this;
		const fileDir = path.dirname(uri.fsPath);
		return {
			readText: file => fs.promises.readFile(file, 'utf8'),
			run,
			helper: async onBuild => {
				if (!this.client) {
					const executable = await ensureHelper({ helperDir: path.join(context.extensionPath, 'helper'), storageDir: context.globalStorageUri.fsPath, run, onBuild });
					this.client ??= new HelperClient({ path: executable });
				}
				return this.client;
			},
			store: { get: () => context.workspaceState.get(STORE_KEY), update: value => context.workspaceState.update(STORE_KEY, value) },
			post: message => void this.panel?.webview.postMessage(message),
			setDiagnostics: (_, byFile) => this.setDiagnostics(byFile),
			settings: () => {
				const config = vscode.workspace.getConfiguration('rscode.metalSandbox', uri);
				const workspaceFolder = vscode.workspace.getWorkspaceFolder?.(uri)?.uri.fsPath ?? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
				const iterations = Number(config.get('iterations'));
				const extra = config.get('compilerArguments');
				return {
					includeDirs: includeDirs(config.get('includePaths'), { workspaceFolder, fileDir }),
					compilerArguments: Array.isArray(extra) ? extra.filter(item => typeof item === 'string') : [],
					iterations: Number.isFinite(iterations) ? Math.min(500, Math.max(1, Math.floor(iterations))) : 20,
				};
			},
			pickImage: async () => {
				const picked = await vscode.window.showOpenDialog({ canSelectMany: false, openLabel: 'Use Image', filters: IMAGE_FILTERS, defaultUri: vscode.Uri.file(fileDir) });
				return picked?.[0]?.fsPath;
			},
			revealLine: async (file, line) => {
				const position = new vscode.Position(line, 0);
				await vscode.window.showTextDocument(vscode.Uri.file(file), { viewColumn: vscode.ViewColumn.One, selection: new vscode.Range(position, position) });
			},
		};
	}

	setDiagnostics(byFile) {
		const { vscode } = this;
		this.clearDiagnostics();
		const severity = { error: vscode.DiagnosticSeverity.Error, warning: vscode.DiagnosticSeverity.Warning };
		for (const [file, items] of byFile) {
			const uri = vscode.Uri.file(file);
			this.diagnostics.set(
				uri,
				items.map(item => {
					const diagnostic = new vscode.Diagnostic(new vscode.Range(item.line, item.column, item.line, item.column + 1), item.message, severity[item.severity] ?? vscode.DiagnosticSeverity.Information);
					diagnostic.source = 'metal';
					if (item.related?.length) diagnostic.relatedInformation = item.related.filter(note => note.file).map(note => new vscode.DiagnosticRelatedInformation(new vscode.Location(vscode.Uri.file(note.file), new vscode.Position(note.line, note.column)), note.message));
					return diagnostic;
				}),
			);
			this.diagnosed.add(file);
		}
	}

	clearDiagnostics() {
		for (const file of this.diagnosed) this.diagnostics.delete(this.vscode.Uri.file(file));
		this.diagnosed.clear();
	}

	dispose() {
		const panel = this.panel;
		this.panel = undefined;
		for (const subscription of this.subscriptions) subscription.dispose();
		this.subscriptions = [];
		this.session?.dispose();
		this.session = undefined;
		this.client?.dispose();
		this.client = undefined;
		this.clearDiagnostics();
		panel?.dispose();
	}
}

module.exports = { SandboxPanel, VIEW_TYPE, STORE_KEY, includeDirs };
