'use strict';

const { randomUUID } = require('node:crypto');
const files = require('./files');
const { validName } = require('./driver');

// The worker outlives the catalog while a native tab is open. Route each reply to one tab.
const channels = new WeakMap();
function subscribe(worker, session, receive) {
	let channel = channels.get(worker);
	if (!channel) {
		const listeners = new Map();
		const dispatch = data => {
			if (data.invalidate) {
				for (const receive of listeners.values()) void receive(data);
			} else {
				void listeners.get(data.session)?.(data);
			}
		};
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
async function open({ vscode, worker, actions, item, text, args, connection, canDispatch, onReady, openTab, target, defaults, openSource, revision, connectionId, home, main }) {
	const parameters = JSON.parse(args || '{}');
	if (!parameters || Array.isArray(parameters) || typeof parameters !== 'object') throw Error('Expected JSON view arguments.');
	if (text !== undefined && !text.trim()) throw Error('Enter FunQL to open the draft.');
	const session = randomUUID(), routingKey = randomUUID();
	const command = '_isle.ozma.userView';
	const invoke = payload => vscode.commands.executeCommand(command, { ...payload, session });
	// 1 and 4 are the light kinds of vscode.ColorThemeKind.
	const scheme = () => {
		const kind = vscode.window?.activeColorTheme?.kind;
		return kind === undefined ? {} : { dark: kind !== 1 && kind !== 4 };
	};
	const title = item.schema + '.' + item.name + ' · ' + connection + (text ? ' · Draft' : '');
	let disposed = false, subscribed = false, finish, exportJob, sourceJob, lookup;
	const closed = new Promise(resolve => { finish = resolve; });
	function dispose() {
		if (disposed) return;
		disposed = true;
		endLookup();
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
	// At most one read per tab. Only accept a typed picker source and exact IDs.
	// The worker constructs the operation, so this route can never run a write.
	function labels(request) {
		if (disposed || lookup || !vscode.workspace.isTrusted || !request || Object.keys(request).some(k => k !== 'source' && k !== 'ids')) return;
		const { source, ids } = request;
		const { entity, field, view } = source ?? {};
		if (!validName(entity?.schema) || !validName(entity?.name) ||
			!Array.isArray(ids) || !ids.length || ids.length > 250 || !ids.every(Number.isSafeInteger) ||
			(field !== undefined && (!validName(field) || view !== undefined)) ||
			(view !== undefined && (!validName(view?.schema) || !validName(view.name) || !view.args || typeof view.args !== 'object' || Array.isArray(view.args)))) return;
		const picker = { entity: { schema: entity.schema, name: entity.name } };
		if (field !== undefined) picker.field = field;
		if (view) picker.view = { schema: view.schema, name: view.name, args: view.args };
		const labelId = randomUUID();
		return new Promise(resolve => {
			lookup = { labelId, resolve };
			try { worker.postMessage({ type: 'labels', session, labelId, source: picker, ids }); }
			catch { endLookup(); }
		});
	}
	function endLookup(result) {
		lookup?.resolve(result);
		lookup = undefined;
	}
	async function beginExport(operation) {
		const job = { id: randomUUID(), invalid: false };
		exportJob = job;
		try {
			job.destination = await files.choose(vscode, operation);
			if (!job.destination) return { exported: false };
			if (!await canSave(job)) return { exported: false, error: 'The view changed. Export again.' };
			worker.postMessage({ type: 'userView', session, exportId: job.id, item, text, args: parameters, language: vscode.env.language, ...scheme(), operation });
		} catch {
			return { exported: false, error: 'Choose a local file with the requested extension.' };
		}
	}
	function active(job) {
		return !disposed && job === exportJob && !job.invalid && vscode.workspace.isTrusted;
	}
	async function canSave(job) {
		return active(job) && (!canDispatch || await canDispatch()) && active(job) && await invoke({ checkFile: true }) === true && active(job);
	}
	async function finishExport(data) {
		const job = exportJob;
		if (!job || job.id !== data.exportId || job.saving) return;
		job.saving = true;
		let status;
		try {
			if (data.error || data.reload || !data.bytes) {
				status = { exported: false, error: data.error || 'The view changed. Export again.' };
			} else if (await files.save(job.destination, data.bytes, () => canSave(job), () => active(job))) {
				status = { exported: true };
			} else {
				status = { exported: false, error: 'The view changed. Export again.' };
			}
		} catch {
			status = { exported: false, error: 'Could not save the file. Check the destination.' };
		}
		exportJob = undefined;
		if (!disposed) await dispatch(await invoke(status));
	}
	// Only the editor callback sees the source. The workbench receives a probe
	// and a completion, never FunQL through the command channel.
	async function editSource(operation) {
		const ref = operation.target ?? item;
		if (!openSource || !validName(ref?.schema) || !validName(ref?.name) || !operation.args ||
			typeof operation.args !== 'object' || Array.isArray(operation.args)) {
			return dispatch(await invoke({ resume: true, error: 'The UserView source is unavailable.' }));
		}
		const target = { schema: ref.schema, name: ref.name };
		const job = sourceJob = { id: randomUUID(), target, args: operation.args, invalid: false };
		if (operation.target == null && text !== undefined) {
			return showSource({ session, sourceId: job.id, item, source: text, revision, draft: true });
		}
		worker.postMessage({ type: 'viewSource', session, sourceId: job.id, target });
	}

	async function showSource(data) {
		const job = sourceJob;
		if (!job || job.id !== data.sourceId || job.opening) return;
		job.opening = true;
		const resume = { resume: true };
		const current = () => !disposed && job === sourceJob && !job.invalid && vscode.workspace.isTrusted;
		const canShow = async () => current() && (!canDispatch || await canDispatch()) &&
			current() && await invoke({ checkSource: true }) === true && current();
		try {
			if (data.error || data.item?.kind !== 'View' || data.item.schema !== job.target.schema ||
				data.item.name !== job.target.name || typeof data.source !== 'string' || !await canShow()) {
				throw Error('Unavailable source');
			}
			await openSource(data, job.args, canShow);
		} catch {
			resume.error = 'Could not open the UserView source. Check access and refresh the catalog.';
		}
		sourceJob = undefined;
		if (!disposed) await dispatch(await invoke(resume));
	}

	async function dispatch(operation) {
		while (!disposed) {
			if (operation && canDispatch && !await canDispatch()) return dispose();
			if (disposed) return;
			if (!operation || !vscode.workspace.isTrusted) return dispose();
			if (operation.type === 'editSource') return editSource(operation);
			if (operation.type === 'export') {
				const status = await beginExport(operation);
				if (!status || disposed) return;
				exportJob = undefined;
				operation = await invoke(status);
				continue;
			}
			if (operation.type !== 'openTab') {
				worker.postMessage({ type: 'userView', session, item, text, args: parameters, language: vscode.env.language, ...scheme(), operation });
				return;
			}
			// Start a named view through the catalog's normal registration path. The
			// parent's draft query and parameters belong only to its own session.
			const child = operation.target;
			const resume = { resume: true };
			try {
				if (!openTab || !validName(child?.schema) || !validName(child?.name) ||
					!child.args || typeof child.args !== 'object' || Array.isArray(child.args)) throw Error('Invalid UserView link.');
				await openTab({
					item: { kind: 'View', schema: child.schema, name: child.name },
					args: JSON.stringify(child.args), target: child, defaults: operation.defaults,
				});
			} catch {
				resume.error = 'Could not open the UserView in a new tab.';
			}
			if (disposed) return;
			operation = await invoke(resume);
		}
	}
	async function receive(data) {
		if (disposed) return;
		try {
			if (data.invalidate) {
				if (sourceJob) sourceJob.invalid = true;
				endLookup();
				if (exportJob && (exportJob.saving || data.invalidate.reason !== 'auth')) exportJob.invalid = true;
				// Deliver before any later result, even for tabs without a live feed.
				await invoke({ invalidate: data.invalidate }).then(undefined, () => {});
				return;
			}
			if (data.realtime) {
				// A notification can arrive while the real request has a reply in flight.
				// Never dispatch a value returned by the event handler.
				if (!subscribed || (canDispatch && !await canDispatch()) || disposed || !vscode.workspace.isTrusted) return;
				await invoke({ realtime: data.realtime }).then(undefined, () => {});
				return;
			}
			if (data.colors) {
				await invoke({ colors: data.colors }).then(undefined, () => {});
				return;
			}
			if (data.labelId) {
				if (lookup?.labelId !== data.labelId) return;
				const allowed = !canDispatch || await canDispatch();
				if (lookup?.labelId === data.labelId) {
					const { generation, options } = data;
					endLookup(allowed && vscode.workspace.isTrusted ? { generation, options } : undefined);
				}
				return;
			}
			if (data.sourceId || data.source !== undefined || sourceJob) {
				await showSource(data);
				return;
			}
			if (data.exportId || data.bytes || exportJob) {
				await finishExport(data);
				return;
			}
			if (data.pageToken) subscribed = true;
			await dispatch(await invoke(data));
		} catch (error) {
			dispose();
			void vscode.window.showErrorMessage(error.message);
		}
	}
	const initial = await invoke({ open: true, ...(openSource && { editSource: true }), routingKey, title, actions, schema: item.schema, name: item.name, args: parameters, connection: connectionId, home: home === true, ...(main && { main }), ...(target && { target, defaults }) });
	const unsubscribe = subscribe(worker, session, receive);
	const handle = { session, routingKey, watch, labels, dispose, closed, disconnect: sessions => invoke({ disconnect: true, sessions }) };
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
