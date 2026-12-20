'use strict';

const { existsSync, readdirSync } = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

// This runs in a separate webview. The CRM receives read responses, never the driver's credentials.
function bootstrap(route, settings) {
	const api = acquireVsCodeApi();
	// The extension origin can be shared across projects. CRM caches are scoped to this page.
	for (const storage of ['localStorage', 'sessionStorage']) {
		const values = new Map();
		Object.defineProperty(window, storage, { value: {
			get length() { return values.size; },
			key: index => [...values.keys()][index] ?? null,
			getItem: key => values.get(String(key)) ?? null,
			setItem: (key, value) => { values.set(String(key), String(value)); },
			removeItem: key => { values.delete(String(key)); },
			clear: () => values.clear()
		} });
	}
	const pending = new Map();
	let next = 0;
	window.isleRoute = route;
	window.isleSettings = settings;
	window.API_URL = location.origin + '/api';
	window.addEventListener('message', ({ data }) => {
		const resolve = pending.get(data?.id);
		if (!resolve) return;
		pending.delete(data.id);
		resolve(new Response(JSON.stringify(data.body), {
			status: data.status, headers: { 'content-type': 'application/json' }
		}));
	});
	window.fetch = async (input, init) => {
		const request = new Request(input, init);
		const url = new URL(request.url);
		if (url.origin !== location.origin || !url.pathname.startsWith('/api/')) throw Error('External requests are disabled in preview.');
		const body = await request.text();
		const theme = request.headers.get('X-OzmaDB-Theme');
		const id = ++next;
		return new Promise((resolve, reject) => {
			if (request.signal.aborted) return reject(request.signal.reason);
			request.signal.addEventListener('abort', () => {
				pending.delete(id);
				reject(request.signal.reason);
			}, { once: true });
			pending.set(id, resolve);
			api.postMessage({ id, theme, method: request.method, path: url.pathname.slice(4), body: body ? JSON.parse(body) : undefined });
		});
	};
}

function html(webview, root, item, args, settings = false) {
	const vscode = require('vscode');
	const file = name => webview.asWebviewUri(vscode.Uri.joinPath(root, name)).toString();
	const style = readdirSync(path.join(root.fsPath, 'static')).find(f => f.endsWith('.css'));
	const route = { name: 'view', params: { schema: item.schema, name: item.name },
		query: Object.fromEntries(Object.entries(args).map(([key, value]) => [key, JSON.stringify(value)])) };
	const nonce = randomUUID();
	const source = webview.cspSource;
	return `<!doctype html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-${nonce}' ${source}; style-src 'unsafe-inline' ${source}; font-src ${source} data:; img-src ${source} data: blob:; base-uri 'none'; form-action 'none'">
<meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="${file('static/' + style)}">
<style>body{padding:0;margin:0}#ozma-root{height:100vh}</style>
</head><body><div id="ozma-root"></div>
<script nonce="${nonce}">(${bootstrap})(${JSON.stringify(route).replaceAll('<', '\\u003c')}, ${!!settings})</script>
<script type="module" nonce="${nonce}" src="${file('app.js')}"></script></body></html>`;
}

function open({ worker, item, text, args, settings }) {
	const vscode = require('vscode');
	const root = vscode.Uri.file(path.join(__dirname, 'renderer'));
	if (!existsSync(path.join(root.fsPath, 'app.js'))) throw Error('Build the OzmaCRM renderer or install the full Ozma VSIX.');
	const parameters = JSON.parse(args || '{}');
	if (!parameters || Array.isArray(parameters) || typeof parameters !== 'object') throw Error('Expected JSON view arguments.');
	const session = randomUUID();
	if (text !== undefined && !text.trim()) throw Error('Enter FunQL to preview the draft.');
	const panel = vscode.window.createWebviewPanel('rscode.ozma.preview', item.schema + '.' + item.name + ' · Preview',
		vscode.ViewColumn.Beside, { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [root] });
	const reply = data => {
		if (data.session === session) panel.webview.postMessage(data);
	};
	worker.on('message', reply);
	panel.onDidDispose(() => worker.off('message', reply));
	panel.webview.onDidReceiveMessage(({ id, method, path, body, theme }) => {
		if (!Number.isSafeInteger(id) || typeof path !== 'string' || !vscode.workspace.isTrusted) return;
		worker.postMessage({ type: 'crm', session, id, method, path, body, theme, item, text });
	});
	panel.webview.html = html(panel.webview, root, item, parameters, settings);
	return panel;
}

module.exports = { open, html };
