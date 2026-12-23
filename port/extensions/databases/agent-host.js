'use strict';

// The extension host's side of _isle.databases.agent. Requests travel to the worker beside the
// panel's single pending request, under their own ids and timers.

const { createHash, randomUUID } = require('node:crypto');
const { refusal, unexplainable, namedIn } = require('./readonly');
const { own, tooLong, dialectOf } = require('./shared');

const timeout = 45000;
// How many objects one request reads or changes.
const maxObjects = 50;
// How much code a search hands over, to be masked and searched by the workbench.
const maxFound = 200, maxFoundText = 8 << 20;
const codeKinds = ['View', 'Action', 'Trigger', 'Module'];
const titleOf = ({ schema, name }) => (schema ? schema + '.' : '') + name;

// The code object of an Ozma catalog that an agent names. An entity and its UserView share a name, and an
// action and a module can, so a name that fits several is refused instead of guessed.
function codeOf(items, wanted) {
	const { schema, name, kind } = wanted ?? {};
	const found = items.filter(i => codeKinds.includes(i.kind) && i.name === name && (!schema || i.schema === schema) && (!kind || i.kind === kind));
	if (!found.length) throw own('Unknown object ' + titleOf({ schema, name }) + '. List the objects first.');
	if (found.length > 1) throw own(titleOf({ schema, name }) + ' names several objects: ' + found.map(i => titleOf(i) + ' (' + i.kind + ')').join(', ') + '. Give the name and the kind as they stand here.');
	return found[0];
}

// The revision of a source, as the worker counts it.
const revisionOf = text => createHash('sha256').update(text).digest('hex');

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
			const error = (request.explain === true ? unexplainable : refusal)(text, engine);
			return error ? { error } : {};
		}
		if (type === 'explain') {
			const { text, id } = request;
			const tables = request.tables === true;
			// A stored UserView has its name in place of a text.
			if (engine === 'ozma' && request.item) {
				const { schema, name } = codeOf(session.items, { ...request.item, kind: 'View' });
				return dispatch(worker, { type, item: { schema, name }, tables: tables ? [] : undefined }, id);
			}
			if (typeof text !== 'string' || !text.trim()) return { error: 'Enter a query.' };
			if (tooLong(text)) return { error: tooLong(text) };
			const error = unexplainable(text, engine);
			if (error) return { error };
			if (engine === 'mongodb' && !request.item) return { error: 'Choose a collection first.' };
			return dispatch(worker, { type, text, item: engine === 'mongodb' ? object(items, request.item) : undefined,
				tables: tables ? namedIn(text, engine, items).slice(0, 20).map(({ schema, name }) => ({ schema, name })) : undefined }, id);
		}
		if (['find', 'code', 'review'].includes(type)) {
			if (engine !== 'ozma') return { error: 'Only OzmaDB has code to read.' };
			if (type === 'find') {
				const { text, regex, kinds } = request;
				if (typeof text !== 'string' || !text.trim() || text.length > 200) return { error: 'Search for 1 to 200 characters.' };
				const found = await dispatch(worker, { type, text, regex: regex === true, kinds: codeKinds.filter(kind => !kinds?.length || kinds.includes(kind)) });
				if (found.error) return found;
				const same = (a, b) => a.kind === b.kind && a.schema === b.schema && a.name === b.name;
				const listed = found.objects.flatMap(object => session.items.find(item => same(item, object)) ?? []), some = listed.slice(0, maxFound);
				const code = some.length ? await dispatch(worker, { type: 'code', items: some }) : { items: [] };
				if (code.error) return code;
				let left = maxFoundText;
				const whole = some.flatMap(({ schema, name, kind }, i) => typeof code.items[i] === 'string' && (left -= code.items[i].length) >= 0 ? [{ schema, name, kind, text: code.items[i] }] : []);
				return { items: whole, truncated: found.truncated || whole.length < listed.length, skipped: found.skipped };
			}
			const wanted = type === 'code' ? request.items : request.edits;
			if (!Array.isArray(wanted) || !wanted.length || wanted.length > maxObjects) return { error: 'Name 1 to ' + maxObjects + ' objects.' };
			if (type === 'review') return dispatch(worker, { type, edits: wanted.map(({ item, text }) => ({ item: codeOf(session.items, item), text: String(text) })) });
			// One unknown name must not cost the others their code.
			const found = wanted.map(item => { try { return codeOf(session.items, item); } catch (error) { return error; } });
			const known = found.filter(item => !(item instanceof Error));
			const reply = known.length ? await dispatch(worker, { type, items: known }) : { items: [] };
			if (reply.error) return reply;
			return { items: found.map((item, i) => {
				if (item instanceof Error) return { ...wanted[i], error: item.message };
				const { schema, name, kind } = item, text = reply.items[known.indexOf(item)];
				return typeof text === 'string' ? { schema, name, kind, text, revision: revisionOf(text) } : { schema, name, kind, error: 'It is not on the server any more. Refresh the list.' };
			}) };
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

module.exports = { create, codeOf };
