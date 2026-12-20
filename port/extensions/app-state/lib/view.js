'use strict';
// The App State webview view: hands the page's messages to the controller and tells it when the view shows or hides.
const { page, makeNonce } = require('./page');

const VIEW = 'rscode.appState.view';

class AppStateView {
	constructor({ vscode, context, controller }) {
		this.vscode = vscode;
		this.context = context;
		this.controller = controller;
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
			view.webview.onDidReceiveMessage(message => {
				if (this.view !== view) return;
				if (message?.type === 'ready') this.controller.setVisible(view.visible !== false);
				return this.controller.handle(message);
			}),
			view.onDidChangeVisibility(() => this.view === view && this.controller.setVisible(view.visible)),
			view.onDidDispose(() => {
				if (this.view !== view) return;
				this.detach();
				this.controller.setVisible(false);
			}),
		];
		view.webview.html = page({ nonce: makeNonce(), cspSource: view.webview.cspSource, coreUri: uri('core.js'), scriptUri: uri('app-state.js'), styleUri: uri('app-state.css') });
	}

	detach() {
		for (const listener of this.listeners) listener.dispose();
		this.listeners = [];
		this.view = undefined;
	}

	dispose() {
		this.detach();
	}
}

module.exports = { AppStateView, VIEW };
