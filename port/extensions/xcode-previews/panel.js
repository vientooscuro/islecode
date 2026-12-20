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
		this.pendingRefresh = false;
		this.closing = Promise.resolve();
		this.generation = 0;
		this.subscriptions = [];
	}

	get open() {
		return Boolean(this.panel);
	}

	async show({ document, line } = {}) {
		const generation = this.generation;
		const doc = document ?? vscode.window.activeTextEditor?.document;
		if (!(await this.api.requireTrust())) {
			return;
		}
		await this.closing;
		if (generation !== this.generation) {
			return;
		}
		if (doc) {
			this.file = doc.languageId === 'swift' ? doc : undefined;
			this.line = line;
		}
		if (!this.panel) {
			this.create();
		}
		this.panel.reveal(vscode.ViewColumn.Beside, true);
		if (this.session?.selection?.includesFile && !this.session.selection.includesFile(this.file?.uri.fsPath)) {
			await this.stopSession();
			if (generation !== this.generation) {
				return;
			}
		}
		if (!this.session) {
			await this.startSession();
		} else if (this.session.state === 'crashed' || this.session.state === 'failed') {
			await this.refresh();
		} else {
			this.syncFile();
		}
		// Expose only the matched source location, never the preview ID or an image from the simulator.
		const selected = this.items.find(item => item.id === this.selected);
		if (selected && !this.error && !this.stale && this.file === doc && this.generation === generation) {
			return { line: selected.line, count: this.items.length };
		}
	}

	create() {
		const folder = vscode.Uri.joinPath(this.context.extensionUri, 'webview');
		this.panel = vscode.window.createWebviewPanel(VIEW_TYPE, 'Preview', { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true }, { enableScripts: true, localResourceRoots: [folder, vscode.Uri.joinPath(folder, '..', '..', 'xcode', 'webview', 'ui')], retainContextWhenHidden: true });
		const { webview } = this.panel;
		const uri = file => webview.asWebviewUri(vscode.Uri.joinPath(folder, file)).toString();
		webview.html = page({ nonce: makeNonce(), cspSource: webview.cspSource, scriptUri: uri('preview.js'), styleUri: uri('preview.css'), title: 'Preview' });
		this.subscriptions.push(
			webview.onDidReceiveMessage(message => this.onPageMessage(validatePageMessage(message))),
			this.panel.onDidChangeViewState(() => {
				if (!this.panel?.visible) {
					clearTimeout(this.timer);
					this.session?.setPaused(true);
				} else if (this.pendingRefresh) {
					return this.refresh();
				} else {
					this.syncFile();
				}
			}),
			this.panel.onDidDispose(() => this.dispose()),
			vscode.window.onDidChangeActiveTextEditor(editor => {
				if (editor && editor.document !== this.file) {
					this.file = editor.document.languageId === 'swift' ? editor.document : undefined;
					this.line = undefined;
					this.syncFile();
				}
			}),
			vscode.workspace.onDidSaveTextDocument(document => {
				if (document.languageId === 'swift' && this.session) {
					clearTimeout(this.timer);
					this.pendingRefresh = true;
					if (this.panel?.visible) {
						this.timer = setTimeout(() => this.refresh(), SAVE_DEBOUNCE_MS);
					}
				}
			}),
		);
	}

	async startSession() {
		const api = this.api;
		const storageDir = this.context.globalStorageUri.fsPath;
		const session = new PreviewSession({
			api,
			previewFile: this.file?.uri.scheme === 'file' ? this.file.uri.fsPath : undefined,
			storageDir,
			kitDir: path.join(this.context.extensionPath, 'kit'),
			findFile: name => this.findFile(name),
		});
		this.session = session;
		session.on('status', text => this.post(text));
		session.on('frame', frame => {
			if (this.panel?.visible && this.selected && !this.stale && !session.paused) {
				this.panel.webview.postMessage({ type: 'frame', format: frame.format, data: frame.image.toString('base64'), width: frame.width, height: frame.height });
			}
		});
		session.on('error', message => this.fail({ message: message.message }));
		session.on('crashed', diagnosis => this.fail(diagnosis));
		session.on('failed', error => this.fail({ message: error.message, location: error.location }));
		session.on('catalog', () => {
			this.error = undefined;
			this.stale = false;
			this.statusText = '';
			this.syncFile();
		});
		this.post('Starting...');
		try {
			await session.start();
		} catch (error) {
			if (this.session === session) {
				this.fail({ message: error.message, location: error.location });
				if (!session.dylib) {
					await this.stopSession();
				}
			}
		}
	}

	async findFile(name) {
		if (typeof name !== 'string' || !/\.(?:swift|m|mm|h)$/i.test(name) || name.split('/').includes('..')) {
			return undefined;
		}
		if (path.isAbsolute(name)) {
			return await this.api.isWorkspaceFile(name) ? name : undefined;
		}
		const base = path.basename(name);
		if (/[*?{}[\]\\]/.test(base)) {
			return undefined;
		}
		const found = await vscode.workspace.findFiles(`**/${base}`, '**/{.build,DerivedData,Pods,node_modules}/**', 10);
		const suffix = name.split('/').slice(-2).join('/');
		const file = (found.find(uri => uri.fsPath.endsWith('/' + suffix)) ?? found[0])?.fsPath;
		return file && path.basename(file) === base && await this.api.isWorkspaceFile(file) ? file : undefined;
	}

	// The previews of the file in the active editor, and the one to show.
	syncFile() {
		const session = this.session;
		if (session?.state !== 'ready') {
			return;
		}
		if (!this.panel?.visible) {
			session.setPaused(true);
			return;
		}
		const otherProduct = this.file && session.selection?.includesFile && !session.selection.includesFile(this.file.uri.fsPath);
		this.items = this.file && !otherProduct ? previewsOfFile({ catalog: session.catalog, filePath: this.file.uri.fsPath, declared: scanPreviews(this.file.getText()) }).sort((a, b) => a.line - b.line) : [];
		const inFile = this.items.find(item => item.id === this.selected);
		let target = inFile;
		if (this.line !== undefined) {
			target = this.items.find(item => item.line === this.line + 1) ?? this.items.filter(item => item.line <= this.line + 1).at(-1) ?? this.items[0];
			this.line = undefined;
		}
		target ??= this.items[0];
		if (target && (target.id !== this.selected || session.lastShow?.id !== target.id)) {
			this.error = undefined;
			this.stale = false;
			session.show({ id: target.id, ...this.options });
		}
		this.selected = target?.id;
		session.setPaused(!target);
		this.post(this.statusText);
		if (!target) {
			const text = this.file ? 'This file declares no previews.' : 'Open a Swift file with a preview.';
			this.panel.webview.postMessage({ type: 'clear', text: otherProduct ? 'Use Show Preview to build the library for this file.' : text });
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
				if (this.session?.state === 'ready') {
					this.syncFile();
				} else {
					this.post(this.statusText);
				}
				break;
			case 'select':
				if (!this.items.some(item => item.id === message.id)) {
					break;
				}
				this.selected = message.id;
				await this.showSelected();
				break;
			case 'options':
				this.options = { scheme: message.scheme, orientation: message.orientation, category: message.category };
				await this.showSelected();
				break;
			case 'refresh':
				await this.refresh();
				break;
			case 'touch':
			case 'scroll':
				if (this.panel?.visible && this.selected && !this.stale) {
					this.session?.input(message);
				}
				break;
			case 'openError': {
				const location = this.error?.location;
				const file = location && await this.findFile(location.file);
				if (file && location === this.error?.location && Number.isSafeInteger(location.line)) {
					const line = Math.max(location.line - 1, 0);
					await vscode.window.showTextDocument(vscode.Uri.file(file), { selection: new vscode.Range(line, 0, line, 0), viewColumn: vscode.ViewColumn.One });
				}
				break;
			}
		}
	}

	async showSelected() {
		if (!this.selected || !this.panel?.visible || !this.session) {
			return;
		}
		if (this.session.state === 'crashed' || this.session.state === 'failed') {
			await this.refresh();
		} else if (this.session.state === 'ready') {
			this.stale = false;
			this.error = undefined;
			this.session.show({ id: this.selected, ...this.options });
			this.post(this.statusText);
		}
	}

	async refresh() {
		clearTimeout(this.timer);
		if (!this.panel?.visible) {
			this.pendingRefresh = Boolean(this.panel);
			return;
		}
		this.pendingRefresh = false;
		if (!this.session) {
			return this.startSession();
		}
		this.stale = true;
		this.post('Building...');
		await this.session.refresh();
	}

	dispose() {
		this.generation++;
		this.subscriptions.forEach(item => item.dispose());
		this.subscriptions = [];
		this.panel = undefined;
		this.selected = this.file = this.error = this.line = undefined;
		this.items = [];
		this.stale = false;
		this.stopSession();
	}

	stopSession() {
		clearTimeout(this.timer);
		this.pendingRefresh = false;
		const session = this.session;
		this.session = undefined;
		if (session) {
			session.removeAllListeners();
			this.closing = session.stop().catch(error => {
				vscode.window.showErrorMessage(`Preview: ${error.message}`);
			});
		}
		return this.closing;
	}

	stop() {
		if (this.panel) {
			this.panel.dispose();
			if (this.panel) {
				this.dispose();
			}
		} else {
			this.generation++;
		}
		return this.closing;
	}
}

module.exports = { PreviewPanel };
