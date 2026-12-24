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
		case 'select':
		case 'radio': return allowed(value);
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
	const { sheet } = adapter;
	const load = () => post({
		type: 'load', initial: adapter.active, title: adapter.title, subtitle: adapter.subtitle, actions: adapter.actions,
		...(sheet && { sheet: { shared: sheet.shared } }),
	});
	async function save(message) {
		if (!vscode.workspace.isTrusted) throw new Error('Trust this workspace to edit schemes.');
		const next = applyValues(adapter.actions, message.values);
		adapter.actions = await adapter.save(next) ?? next;
		// A sheet saves as the user types, so its page keeps the focus and the caret.
		await (sheet ? post({ type: 'saved', values: message.values }) : load());
	}
	const handlers = {
		save,
		share: async ({ value }) => {
			if (!vscode.workspace.isTrusted) throw new Error('Trust this workspace to edit schemes.');
			await sheet.share(value === true);
			sheet.shared = value === true;
			await post({ type: 'shared', value: sheet.shared });
		},
		duplicate: async () => { await sheet.duplicate(); panel.dispose(); },
		manage: async () => { await sheet.manage(); panel.dispose(); },
	};
	let busy = false, queue = Promise.resolve();
	async function run(message) {
		busy = true;
		try {
			await handlers[message.type](message);
		} catch (error) {
			if (error.savedActions) adapter.actions = error.savedActions;
			await post({ type: 'error', text: error.message, savedActions: error.savedActions, ...(sheet && { shared: sheet.shared }) });
		} finally {
			busy = false;
		}
	}
	const messages = webview.onDidReceiveMessage(message => {
		if (message?.type === 'ready') return load();
		const known = message?.type === 'save' || message?.type === 'close' || sheet && ['share', 'duplicate', 'manage'].includes(message?.type);
		if (!known || busy && !sheet) return;
		const next = () => message.type === 'close' ? panel.dispose() : run(message);
		if (!sheet) return next();
		// The last keystrokes are saved before Close, Duplicate or Shared acts on the file.
		return queue = queue.then(next);
	});
	panel.onDidDispose(() => {
		messages.dispose();
		panels.delete(adapter.key);
	});
	const uri = file => webview.asWebviewUri(vscode.Uri.joinPath(assets, file)).toString();
	webview.html = page({ title, nonce: makeNonce(), cspSource: webview.cspSource, scriptUri: uri('editor.js'), styleUri: uri('editor.css') });
}

module.exports = { open, applyValues };
