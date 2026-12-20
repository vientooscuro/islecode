'use strict';
// The preview panel: one webview beside the editor, one PreviewSession behind it. Nothing runs until Show Preview;
// closing the panel stops the app, the sockets and the temporary files.
const path = require('node:path');
const vscode = require('vscode');
const { PreviewSession } = require('./lib/session');
const { scanPreviews, previewsOfFile } = require('./lib/scan');
const { validatePageMessage } = require('./lib/panel-messages');
const { page, makeNonce } = require('./lib/page');

const VIEW_TYPE = 'rscode.xcodePreviews';
const SAVE_DEBOUNCE_MS = 500;

class PreviewPanel {
	constructor(context, api) {
		this.context = context;
		this.api = api;
		this.panel = undefined;
		this.session = undefined;
		this.file = undefined;
		this.items = [];
		this.selected = undefined;
		this.options = { scheme: 'system', orientation: 'auto', category: 'default' };
		this.statusText = '';
		this.error = undefined;
		this.stale = false;
		this.timer = undefined;
		this.subscriptions = [];
	}

	get open() {
		return Boolean(this.panel);
	}

	async show({ document, line } = {}) {
		const doc = document ?? vscode.window.activeTextEditor?.document;
		if (doc?.languageId === 'swift') {
			this.file = doc;
			this.line = line;
		}
		if (!(await this.api.requireTrust())) {
			return;
		}
		if (!this.panel) {
			this.create();
		}
		this.panel.reveal(vscode.ViewColumn.Beside, true);
		if (!this.session) {
			await this.startSession();
		} else {
			this.syncFile(true);
		}
	}

	create() {
		const folder = vscode.Uri.joinPath(this.context.extensionUri, 'webview');
		this.panel = vscode.window.createWebviewPanel(VIEW_TYPE, 'Preview', { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true }, { enableScripts: true, localResourceRoots: [folder], retainContextWhenHidden: true });
		const { webview } = this.panel;
		const uri = file => webview.asWebviewUri(vscode.Uri.joinPath(folder, file)).toString();
		webview.html = page({ nonce: makeNonce(), cspSource: webview.cspSource, scriptUri: uri('preview.js'), styleUri: uri('preview.css'), title: 'Preview' });
		this.subscriptions.push(
			webview.onDidReceiveMessage(message => this.onPageMessage(validatePageMessage(message))),
			this.panel.onDidChangeViewState(() => this.session?.setPaused(!this.panel.visible)),
			this.panel.onDidDispose(() => this.dispose()),
			vscode.window.onDidChangeActiveTextEditor(editor => {
				if (editor?.document.languageId === 'swift') {
					this.file = editor.document;
					this.line = undefined;
					this.syncFile(false);
				}
			}),
			vscode.workspace.onDidSaveTextDocument(document => {
				if (document.languageId === 'swift' && this.session) {
					clearTimeout(this.timer);
					this.timer = setTimeout(() => this.refresh(), SAVE_DEBOUNCE_MS);
				}
			}),
		);
	}

	async startSession() {
		const api = this.api;
		const storageDir = this.context.globalStorageUri.fsPath;
		const session = new PreviewSession({
			api,
			storageDir,
			kitDir: path.join(this.context.extensionPath, 'kit'),
			findFile: name => this.findFile(name),
		});
		this.session = session;
		session.on('status', text => this.post(text));
		session.on('frame', frame => this.panel?.webview.postMessage({ type: 'frame', format: frame.format, data: frame.image.toString('base64'), width: frame.width, height: frame.height }));
		session.on('catalog', () => this.syncFile(true));
		session.on('error', message => this.fail({ message: message.message }));
		session.on('crashed', diagnosis => this.fail(diagnosis));
		session.on('failed', error => this.fail({ message: error.message, location: error.location }));
		session.on('refreshed', () => {
			this.error = undefined;
			this.stale = false;
			this.post('');
			this.syncFile(true);
		});
		this.post('Starting...');
		try {
			await session.start();
			this.error = undefined;
			this.post('');
			this.syncFile(true);
			session.setPaused(!this.panel?.visible);
		} catch (error) {
			if (this.session === session) {
				this.fail({ message: error.message, location: error.location });
			}
		}
	}

	async findFile(name) {
		if (path.isAbsolute(name)) {
			return name;
		}
		const base = path.basename(name);
		const found = await vscode.workspace.findFiles(`**/${base}`, '**/{.build,DerivedData,Pods,node_modules}/**', 10);
		const suffix = name.split('/').slice(-2).join('/');
		return (found.find(uri => uri.fsPath.endsWith(suffix)) ?? found[0])?.fsPath;
	}

	// The previews of the file in the active editor, and the one to show.
	syncFile(forceShow) {
		const session = this.session;
		if (!session || !this.file) {
			return;
		}
		const declared = scanPreviews(this.file.getText());
		this.items = previewsOfFile({ catalog: session.catalog, filePath: this.file.uri.fsPath, declared }).sort((a, b) => a.line - b.line);
		const inFile = this.items.find(item => item.id === this.selected);
		let target = inFile;
		if (this.line !== undefined) {
			target = this.items.find(item => item.line === this.line + 1) ?? this.items.filter(item => item.line <= this.line + 1).at(-1) ?? this.items[0];
			this.line = undefined;
		}
		target ??= this.items[0];
		if (target && (target.id !== this.selected || forceShow)) {
			this.selected = target.id;
			this.error = undefined;
			session.show({ id: target.id, ...this.options });
		}
		this.post(this.statusText);
		if (!target) {
			this.panel?.webview.postMessage({ type: 'clear', text: this.items.length === 0 && session.catalog.length > 0 ? 'This file declares no previews.' : 'Waiting for the app...' });
		}
	}

	post(status) {
		this.statusText = status;
		const location = this.error?.location;
		this.panel?.webview.postMessage({
			type: 'state',
			previews: this.items.map(({ id, name }) => ({ id, name })),
			selected: this.selected,
			...this.options,
			status,
			stale: this.stale,
			error: this.error ? { message: this.error.message, location: location ? `${path.basename(location.file)}:${location.line}` : undefined } : undefined,
		});
	}

	fail(error) {
		this.error = error;
		this.stale = true;
		this.post('');
	}

	async onPageMessage(message) {
		if (!message) {
			return;
		}
		switch (message.type) {
			case 'ready':
				this.post(this.statusText);
				break;
			case 'select':
				this.selected = message.id;
				this.error = undefined;
				this.session?.show({ id: message.id, ...this.options });
				break;
			case 'options':
				this.options = { scheme: message.scheme, orientation: message.orientation, category: message.category };
				if (this.selected) {
					this.session?.show({ id: this.selected, ...this.options });
				}
				break;
			case 'refresh':
				await this.refresh();
				break;
			case 'touch':
			case 'scroll':
				this.session?.input(message);
				break;
			case 'openError': {
				const location = this.error?.location;
				if (location) {
					const line = Math.max(location.line - 1, 0);
					await vscode.window.showTextDocument(vscode.Uri.file(location.file), { selection: new vscode.Range(line, 0, line, 0), viewColumn: vscode.ViewColumn.One });
				}
				break;
			}
		}
	}

	async refresh() {
		if (!this.session) {
			return;
		}
		this.stale = true;
		this.post('Building...');
		await this.session.refresh();
	}

	dispose() {
		clearTimeout(this.timer);
		this.subscriptions.forEach(item => item.dispose());
		this.subscriptions = [];
		const session = this.session;
		this.session = undefined;
		this.panel = undefined;
		session?.stop();
	}

	stop() {
		this.panel?.dispose();
	}
}

module.exports = { PreviewPanel };
