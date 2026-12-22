'use strict';

// One login: its worker, catalog, panel request, UserViews, agent requests and idle timeout.
// Sessions share nothing, so a slow or dead one cannot hold up or close another.

const { randomUUID } = require('node:crypto');
const path = require('node:path');
const agentHosts = require('./agent-host');

const idleLimit = 30 * 60 * 1000;

function sameItem(a, b) {
	return a && b && a.kind === b.kind && a.id === b.id && a.name === b.name && a.schema === b.schema;
}

// The first page of the Ozma web client: src/modules.ts redirects its root to /views/user/main.
const isMain = item => item.kind === 'View' && item.schema === 'user' && item.name === 'main';

// `host` is the extension: vscode, the timers and Worker it runs with, and what a session reports back to it.
function create(host, { profile, password, name }) {
	const { vscode, setTimeout, clearTimeout, ozma } = host;
	const userViews = new Set(), opening = new Set();
	let worker, timer, idle, agents, settle;
	// `id` names this login to agents, the panel and editor links.
	const session = {
		id: randomUUID(), name, profile: { ...profile }, catalog: [], loaded: false, stopped: false,
		pending: undefined, asking: undefined, focus: 0, userViews, opening,
		ready: new Promise(resolve => { settle = resolve; }),
		opened: () => settle({}),
		request, post: message => worker.postMessage(message), touch, stop, disconnect, openUserView, agent,
	};

	function touch() {
		clearTimeout(idle);
		if (!session.stopped) idle = setTimeout(expire, idleLimit);
	}

	// A live session outlasts its panel, but not half an hour without a request.
	async function expire() {
		if (session.stopped) return;
		if (session.pending || session.asking || opening.size) return touch();
		// Unsaved UserView changes veto the disconnect, as they do for Disconnect.
		if (!await approve()) return session.stopped || touch();
		end('Disconnected after 30 minutes without requests. Choose a connection to continue.');
	}

	// One workbench update must validate every tab before disconnecting any of them.
	async function approve() {
		const views = [...userViews];
		return !views.length || await views[0].disconnect(views.map(view => view.session));
	}

	async function disconnect() {
		if (opening.size) throw Error('Wait for the UserView to open before disconnecting.');
		const question = session.asking = {};
		try {
			if (!await approve()) throw Error('Finish UserView requests and save or discard changes before disconnecting.');
			return !session.stopped;
		} finally {
			if (session.asking === question) session.asking = undefined;
		}
	}

	function stop(reason) {
		if (session.stopped) return;
		session.stopped = true;
		clearTimeout(timer);
		clearTimeout(idle);
		const busy = agents?.reset(reason);
		session.pending?.owner?.settle?.({ error: reason, hint: reason });
		for (const view of userViews) view.dispose();
		userViews.clear();
		opening.clear();
		session.pending = session.asking = undefined;
		// A worker with agent queries gets a moment to stop them on the server.
		if (busy) setTimeout(current => current.terminate(), 1000, worker);
		else worker.terminate();
		settle({ error: reason, hint: reason });
		host.removed(session, reason);
	}

	function end(reason) {
		if (session.stopped) return;
		const connecting = !session.loaded;
		stop(reason);
		host.ended(session, reason, connecting);
	}

	function request(message, owner) {
		if (session.stopped || session.pending || !host.allowed()) return false;
		session.pending = { ...message, start: Date.now(), owner };
		timer = setTimeout(() => end('Time limit exceeded. Disconnected. Check the server before retrying a write.'), 45000);
		worker.postMessage(message);
		return true;
	}

	async function receive(data) {
		const task = session.pending;
		if (!task) return;
		if (host.checking() && (!await host.canDispatch() || task !== session.pending)) return;
		clearTimeout(timer);
		session.pending = undefined;
		if (data.published) {
			const item = session.catalog[task.index];
			for (const document of vscode.workspace.textDocuments) {
				const link = host.documents.get(document);
				if (link?.profile === session.profile && sameItem(link.item, item) && link.revision === task.revision && document.getText() === task.text) {
					link.revision = data.revision;
				}
			}
		}
		if (data.items) {
			// Without a profile to add, the catalog is set in this same turn.
			const saving = task.connecting && host.save(session, task.save);
			if (saving) await saving;
			if (session.stopped) return;
			session.catalog = data.items;
			session.loaded = true;
		}
		if (task.connecting && data.error) {
			// Driver texts name the server and the account, so an agent gets none of them.
			const message = 'Could not connect to the database.' + (data.code ? ' (' + data.code + ')' : '');
			settle({ error: message, hint: message });
			stop(data.error);
		}
		host.replied(session, task, data);
	}

	// The same requests as an agent's, over the worker's second connection.
	function agent() {
		return agents ??= agentHosts.create({
			current: () => session.loaded && !session.stopped
				? { login: session.id, worker, profile: session.profile, items: session.catalog } : undefined,
			canDispatch: host.canDispatch,
		});
	}

	async function openUserView(options) {
		const ticket = {};
		opening.add(ticket);
		const live = () => !session.stopped && host.allowed() && !session.asking;
		try {
			await require(path.join(ozma, 'native.js')).open({
				vscode, worker, connection: session.profile.name, connectionId: session.profile.id, home: session.catalog.some(isMain),
				canDispatch: async () => await host.canDispatch() && !session.stopped,
				openTab: options => {
					if (!live()) throw Error('The connection is no longer available.');
					return openUserView(options);
				},
				async openSource({ item: sourceItem, source, revision, draft, session: tab }, args, canShow) {
					if (!live()) throw Error('Connection unavailable');
					const item = session.catalog.find(entry => sameItem(entry, sourceItem));
					if (!item || item.kind !== 'View') throw Error('Refresh the catalog');
					const argumentsText = JSON.stringify(args, null, 2);
					let document = vscode.workspace.textDocuments.find(doc => {
						const link = host.documents.get(doc);
						if (!link || link.profile !== session.profile || doc.isClosed || doc.languageId !== 'funql' || !sameItem(link.item, item)) return false;
						return draft ? link.session === tab : !link.session;
					});
					if (!document) document = await vscode.workspace.openTextDocument({ language: 'funql', content: source });
					if (!await canShow() || !live() || document.isClosed) throw Error('View changed');
					await vscode.window.showTextDocument(document, vscode.ViewColumn.Active);
					const link = host.documents.get(document) ?? { profile: session.profile, item, revision, session: draft ? tab : undefined };
					link.argumentsText = argumentsText;
					host.documents.set(document, link);
					host.focus(session);
				},
				// Register before dispatch. A cached page can commit before open() resolves.
				onReady(view) {
					if (session.stopped || !host.allowed()) return view.dispose();
					userViews.add(view);
					void view.closed.then(() => {
						userViews.delete(view);
					});
				},
				actions: session.catalog.filter(i => i.kind === 'Action').map(({ schema, name }) => ({ schema, name })),
				...options,
			});
		} finally {
			opening.delete(ticket);
		}
	}

	worker = new host.Worker(path.join(__dirname, 'worker.js'), {
		workerData: { profile, password, ozmaPath: ozma && path.join(ozma, 'driver.js') },
		env: Object.fromEntries(Object.entries(host.env).filter(([key]) => !key.startsWith('PG')))
	});
	// Panel, UserView and agent requests all cross here. Realtime bookkeeping is not one.
	const post = worker.postMessage.bind(worker);
	worker.postMessage = (...args) => {
		if (args[0].type !== 'watch' && args[0].type !== 'agentCancel') touch();
		post(...args);
	};
	const fail = () => end('Database session ended. Reconnect to continue.');
	worker.on('error', fail).on('exit', fail).on('message', data => {
		if (session.stopped || data.session || data.invalidate) return;
		if (data.agentId) agents?.reply(data);
		else receive(data).catch(fail);
	});
	return session;
}

module.exports = { create, isMain, sameItem };
