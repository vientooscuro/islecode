'use strict';
// The App Log webview view: connects the page to the model and keeps the page's filters per workspace.
const { page, makeNonce } = require('./page');

const VIEW = 'rscode.appLog.view';
const FILTERS_KEY = 'rscode.appLog.filters';
const MODES = new Set(['all', 'events']);
const ORDERS = new Set(['name', 'count', 'last']);
const MAX_HIDDEN = 10000;
const MAX_NAME = 200;
const MAX_EXPORT = 256 * 1024 * 1024;

/** The saved filters, whatever the stored value: only known fields of the expected types. */
function readFilters(value) {
	const names = list => (Array.isArray(list) ? [...new Set(list.filter(name => typeof name === 'string' && name.length <= MAX_NAME))].slice(0, MAX_HIDDEN) : []);
	return {
		hidden: names(value?.hidden),
		shown: names(value?.shown),
		hideNew: value?.hideNew === true,
		mode: MODES.has(value?.mode) ? value.mode : 'all',
		order: ORDERS.has(value?.order) ? value.order : 'count',
	};
}

class AppLogView {
	constructor({ vscode, context, model }) {
		this.vscode = vscode;
		this.context = context;
		this.model = model;
		this.view = undefined;
		this.listeners = [];
	}

	filters() {
		return readFilters(this.context.workspaceState.get(FILTERS_KEY));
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
		view.webview.html = page({ nonce: makeNonce(), cspSource: view.webview.cspSource, coreUri: uri('core.js'), scriptUri: uri('app-log.js'), styleUri: uri('app-log.css') });
	}

	detach() {
		for (const listener of this.listeners) listener.dispose();
		this.listeners = [];
		this.view = undefined;
	}

	async handle(view, message) {
		if (this.view !== view || !message || typeof message !== 'object') return;
		const { vscode, model } = this;
		switch (message.type) {
			case 'ready':
				model.setVisible(view.visible !== false);
				return;
			case 'filters':
				await this.context.workspaceState.update(FILTERS_KEY, readFilters(message));
				return;
			case 'pause':
				if (typeof message.paused === 'boolean') model.setPaused(message.paused);
				return;
			case 'clear':
				model.clear();
				return;
			case 'copy':
				if (typeof message.text === 'string' && message.text.length <= MAX_EXPORT) await vscode.env.clipboard.writeText(message.text);
				return;
			case 'save':
				if (typeof message.text === 'string' && message.text.length <= MAX_EXPORT) await this.save(message.text);
				return;
			case 'settings':
				await vscode.commands.executeCommand('workbench.action.openSettings', 'rscode.appLog.eventPatterns');
				return;
		}
	}

	async save(text) {
		const { vscode } = this;
		const target = await vscode.window.showSaveDialog({ title: 'Save App Log', saveLabel: 'Save', filters: { Log: ['log', 'txt'] } });
		if (!target) return;
		try {
			await vscode.workspace.fs.writeFile(target, new TextEncoder().encode(text));
		} catch (error) {
			await vscode.window.showErrorMessage(`App Log: could not save the log: ${error.message}`);
		}
	}

	dispose() {
		this.detach();
	}
}

module.exports = { AppLogView, VIEW, FILTERS_KEY, readFilters };
