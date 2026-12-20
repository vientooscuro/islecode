'use strict';
// The Frame Budget webview view: shows the model while visible and turns the page's buttons into the commands.
const { page, makeNonce } = require('./page');

const VIEW = 'rscode.frameBudget.view';
const ACTIONS = new Set(['clear', 'saveBaseline', 'compare', 'clearComparison', 'exportReport', 'settings', 'attachSimulator', 'launchOnDevice', 'recordDevice', 'importFile', 'stop']);

class FrameBudgetView {
	/** actions[name]() runs a button of the page. */
	constructor({ vscode, context, model, actions }) {
		this.vscode = vscode;
		this.context = context;
		this.model = model;
		this.actions = actions;
		this.view = undefined;
		this.listeners = [];
	}

	post(message) {
		void this.view?.webview.postMessage(message);
	}

	resolveWebviewView(view) {
		this.detach();
		this.view = view;
		const { vscode } = this;
		const root = vscode.Uri.joinPath(this.context.extensionUri, 'webview');
		const uri = file => view.webview.asWebviewUri(vscode.Uri.joinPath(root, file)).toString();
		view.webview.options = { enableScripts: true, localResourceRoots: [root] };
		this.listeners = [
			view.webview.onDidReceiveMessage(message => this.handle(view, message)),
			view.onDidChangeVisibility(() => this.view === view && this.model.setVisible(view.visible)),
			view.onDidDispose(() => {
				if (this.view !== view) return;
				this.detach();
				this.model.setVisible(false);
			}),
		];
		view.webview.html = page({ nonce: makeNonce(), cspSource: view.webview.cspSource, scriptUri: uri('frame-budget.js'), styleUri: uri('frame-budget.css') });
	}

	detach() {
		for (const listener of this.listeners) listener.dispose();
		this.listeners = [];
		this.view = undefined;
	}

	async handle(view, message) {
		if (this.view !== view || !message || typeof message !== 'object') return;
		if (message.type === 'ready') {
			this.model.setVisible(view.visible !== false);
		} else if (message.type === 'pause') {
			if (typeof message.paused === 'boolean') this.model.setPaused(message.paused);
		} else if (message.type === 'action' && ACTIONS.has(message.action)) {
			await this.actions[message.action]?.();
		}
	}

	dispose() {
		this.detach();
	}
}

module.exports = { FrameBudgetView, VIEW };
