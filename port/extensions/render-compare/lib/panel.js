'use strict';
// A Render Compare panel: one webview, one session, one helper process. The page is not kept while the panel is
// hidden (retainContextWhenHidden false): hiding it stops the session's work, showing it makes the page again, which
// asks for the state and lets the session go on.
const { page, makeNonce } = require('./page');
const { validatePageMessage } = require('./messages');
const { readThresholds } = require('../webview/core');

const SECTION = 'rscode.renderCompare';

class ComparePanel {
	/**
	 * `createSession({ helper, thresholds })` makes the session; `startHelper()` resolves a started HelperClient.
	 */
	constructor({ vscode, context, title, createSession, startHelper, onDispose }) {
		this.vscode = vscode;
		this.context = context;
		this.helperPromise = undefined;
		this.startHelper = startHelper;
		this.onDispose = onDispose;
		this.disposed = false;
		this.lastThresholds = this.thresholds();
		this.session = createSession({ helper: () => this.helper(), thresholds: () => this.thresholds() });
		const root = vscode.Uri.joinPath(context.extensionUri, 'webview');
		this.panel = vscode.window.createWebviewPanel('rscode.renderCompare', title, vscode.ViewColumn.Active, {
			enableScripts: true, enableForms: false, localResourceRoots: [root], retainContextWhenHidden: false,
		});
		const { webview } = this.panel;
		const uri = file => webview.asWebviewUri(vscode.Uri.joinPath(root, file)).toString();
		this.subscriptions = [
			webview.onDidReceiveMessage(message => this.receive(message)),
			this.panel.onDidChangeViewState(() => {
				if (!this.panel.visible) this.session.pause();
			}),
			this.panel.onDidDispose(() => this.dispose()),
			vscode.workspace.onDidChangeConfiguration(event => {
				if (event.affectsConfiguration(SECTION)) this.configurationChanged();
			}),
		];
		webview.html = page({ nonce: makeNonce(), cspSource: webview.cspSource, coreUri: uri('core.js'), scriptUri: uri('render-compare.js'), styleUri: uri('render-compare.css'), title });
	}

	thresholds() {
		const config = this.vscode.workspace.getConfiguration(SECTION);
		return readThresholds(key => config.get(key));
	}

	helper() {
		if (!this.helperPromise) {
			const promise = this.helperPromise = this.startHelper({
				onExit: () => {
					if (this.helperPromise === promise) this.helperPromise = undefined;
				},
			});
			promise.catch(() => {
				if (this.helperPromise === promise) this.helperPromise = undefined;
			});
		}
		return this.helperPromise;
	}

	post(message) {
		if (this.disposed || !this.panel.visible) return;
		void Promise.resolve(this.panel.webview.postMessage(message)).catch(() => {});
	}

	async receive(raw) {
		const message = validatePageMessage(raw);
		if (!message || this.disposed) return;
		if (message.type === 'ready') {
			this.session.pause();
			await this.session.resume(item => this.post(item));
		} else if (message.type === 'settings') {
			await this.vscode.commands.executeCommand('workbench.action.openSettings', `@ext:rscode.render-compare`);
		} else {
			try {
				await this.session.message(message);
			} catch (error) {
				this.post({ type: 'error', text: error.message ?? String(error) });
			}
		}
	}

	configurationChanged() {
		const next = this.thresholds();
		const pixelChanged = next.pixelThreshold !== this.lastThresholds.pixelThreshold;
		this.lastThresholds = next;
		if (!this.panel.visible) return;
		if (pixelChanged) {
			this.session.pause();
			void this.session.resume(item => this.post(item));
		} else {
			this.session.thresholdsChanged();
		}
	}

	reveal() {
		this.panel.reveal();
	}

	dispose() {
		if (this.disposed) return;
		this.disposed = true;
		this.session.dispose();
		for (const subscription of this.subscriptions) subscription.dispose();
		const helper = this.helperPromise;
		this.helperPromise = undefined;
		// Let the session's close request go out before stdin ends.
		void helper?.then(client => setTimeout(() => client.dispose(), 0), () => {});
		this.onDispose?.(this);
	}
}

module.exports = { ComparePanel, SECTION };
