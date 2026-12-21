'use strict';
const vscode = require('vscode');
const { page, makeNonce } = require('../xcode/lib/webview-page');
const panels = new Map();

function checkValue(field, value) {
	const text = v => typeof v === 'string' && !v.includes('\0');
	const allowed = v => field.options.some(option => option.value === v);
	switch (field.type) {
		case 'boolean': return typeof value === 'boolean';
		case 'text': return text(value);
		case 'select': return allowed(value);
		case 'checklist': return Array.isArray(value) && value.every(allowed) && new Set(value).size === value.length;
		case 'arguments': return Array.isArray(value) && value.every(row => text(row?.argument) && typeof row.enabled === 'boolean');
		case 'environment': return Array.isArray(value) && value.every(row => text(row?.key) && /^[A-Za-z_][A-Za-z_0-9]*$/.test(row.key)
			&& text(row.value) && typeof row.enabled === 'boolean') && new Set(value.map(row => row.key)).size === value.length;
	}
}

// Only values cross back. The destination, field keys and choices belong to the host.
function applyValues(actions, values) {
	return actions.map((action, i) => ({ ...action, fields: action.fields.map((field, j) => {
		const value = values?.[i]?.[j];
		if (JSON.stringify(field.value) !== JSON.stringify(value) && !checkValue(field, value)) {
			throw new Error(field.type === 'environment' ? 'Use unique variable names such as APP_MODE.' : 'Invalid value for ' + field.label);
		}
		return { ...field, value };
	}) }));
}

function open(env, adapter) {
	const existing = panels.get(adapter.key);
	if (existing) {
		existing.reveal();
		if (adapter.active) existing.webview.postMessage({ type: 'select', active: adapter.active });
		return;
	}
	const root = vscode.Uri.file(__dirname);
	const assets = vscode.Uri.joinPath(root, 'webview');
	const shared = vscode.Uri.joinPath(root, '..', 'xcode', 'webview', 'ui');
	const title = 'Edit Scheme · ' + adapter.title;
	const panel = vscode.window.createWebviewPanel('rscode.schemeEditor', title, vscode.ViewColumn.Active, {
		enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [assets, shared],
	});
	const { webview } = panel;
	panels.set(adapter.key, panel);
	const post = message => webview.postMessage(message);
	const load = () => post({ type: 'load', initial: adapter.active, title: adapter.title, subtitle: adapter.subtitle, actions: adapter.actions });
	let busy = false;
	const messages = webview.onDidReceiveMessage(async message => {
		if (message?.type === 'ready') return load();
		if (busy) return;
		if (message?.type === 'close') return panel.dispose();
		if (message?.type !== 'save') return;
		busy = true;
		try {
			if (!vscode.workspace.isTrusted) throw new Error('Trust this workspace to edit schemes.');
			const next = applyValues(adapter.actions, message.values);
			adapter.actions = await adapter.save(next) ?? next;
			await load();
		} catch (error) {
			if (error.savedActions) adapter.actions = error.savedActions;
			await post({ type: 'error', text: error.message, savedActions: error.savedActions });
		} finally {
			busy = false;
		}
	});
	panel.onDidDispose(() => {
		messages.dispose();
		panels.delete(adapter.key);
	});
	const uri = file => webview.asWebviewUri(vscode.Uri.joinPath(assets, file)).toString();
	webview.html = page({ title, nonce: makeNonce(), cspSource: webview.cspSource, scriptUri: uri('editor.js'), styleUri: uri('editor.css') });
}

module.exports = { open, applyValues };
