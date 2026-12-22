'use strict';

// The extension host's side of _isle.databases.agent. Requests travel to the worker beside the
// panel's single pending request, under their own ids and timers.

const { randomUUID } = require('node:crypto');
const { refusal } = require('./readonly');
const { own, tooLong, dialectOf } = require('./shared');

const timeout = 45000;

// One per session. `current` returns its connection once the catalog is loaded, else undefined.
function create({ current, canDispatch }) {
	const pending = new Map();

	function settle(agentId, reply) {
		const request = pending.get(agentId);
		if (!request) return;
		pending.delete(agentId);
		clearTimeout(request.timer);
		request.resolve(reply);
	}

	function abandon(agentId, error, worker) {
		settle(agentId, { error, hint: error });
		worker.postMessage({ type: 'agentCancel', agentId });
	}

	function dispatch(worker, request, id) {
		const agentId = randomUUID();
		return new Promise(resolve => {
			const timer = setTimeout(() => abandon(agentId, 'Time limit exceeded.', worker), timeout);
			pending.set(agentId, { resolve, timer, id, worker });
			worker.postMessage({ type: 'agent', agentId, request });
		});
	}

	// Only what the catalog lists can be named.
	function object(items, wanted) {
		const name = typeof wanted === 'string' ? wanted : wanted?.name;
		const schema = wanted?.schema || undefined;
		const found = items.filter(i => i.name === name && (!schema || i.schema === schema));
		const item = found.find(i => i.schema === 'public') ?? found[0];
		if (!item) throw own('Unknown object ' + (schema ? schema + '.' : '') + name + '. List the objects first.');
		return item.schema ? { schema: item.schema, name: item.name } : { name: item.name };
	}

	async function handle(request) {
		const { type } = request ?? {};
		if (!await canDispatch()) return { error: 'Trust this workspace to open databases.' };
		const session = current();
		if (!session || request.source !== session.login) return { error: 'This data source is no longer connected. Add it again.' };
		const { worker } = session;
		const engine = dialectOf(session.profile.engine);
		// Ozma also lists views and code, which cannot be queried.
		const items = engine === 'ozma' && !(type === 'schema' && request.all === true) ? session.items.filter(i => i.kind === 'Entity') : session.items;
		if (type === 'schema') {
			const filter = String(request.filter ?? '').toLowerCase();
			const found = items.filter(i => ((i.schema ? i.schema + '.' : '') + i.name).toLowerCase().includes(filter));
			return {
				items: found.slice(0, 400).map(({ schema, name, kind }) => schema ? { schema, name, kind } : { name, kind }),
				truncated: found.length > 400,
			};
		}
		if (type === 'describe') {
			if (!Array.isArray(request.items) || !request.items.length || request.items.length > 20) return { error: 'Name 1 to 20 objects.' };
			return dispatch(worker, { type, items: request.items.map(wanted => object(items, wanted)) });
		}
		if (type === 'check') {
			const { text, item } = request;
			if (typeof text !== 'string' || !text.trim()) return { error: 'Enter a query.' };
			if (tooLong(text)) return { error: tooLong(text) };
			if (engine === 'mongodb') {
				if (!item) return { error: 'Choose a collection first.' };
				object(items, item);
			}
			const error = refusal(text, engine);
			return error ? { error } : {};
		}
		// `rows` is a combine input: the same query, without the display limits.
		if (type === 'query' || type === 'rows') {
			const { text, args, id } = request;
			if (typeof text !== 'string' || !text.trim()) return { error: 'Enter a query.' };
			if (tooLong(text)) return { error: tooLong(text) };
			const item = engine === 'mongodb' && request.item ? object(items, request.item) : undefined;
			const limit = Number.isInteger(request.limit) && request.limit > 0 ? Math.min(request.limit, 1000) : 1000;
			return dispatch(worker, { type, text, item, args, ...(type === 'query' && { limit }) }, id);
		}
		if (type === 'cancel') {
			for (const [agentId, waiting] of pending) {
				if (request.id !== undefined && waiting.id === request.id) abandon(agentId, 'Cancelled.', worker);
			}
			return {};
		}
		return { error: 'Unknown request.' };
	}

	// The host's own texts are safe to hint with. The worker's replies already decided.
	const hinted = reply => reply.error && reply.hint === undefined ? { ...reply, hint: reply.error } : reply;

	const answer = request => handle(request).then(hinted,
		error => ({ error: error.message, hint: error.safe ? error.message : 'The request failed.' }));

	return {
		// `rows` never comes from outside: it skips the limits of an agent's own query.
		handle: request => request?.type === 'rows' ? Promise.resolve({ error: 'Unknown request.', hint: 'Unknown request.' }) : answer(request),
		rows: request => answer({ ...request, type: 'rows' }),
		reply: ({ agentId, ...reply }) => settle(agentId, reply.error && !reply.hint ? { ...reply, hint: 'The request failed.' } : reply),
		// Returns whether the worker still has queries to stop.
		reset(error) {
			const busy = pending.size > 0;
			for (const [agentId, { worker }] of pending) abandon(agentId, error, worker);
			return busy;
		},
	};
}

module.exports = { create };
