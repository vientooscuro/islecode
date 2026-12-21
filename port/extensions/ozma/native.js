'use strict';

const { randomUUID } = require('node:crypto');

// The worker outlives the catalog while a native tab is open. Route each reply to one tab.
const channels = new WeakMap();
function subscribe(worker, session, receive) {
	let channel = channels.get(worker);
	if (!channel) {
		const listeners = new Map();
		const dispatch = data => listeners.get(data.session)?.(data);
		channel = { listeners, dispatch };
		channels.set(worker, channel);
		worker.on('message', dispatch);
	}
	channel.listeners.set(session, receive);
	return () => {
		channel.listeners.delete(session);
		if (!channel.listeners.size) {
			worker.off('message', channel.dispatch);
			channels.delete(worker);
		}
	};
}

// The workbench holds one reply per idle tab. No public extension command accepts transactions.
async function open({ vscode, worker, actions, item, text, args, connection, canDispatch, onReady }) {
	const parameters = JSON.parse(args || '{}');
	if (!parameters || Array.isArray(parameters) || typeof parameters !== 'object') throw Error('Expected JSON view arguments.');
	if (text !== undefined && !text.trim()) throw Error('Enter FunQL to open the draft.');
	const session = randomUUID(), routingKey = randomUUID();
	const command = '_isle.ozma.userView';
	const invoke = payload => vscode.commands.executeCommand(command, { ...payload, session });
	const title = item.schema + '.' + item.name + ' · ' + connection + (text ? ' · Draft' : '');
	let disposed = false, subscribed = false, finish;
	const closed = new Promise(resolve => { finish = resolve; });
	function dispose() {
		if (disposed) return;
		disposed = true;
		unsubscribe();
		if (subscribed) worker.postMessage({ type: 'watch', session, tokens: [] });
		finish();
		void invoke({ closed: true }).then(undefined, () => {});
	}
	function watch(tokens) {
		if (disposed || !vscode.workspace.isTrusted || !Array.isArray(tokens) || tokens.length > 4096 ||
			!tokens.every(token => typeof token === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(token))) return;
		subscribed = tokens.length > 0;
		worker.postMessage({ type: 'watch', session, tokens });
	}
	async function dispatch(operation) {
		if (disposed) return;
		if (operation && canDispatch && !await canDispatch()) return dispose();
		if (disposed) return;
		if (!operation || !vscode.workspace.isTrusted) return dispose();
		worker.postMessage({ type: 'userView', session, item, text, args: parameters, language: vscode.env.language, operation });
	}
	async function receive(data) {
		if (disposed) return;
		try {
			if (data.realtime) {
				// A notification can arrive while the real request has a reply in flight.
				// Never dispatch a value returned by the event handler.
				if (!subscribed || (canDispatch && !await canDispatch()) || disposed || !vscode.workspace.isTrusted) return;
				await invoke({ realtime: data.realtime }).then(undefined, () => {});
				return;
			}
			if (data.pageToken) subscribed = true;
			await dispatch(await invoke(data));
		} catch (error) {
			dispose();
			void vscode.window.showErrorMessage(error.message);
		}
	}
	const initial = await invoke({ open: true, routingKey, title, actions, schema: item.schema, args: parameters });
	const unsubscribe = subscribe(worker, session, receive);
	const handle = { session, routingKey, watch, dispose, closed, disconnect: sessions => invoke({ disconnect: true, sessions }) };
	try {
		onReady?.(handle);
		await dispatch(initial);
	} catch (error) {
		dispose();
		throw error;
	}
	return handle;
}

module.exports = { open };
