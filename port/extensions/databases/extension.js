'use strict';

const vscode = require('vscode');
const { Worker } = require('node:worker_threads');
const { randomUUID } = require('node:crypto');
const { readFileSync, existsSync } = require('node:fs');
const path = require('node:path');

function design() {
	return vscode.workspace.getConfiguration('rscode').get('design') === 'islands' ? 'islands' : 'classic';
}

function page(engines, tokenPath, layout = 'classic') {
	const read = file => readFileSync(path.join(__dirname, file), 'utf8');
	const nonce = randomUUID();
	return read('panel.html').replaceAll('$nonce', nonce).replace('$design', layout === 'islands' ? layout : 'classic')
		.replace('$css', () => read('panel.css'))
		.replace('$tokens', () => readFileSync(tokenPath, 'utf8'))
		.replace('$script', () => 'const engines = ' + JSON.stringify(engines) + ';\n' + read('panel.js'));
}

async function profileFor(input, engines) {
	const { engine } = input;
	if (!engines.includes(engine)) throw Error('Unsupported engine.');
	const field = key => typeof input[key] === 'string' ? input[key].trim() : '';
	const id = randomUUID();
	let name = field('name');
	if (engine === 'sqlite') {
		const [file] = await vscode.window.showOpenDialog({ canSelectMany: false, openLabel: 'Open SQLite Database' }) || [];
		if (!file) return;
		if (file.scheme !== 'file') throw Error('Select a local database file.');
		return { id, engine, name: name || path.basename(file.fsPath), path: file.fsPath };
	}
	const host = field('host'), user = field('user'), database = field('database');
	if (!host) throw Error('Enter a host or instance.');
	if (engine === 'ozma') {
		for (const address of [host, database]) {
			if (!address || /^[\w-]+$/.test(address)) continue;
			const url = new URL(address);
			if (url.username || url.password || url.search || url.hash) throw Error('Use a URL without credentials or query parameters.');
		}
		return { id, engine, name: name || host, host, user, database };
	}
	const port = Number(input.port);
	if (!/^[\w.:-]+$/.test(host) || !Number.isInteger(port) || port < 1 || port > 65535 || !database || (!user && engine !== 'mongodb')) {
		throw Error('Check the host, port, database and user.');
	}
	return { id, name: name || database, engine, host, port, database, user, authSource: field('authSource'), tls: input.tls === true };
}

function activate(context, standalone = false) {
	const ozma = standalone ? context.extensionPath : vscode.extensions.getExtension('rscode.ozma')?.extensionPath;
	const engines = standalone ? ['ozma'] : ['postgres', 'mysql', 'mariadb', 'mongodb', 'sqlite'];
	if (ozma && !standalone) engines.push('ozma');
	const bundled = path.join(__dirname, 'tokens.js');
	const tokenPath = existsSync(bundled) ? bundled : path.join(ozma || path.join(__dirname, '../ozma'), 'tokens.js');
	const updateCatalog = ozma ? require(tokenPath).register(vscode, context) : () => {};
	const documents = new WeakMap();
	let catalog = [], userView;
	const state = context.workspaceState;
	let panel, worker, pending, active, timer, requested, asking;
	const profiles = () => state.get('connections', []);
	const send = message => panel?.webview.postMessage(message);
	const home = error => send({ type: 'home', profiles: profiles().filter(p => engines.includes(p.engine)).map(({ id, engine, name }) => ({ id, engine, name })),
		engine: requested?.engine, error });

	function stop() {
		clearTimeout(timer);
		userView?.dispose();
		userView = undefined;
		worker?.terminate();
		worker = pending = active = undefined;
		catalog = [];
		updateCatalog([]);
	}

	function request(message) {
		if (!worker || pending) return;
		pending = { ...message, start: Date.now() };
		timer = setTimeout(() => {
			stop();
			home('Time limit exceeded. Disconnected. Check the server before retrying a write.');
		}, 45000);
		worker.postMessage(message);
	}

	async function receive(data) {
		const task = pending;
		if (!task) return;
		clearTimeout(timer);
		pending = undefined;
		if (data.error) {
			if (task.connecting) stop();
			send({ type: 'error', error: data.error });
			return;
		}
		if (data.items) {
			const { id, engine, name } = active;
			if (task.save) await state.update('connections', [...profiles(), active]);
			if (active?.id !== id) return;
			catalog = data.items;
			if (engine === 'ozma') updateCatalog(catalog);
			send({ type: 'catalog', items: data.items, engine, name, initial: task.connecting,
				crm: engine === 'ozma',
				draft: engine === 'ozma' ? requested?.draft : undefined });
			requested = undefined;
		} else if (data.published) {
			send({ type: 'published' });
		} else if (typeof data.source === 'string') {
			send({ type: 'source', text: data.source, index: task.index });
		} else send({ type: 'result', ...data, elapsed: Date.now() - task.start, preview: task.type === 'preview' });
	}

	async function connect(message) {
		const owner = panel;
		asking = true;
		try {
			const profile = message.id ? profiles().find(p => p.id === message.id) : await profileFor(message.profile, engines);
			if (!profile || !engines.includes(profile.engine) || owner !== panel) return send({ type: 'cancelled' });
			let password = '';
			if (profile.engine !== 'sqlite' && (profile.user || profile.engine === 'ozma')) {
				const label = profile.engine !== 'ozma' ? 'Password' : profile.user ? 'Client Secret' : 'Access Token';
				password = await vscode.window.showInputBox({ password: true, ignoreFocusOut: true,
					prompt: label + ' · ' + profile.host + (profile.engine === 'ozma' && profile.user ? ' · ' + (profile.database || 'account.ozma.io') : '') });
				if (password === undefined || owner !== panel) return send({ type: 'cancelled' });
			}
			if (!vscode.workspace.isTrusted) throw Error('Trust this workspace to connect.');
			active = profile;
			const current = new Worker(path.join(__dirname, 'worker.js'), {
				workerData: { profile, password, ozmaPath: ozma && path.join(ozma, 'driver.js') },
				env: Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('PG')))
			});
			worker = current;
			const fail = () => {
				if (worker !== current) return;
				stop();
				home('Database session ended. Reconnect to continue.');
			};
			current.on('error', fail).on('exit', fail).on('message', data => {
				if (worker === current && !data.session) receive(data).catch(fail);
			});
			request({ type: 'catalog', connecting: true, save: !message.id && message.save === true });
		} finally {
			asking = false;
		}
	}

	async function handle(message) {
		if (!vscode.workspace.isTrusted || asking) return;
		const { type, index, text, mode } = message;
		if (type === 'ready') {
			if (!active || !userView) return home();
			send({ type: 'catalog', items: catalog, engine: active.engine, name: active.name, initial: true, crm: true, draft: requested?.draft });
			requested = undefined;
			return;
		}
		if (type === 'disconnect') {
			const current = worker;
			if (userView && !await userView.disconnect()) throw Error('Finish the UserView request or save or discard its changes before disconnecting.');
			if (worker !== current) return;
			stop();
			requested = undefined;
			return home();
		}
		if (pending) return;
		if (!worker) {
			if (type === 'forget') {
				await state.update('connections', profiles().filter(p => p.id !== message.id));
				home();
			} else if (type === 'connect') await connect(message);
			return;
		}
		if (type === 'crm' && active.engine === 'ozma' && catalog[index]?.kind === 'View') {
			const owner = worker;
			const next = await require(path.join(ozma, 'native.js')).open({
				vscode, worker, item: catalog[index], actions: catalog.filter(i => i.kind === 'Action').map(({ schema, name }) => ({ schema, name })),
				text: mode === 'funql' ? text : undefined,
				args: message.argumentsText, connection: active.name
			});
			if (owner !== worker) return next.dispose();
			userView?.dispose();
			userView = next;
			void next.closed.then(() => {
				if (userView !== next) return;
				userView = undefined;
				if (!panel) stop();
			});
		} else if (type === 'copy' && typeof text === 'string') {
			await vscode.env.clipboard.writeText(text);
			send({ type: 'copied' });
		} else if (type === 'editor' && typeof text === 'string') {
			const language = mode === 'javascript' ? 'javascript' : mode === 'funql' ? 'funql' : mode === 'view' || mode === 'filter' ? 'json' : 'sql';
			const document = await vscode.workspace.openTextDocument({ language, content: text });
			if (active?.engine === 'ozma' && catalog[index]) documents.set(document, { profile: active, item: catalog[index] });
			await vscode.window.showTextDocument(document, vscode.ViewColumn.Beside);
		} else if (type === 'publish' && active.engine === 'ozma' && ['View','Action','Trigger','Module'].includes(catalog[index]?.kind)) {
			const item = catalog[index], session = worker;
			asking = true;
			try {
				const answer = await vscode.window.showWarningMessage(
					'Publish ' + (item.kind === 'View' ? 'UserView' : item.kind) + ' ' + (item.kind === 'Trigger' ? '' : item.schema + '.') + item.name + ' on ' + active.host + '?',
					{ modal: true, detail: item.kind === 'View' ? 'This replaces the shared FunQL source.' : 'This replaces server-side JavaScript for everyone on this instance.' }, 'Publish');
				if (session !== worker) return;
				if (answer === 'Publish' && vscode.workspace.isTrusted) request({ type, index, text });
				else send({ type: 'cancelled' });
			} finally {
				asking = false;
			}
		} else if (['catalog', 'preview', 'source', 'query'].includes(type)) {
			request({ type, index, text, mode, argumentsText: message.argumentsText });
		}
	}

	function open(engine, draft) {
		if (!vscode.workspace.isTrusted) return vscode.window.showErrorMessage('Trust this workspace to open databases.');
		if (panel) {
			panel.reveal();
			if (draft && active?.engine === 'ozma' && !pending) return send({ type: 'draft', draft });
			if (active || asking) {
				if (engine && engine !== active?.engine) vscode.window.showInformationMessage('Disconnect the current database before switching.');
				else if (draft) vscode.window.showInformationMessage('Wait for the current request to finish.');
				return;
			}
			requested = { engine, draft };
			return home();
		}
		requested = { engine, draft };
		panel = vscode.window.createWebviewPanel('rscode.databases', standalone ? 'Ozma' : 'Databases', vscode.ViewColumn.Active,
			{ enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [] });
		panel.onDidDispose(() => {
			panel = undefined;
			if (!userView) stop();
		});
		panel.webview.onDidReceiveMessage(message => handle(message).catch(e => send({ type: 'error', error: e.message })));
		panel.webview.html = page(engines, tokenPath, design());
		context.subscriptions.push(panel);
	}

	context.subscriptions.push({ dispose: stop }, vscode.workspace.onDidChangeConfiguration(event => {
		if (panel && event.affectsConfiguration('rscode.design')) send({ type: 'design', design: design() });
	}));
	const register = (id, handler) => context.subscriptions.push(vscode.commands.registerCommand(id, handler));
	if (!standalone) register('rscode.databases.open', engine => open(engine === 'ozma' ? engine : undefined));
	else register('rscode.ozma.open', () => open('ozma'));
	if (ozma) register(standalone ? 'rscode.ozma.fromEditor' : 'rscode.databases.ozmaEditor', () => {
		const editor = vscode.window.activeTextEditor;
		if (!editor) return;
		const { document, selection } = editor;
		const mode = ['javascript', 'javascriptreact'].includes(document.languageId) ? 'javascript'
			: document.languageId === 'sql' ? 'sql' : 'funql';
		const link = documents.get(document);
		const index = link && link.profile === active && selection.isEmpty
			? catalog.findIndex(item => item.id === link.item.id && item.kind === link.item.kind) : -1;
		open('ozma', { mode, index, text: document.getText(selection.isEmpty ? undefined : selection) });
	});
}

module.exports = { activate, page };
