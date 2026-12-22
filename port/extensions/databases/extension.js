'use strict';

const vscode = require('vscode');
const { Worker } = require('node:worker_threads');
const { randomUUID } = require('node:crypto');
const { readFileSync, existsSync } = require('node:fs');
const path = require('node:path');

function sameItem(a, b) {
	return a && b && a.kind === b.kind && a.id === b.id && a.name === b.name && a.schema === b.schema;
}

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
	const userViews = new Set(), opening = new Set();
	let catalog = [];
	const state = context.workspaceState;
	let panel, panelId, worker, pending, active, timer, requested, asking;
	// `login` is set once a connection's catalog is loaded, and names that connection to agents.
	let login, agents;
	let trusted = true, checking;
	const allowed = () => trusted && vscode.workspace.isTrusted;
	const profiles = () => state.get('connections', []);
	const send = message => allowed() && panel?.webview.postMessage(message);
	const home = error => send({ type: 'home', profiles: profiles().filter(p => engines.includes(p.engine)).map(({ id, engine, name }) => ({ id, engine, name })),
		engine: requested?.engine, error });

	function stop() {
		clearTimeout(timer);
		asking?.cancel?.();
		asking = undefined;
		opening.clear();
		const busy = agents?.reset(allowed() ? 'The database was disconnected.' : 'Workspace trust was removed.');
		login = undefined;
		for (const view of userViews) view.dispose();
		userViews.clear();
		// A worker with agent queries gets a moment to stop them on the server.
		if (busy) setTimeout(current => current.terminate(), 1000, worker);
		else worker?.terminate();
		if (active) requested = undefined;
		worker = pending = active = undefined;
		catalog = [];
		updateCatalog([]);
	}

	function stopIfUnused() {
		if (!panel && !userViews.size && !opening.size) stop();
	}

	// The host can keep its old workspace.isTrusted after a restart veto. A command
	// invocation never supplies a trust value or authorizes disconnecting a worker.
	async function checkTrust(initial) {
		const command = '_isle.databases.workspaceTrusted';
		let result;
		try {
			if (initial && !(await vscode.commands.getCommands(false)).includes(command)) return;
			result = await vscode.commands.executeCommand(command);
		} catch {
			return; // Standalone VS Code has no native workbench command.
		}
		if (typeof result !== 'boolean') return;
		trusted = result;
		if (!trusted) {
			const previous = panel;
			panel = panelId = requested = undefined;
			stop();
			previous?.dispose();
		}
	}

	function verifyTrust(initial = false) {
		const probe = checking ? checking.then(() => checkTrust(initial)) : checkTrust(initial);
		checking = probe;
		return probe.finally(() => {
			if (checking === probe) checking = undefined;
		});
	}

	async function canDispatch() {
		while (checking) await checking;
		return allowed();
	}

	async function openUserView(options) {
		const owner = worker;
		const ticket = {};
		opening.add(ticket);
		try {
			await require(path.join(ozma, 'native.js')).open({
				vscode, worker: owner, connection: active.name, canDispatch: async () => await canDispatch() && owner === worker,
				openTab: options => {
					if (owner !== worker || !allowed() || asking) throw Error('The connection is no longer available.');
					return openUserView(options);
				},
				async openSource({ item: sourceItem, source, revision, draft, session }, args, canShow) {
					if (owner !== worker || !allowed() || asking) throw Error('Connection unavailable');
					const item = catalog.find(entry => sameItem(entry, sourceItem));
					if (!item || item.kind !== 'View') throw Error('Refresh the catalog');
					const profile = active;
					const argumentsText = JSON.stringify(args, null, 2);
					let document = vscode.workspace.textDocuments.find(doc => {
						const link = documents.get(doc);
						if (!link || link.profile !== profile || doc.isClosed || doc.languageId !== 'funql' || !sameItem(link.item, item)) return false;
						return draft ? link.session === session : !link.session;
					});
					if (!document) document = await vscode.workspace.openTextDocument({ language: 'funql', content: source });
					if (!await canShow() || profile !== active || owner !== worker || asking || document.isClosed) throw Error('View changed');
					await vscode.window.showTextDocument(document, vscode.ViewColumn.Active);
					const link = documents.get(document) ?? { profile, item, revision, session: draft ? session : undefined };
					link.argumentsText = argumentsText;
					documents.set(document, link);
				},
				// Register before dispatch. A cached page can commit before open() resolves.
				onReady(view) {
					if (owner !== worker || !allowed()) return view.dispose();
					userViews.add(view);
					void view.closed.then(() => {
						if (userViews.delete(view)) stopIfUnused();
					});
				},
				actions: catalog.filter(i => i.kind === 'Action').map(({ schema, name }) => ({ schema, name })),
				...options,
			});
		} finally {
			if (opening.delete(ticket)) stopIfUnused();
		}
	}

	function request(message) {
		if (!worker || pending || !allowed()) return;
		pending = { ...message, start: Date.now(), owner: panelId };
		timer = setTimeout(() => {
			stop();
			home('Time limit exceeded. Disconnected. Check the server before retrying a write.');
		}, 45000);
		worker.postMessage(message);
	}

	function showCatalog(initial) {
		const { engine, name } = active;
		const draft = engine === 'ozma' ? requested?.draft : undefined;
		if (draft && requested.item) draft.index = catalog.findIndex(i => sameItem(i, requested.item));
		send({ type: 'catalog', items: catalog, engine, name, initial, crm: engine === 'ozma', draft });
		requested = undefined;
	}

	async function receive(data) {
		const task = pending;
		if (!task) return;
		if (checking && (!await canDispatch() || task !== pending)) return;
		clearTimeout(timer);
		pending = undefined;
		if (data.published) {
			const item = catalog[task.index];
			for (const document of vscode.workspace.textDocuments) {
				const link = documents.get(document);
				if (link?.profile === active && sameItem(link.item, item) && link.revision === task.revision && document.getText() === task.text) {
					link.revision = data.revision;
				}
			}
		}
		if (data.items) {
			const session = active;
			if (task.save) await state.update('connections', [...profiles(), session]);
			if (active !== session) return;
			catalog = data.items;
			login ??= randomUUID();
			if (session.engine === 'ozma') updateCatalog(catalog);
		}
		// A UserView can keep the worker alive after the catalog has closed.
		// A new panel gets its own draft, never the abandoned panel's reply.
		if (task.owner !== panelId) {
			if (panelId && task.reopen === panelId) showCatalog(true);
			return;
		}
		if (data.error) {
			if (task.connecting) stop();
			send({ type: 'error', error: data.error });
		} else if (data.items) {
			showCatalog(task.connecting);
		} else if (data.published) {
			send({ type: 'published', revision: data.revision });
		} else if (typeof data.source === 'string') {
			send({ type: 'source', text: data.source, revision: data.revision, index: task.index });
		} else send({ type: 'result', ...data, elapsed: Date.now() - task.start, preview: task.type === 'preview' });
	}

	async function connect(message, owner) {
		const token = vscode.CancellationTokenSource && new vscode.CancellationTokenSource();
		const question = asking = { cancel: () => token?.cancel() };
		try {
			const profile = message.id ? profiles().find(p => p.id === message.id) : await profileFor(message.profile, engines);
			if (owner !== panelId || asking !== question || !allowed()) return;
			if (!profile || !engines.includes(profile.engine)) return send({ type: 'cancelled' });
			let password = '';
			if (profile.engine !== 'sqlite' && (profile.user || profile.engine === 'ozma')) {
				const label = profile.engine !== 'ozma' ? 'Password' : profile.user ? 'Client Secret' : 'Access Token';
				password = await vscode.window.showInputBox({ password: true, ignoreFocusOut: true,
					prompt: label + ' · ' + profile.host + (profile.engine === 'ozma' && profile.user ? ' · ' + (profile.database || 'account.ozma.io') : '') }, token?.token);
				if (owner !== panelId || asking !== question) return;
				if (password === undefined) return send({ type: 'cancelled' });
			}
			if (!await canDispatch() || owner !== panelId || asking !== question) return;
			// Each login owns its editor links, including a second login to the same saved profile.
			active = { ...profile };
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
				if (worker !== current || data.session || data.invalidate) return;
				if (data.agentId) agents?.reply(data);
				else receive(data).catch(fail);
			});
			request({ type: 'catalog', connecting: true, save: !message.id && message.save === true });
		} finally {
			token?.dispose();
			if (asking === question) asking = undefined;
		}
	}

	async function handle(message, owner) {
		if (checking) await canDispatch();
		if (!allowed() || panelId !== owner) return;
		const { type, index, text, mode } = message;
		if (type === 'ready') {
			if (!active || (!userViews.size && !opening.size)) return home();
			if (pending) pending.reopen = owner;
			else showCatalog(true);
			return;
		}
		if (asking) return;
		if (type === 'disconnect') {
			const current = worker;
			if (opening.size) throw Error('Wait for the UserView to open before disconnecting.');
			const question = asking = {};
			try {
				// One workbench update must validate every tab before disconnecting any of them.
				const views = [...userViews];
				if (views.length && !await views[0].disconnect(views.map(view => view.session))) {
					throw Error('Finish UserView requests and save or discard changes before disconnecting.');
				}
				if (worker !== current) return;
				stop();
				requested = undefined;
				return home();
			} finally {
				if (asking === question) asking = undefined;
			}
		}
		if (pending) return;
		if (!worker) {
			if (type === 'forget') {
				await state.update('connections', profiles().filter(p => p.id !== message.id));
				if (panelId === owner) home();
			} else if (type === 'connect') await connect(message, owner);
			return;
		}
		if (type === 'crm' && active.engine === 'ozma' && catalog[index]?.kind === 'View') {
			await openUserView({ item: catalog[index], text: mode === 'funql' ? text : undefined, revision: message.revision, args: message.argumentsText });
		} else if (type === 'copy' && typeof text === 'string') {
			await vscode.env.clipboard.writeText(text);
			if (panelId === owner) send({ type: 'copied' });
		} else if (type === 'editor' && typeof text === 'string') {
			const language = mode === 'javascript' ? 'javascript' : mode === 'funql' ? 'funql' : mode === 'view' || mode === 'filter' ? 'json' : 'sql';
			const profile = active, item = catalog[index];
			const document = await vscode.workspace.openTextDocument({ language, content: text });
			if (!await canDispatch() || panelId !== owner || active !== profile) return;
			if (item && profile?.engine === 'ozma' && (mode === 'funql' || mode === 'javascript')) {
				documents.set(document, { profile, item, revision: message.revision, argumentsText: message.argumentsText });
			}
			await vscode.window.showTextDocument(document, vscode.ViewColumn.Beside);
		} else if (type === 'publish' && active.engine === 'ozma' && ['View','Action','Trigger','Module'].includes(catalog[index]?.kind)) {
			const item = catalog[index], session = worker;
			const question = asking = {};
			try {
				const answer = await vscode.window.showWarningMessage(
					'Publish ' + (item.kind === 'View' ? 'UserView' : item.kind) + ' ' + (item.kind === 'Trigger' ? '' : item.schema + '.') + item.name + ' on ' + active.host + '?',
					{ modal: true, detail: item.kind === 'View' ? 'This replaces the shared FunQL source.' : 'This replaces server-side JavaScript for everyone on this instance.' }, 'Publish');
				if (!await canDispatch() || session !== worker || owner !== panelId) return;
				if (answer === 'Publish') request({ type, index, text, revision: message.revision });
				else send({ type: 'cancelled' });
			} finally {
				if (asking === question) asking = undefined;
			}
		} else if (['catalog', 'preview', 'source', 'query'].includes(type)) {
			request({ type, index, text, mode, argumentsText: message.argumentsText });
		}
	}

	function open(engine, draft, origin) {
		if (checking) return checking.then(() => open(engine, draft, origin));
		if (origin && origin !== active) return vscode.window.showErrorMessage('This editor belongs to a previous connection. Open the source again to merge your changes.');
		if (!allowed()) return vscode.window.showErrorMessage('Trust this workspace to open databases.');
		if (panel) {
			panel.reveal();
			if (draft && active?.engine === 'ozma' && !pending && !asking) return send({ type: 'draft', draft });
			if (active || asking) {
				if (engine && engine !== active?.engine) vscode.window.showInformationMessage('Disconnect the current database before switching.');
				else if (draft) vscode.window.showInformationMessage('Wait for the current request to finish.');
				return;
			}
			requested = { engine, draft };
			return home();
		}
		requested = { engine, draft, item: catalog[draft?.index] };
		panel = vscode.window.createWebviewPanel('rscode.databases', standalone ? 'Ozma' : 'Databases', vscode.ViewColumn.Active,
			{ enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [] });
		const owner = panelId = {};
		panel.onDidDispose(() => {
			if (panelId !== owner) return;
			panel = panelId = undefined;
			stopIfUnused();
		});
		panel.webview.onDidReceiveMessage(message => handle(message, owner).catch(e => {
			if (panelId === owner) send({ type: 'error', error: e.message });
		}));
		panel.webview.html = page(engines, tokenPath, design());
		context.subscriptions.push(panel);
	}

	context.subscriptions.push({ dispose: stop }, vscode.workspace.onDidChangeConfiguration(event => {
		if (panel && event.affectsConfiguration('rscode.design')) send({ type: 'design', design: design() });
	}));
	const register = (id, handler) => context.subscriptions.push(vscode.commands.registerCommand(id, handler));
	register('_isle.databases.checkTrust', () => verifyTrust());
	register('_isle.databases.agent', request => {
		agents ??= require(path.join(__dirname, 'agent-host.js')).create({
			current: () => login ? { login, worker, profile: active, items: catalog } : undefined,
			canDispatch,
		});
		return agents.handle(request);
	});
	if (ozma) register('_isle.ozma.watch', async (routingKey, tokens) => {
		if (typeof routingKey !== 'string' || !await canDispatch()) return;
		for (const view of userViews) {
			if (view.routingKey === routingKey) return view.watch(tokens);
		}
	});
	if (ozma) register('_isle.ozma.labels', async (routingKey, request) => {
		if (typeof routingKey !== 'string' || !await canDispatch() || active?.engine !== 'ozma') return;
		for (const view of userViews) {
			if (view.routingKey === routingKey) return view.labels(request);
		}
	});
	// Activation itself can happen after a restart was vetoed.
	if (vscode.commands.getCommands) void verifyTrust(true);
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
			? catalog.findIndex(item => sameItem(item, link.item)) : -1;
		open('ozma', {
			mode, index, text: document.getText(selection.isEmpty ? undefined : selection),
			...(index >= 0 && { revision: link.revision, argumentsText: link.argumentsText }),
		}, link?.profile);
	});
}

module.exports = { activate, page };
