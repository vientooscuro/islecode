'use strict';

// OzmaDBSchema/src/System.cs has different name and source fields for each object.
const metadata = new Map([
	['Entity', ['entities', 'name']],
	['View', ['user_views', 'name', 'query']],
	['Action', ['actions', 'name', 'function']],
	['Trigger', ['triggers', 'full_name', 'procedure']],
	['Module', ['modules', 'path', 'source']],
]);

function endpoint(input) {
	let url;
	try { url = new URL(input); } catch { throw new Error('Invalid Ozma endpoint.'); }
	const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
	if ((url.protocol !== 'https:' && !(local && url.protocol === 'http:')) ||
		url.username || url.password || url.search || url.hash) {
		throw new Error('Use an HTTPS endpoint without credentials, parameters or fragments.');
	}
	return url.href.replace(/\/+$/, '');
}

function segment(name) {
	if (!name || name === '.' || name === '..') throw new Error('Invalid view name.');
	return encodeURIComponent(name);
}

function diagnostics(result) {
	const rows = [...result.errors, ...(result.warnings ?? [])]
		.map(issue => [issue.kind, issue.line, issue.column, issue.message]);
	if (!rows.length) rows.push(['OK', null, null, 'Validation passed']);
	return { columns: ['Status', 'Line', 'Column', 'Message'], rows };
}

async function connect({ host, user, database }, password = '') {
	const base = endpoint(/^[a-z0-9][a-z0-9-]{0,62}$/i.test(host) ? `https://${host}.api.ozma.org` : host);
	const tokenUrl = user && endpoint(database || 'https://account.ozma.io/auth/realms/default/protocol/openid-connect/token');
	if (user && !password) throw new Error('Enter an OAuth client secret.');
	const controller = new AbortController();
	let token = user ? null : password;
	let expires = 0;

	async function post(url, body, auth, method = 'POST') {
		const headers = {};
		if (auth) headers.authorization = 'Bearer ' + auth;
		if (!(body instanceof URLSearchParams)) {
			headers['content-type'] = 'application/json';
			body = JSON.stringify(body);
		}
		const response = await fetch(url, {
			method, body, headers, redirect: 'error',
			signal: AbortSignal.any([controller.signal, AbortSignal.timeout(30000)]),
		}).catch(() => { throw new Error('Ozma request failed. Check the endpoint, TLS and connection.'); });
		if (!response.ok) {
			await response.body?.cancel();
			const target = url === tokenUrl ? 'OAuth' : 'Ozma';
			const hint = response.status === 403 ? ' Check permissions.' :
				response.status === 401 ? ' Check credentials.' :
				response.status === 404 ? ' Check server support for this API.' : '';
			throw new Error(`${target} HTTP ${response.status}.${hint}`);
		}
		try { return await response.json(); } catch { throw new Error('Expected an Ozma JSON response.'); }
	}

	async function request(path, data, method) {
		if (user && Date.now() >= expires) {
			const result = await post(tokenUrl, new URLSearchParams({
				grant_type: 'client_credentials', client_id: user, client_secret: password,
			}));
			if (!result.access_token) throw new Error('OAuth did not return an access token.');
			token = result.access_token;
			expires = Date.now() + Math.max(0, (Number(result.expires_in) || 60) - 10) * 1000;
		}
		return post(base + path, data, token, method);
	}

	async function entries({ limit, offset, render, ...body }, item) {
		const path = item ? 'by_name/' + segment(item.schema) + '/' + segment(item.name) : 'anonymous';
		const { info, result } = await request('/views/' + path + '/entries', { args: {}, ...body, chunk: { limit, offset } });
		const visible = info.columns.map((column, index) => ({ column, index, attrs: result.columnAttributes?.[index] }))
			.filter(({ attrs }) => !render || attrs?.visible !== false);
		return {
			...(render && result.attributes?.type === 'form' ? { form: true } : {}),
			columns: visible.map(({ column, attrs }) => {
				const caption = render && attrs?.caption;
				return typeof caption === 'string' && caption ? caption : column.name;
			}),
			rows: result.rows.slice(0, limit).map(row => visible.map(({ index }) => {
				const cell = row.values[index];
				return render ? cell.pun ?? cell.value ?? null : cell.value ?? null;
			})),
		};
	}

	async function catalog() {
		const items = [];
		for (const [kind, [table, field]] of metadata) {
			// Some roles can read the entity catalog but have no access to source tables.
			const query = `select schema_id=>name as schema_name, ${field}, id from public.${table} order by id`;
			try {
				let lastId;
				for (let offset = 0; ; offset += 500) {
					const { rows } = await entries({ query, offset, limit: 500 });
					if (rows.length && rows[0][2] <= lastId) throw new Error('Ozma ignored catalog pagination.');
					lastId = rows.at(-1)?.[2];
					for (const [schema, name, id] of rows) items.push({ schema, name, id, kind });
					if (rows.length < 500) break;
				}
			} catch (error) {
				if (kind === 'Entity' || !/^Ozma HTTP (400|403|404)\./.test(error.message)) throw error;
			}
		}
		const entities = new Map(items.filter(item => item.kind === 'Entity').map(item => [item.id, item]));
		for (const table of ['column_fields', 'computed_fields']) {
			const query = `select entity_id, array_agg(name) as fields from public.${table} group by entity_id order by entity_id`;
			try {
				for (let offset = 0; offset < entities.size; offset += 500) {
					const { rows } = await entries({ query, limit: 500, offset });
					for (const [id, fields] of rows) {
						const entity = entities.get(id);
						if (entity && Array.isArray(fields)) entity.fields = [...(entity.fields || ['id']), ...fields];
					}
					if (rows.length < 500) break;
				}
			} catch (error) {
				if (!/^Ozma HTTP (400|403|404)\./.test(error.message)) throw error;
			}
		}
		return items;
	}

	async function source({ kind, id }) {
		const [table, , field] = metadata.get(kind) ?? [];
		if (!field || !Number.isSafeInteger(id)) throw new Error('Invalid Ozma source object.');
		const query = `select "${field}" from public.${table} where id = ${id}`;
		const { rows } = await entries({ query, limit: 1 });
		if (typeof rows[0]?.[0] !== 'string') throw new Error('Ozma source is unavailable.');
		return rows[0][0];
	}

	function preview(item) {
		if (item.kind === 'View') return '{}';
		return `select * from ${JSON.stringify(item.schema)}.${JSON.stringify(item.name)}`;
	}

	async function query(text, item, limit, mode, kind, args = {}) {
		if (mode === 'sql') {
			const result = await request('/introspection/sql', { sql: text, maxRows: Math.min(5000, limit) });
			if (!result.ok) return diagnostics(result);
			return { columns: result.columns.map(column => column.name), rows: result.rows.slice(0, limit) };
		}
		if (mode === 'validate') {
			const result = await request('/introspection/funql/validate', { query: text });
			if (!result.ok) return diagnostics(result);
			return { columns: ['Status', 'Columns', 'Arguments', 'Used', 'SQL'],
				rows: [['OK', result.columns, result.arguments, result.used, result.sql]] };
		}
		if (mode === 'javascript') {
			const target = kind ?? item?.kind?.toLowerCase();
			return diagnostics(await request('/introspection/code/check', {
				kind: ['action', 'trigger', 'module'].includes(target) ? target : 'module', source: text,
			}));
		}
		if (mode === 'view' || (!mode && item?.kind === 'View')) {
			if (item?.kind !== 'View') throw new Error('Select an Ozma view.');
			let args;
			try { args = JSON.parse(text); } catch {}
			if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('Enter view arguments as a JSON object.');
			return entries({ args, limit, render: true }, item);
		}
		return entries({ query: text, limit, render: true, args });
	}

	async function publish(item, original, text) {
		const [table, identity, field] = metadata.get(item?.kind) ?? [];
		if (!field || !Number.isSafeInteger(item.id) || typeof original !== 'string') throw Error('Load the source before publishing.');
		if (typeof text !== 'string' || !text.trim()) throw Error('Cannot publish empty source.');
		if (text === original) throw Error('No changes to publish.');
		const { rows } = await entries({
			query: `select schema_id=>name as schema_name, "${identity}", "${field}" from public.${table} where id = ${item.id}`, limit: 1
		});
		const [schema, name, current] = rows[0] || [];
		if (schema !== item.schema || name !== item.name) throw Error('Object moved or was deleted. Refresh the catalog.');
		if (current !== original) throw Error('The server version changed. Reload the source and merge your edits.');
		const operation = { type: 'update', entity: { schema: 'public', name: table }, id: item.id, fields: { [field]: text } };
		const response = await request('/transaction/', { operations: [operation] });
		if (response.results?.length !== 1 || response.results[0]?.id !== item.id) throw Error('Unconfirmed update. Check the server before retrying.');
	}

	// The Rust editor owns edits and action ordering. Only the worker has connection credentials.
	async function userView({ item, text, args, operation }) {
		switch (operation.type) {
			case 'load': {
				const { offset, limit } = operation;
				if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 1 || limit > 250) throw Error('Invalid page.');
				const path = text ? 'anonymous' : 'by_name/' + segment(item.schema) + '/' + segment(item.name);
				const view = await request('/views/' + path + '/entries', {
					...(text ? { query: text } : {}), args, chunk: { offset, limit: limit + 1 }
				});
				const more = view.result.rows.length > limit;
				if (more) view.result.rows.length = limit;
				const entities = new Map();
				for (const row of view.result.rows) {
					if (row.domainId == null) continue;
					for (const binding of Object.values(view.info.domains?.[row.domainId] || {})) {
						const target = row.entityIds?.[binding.idColumn];
						if (!target || !binding.field) continue;
						const entity = target.subEntity || binding.ref.entity;
						entities.set(entity.schema + '.' + entity.name, entity);
					}
				}
				// Domain metadata alone can advertise full access even for a restricted role.
				view.permissions = {};
				let restricted = false;
				const queue = [...entities];
				async function loadPermissions() {
					while (queue.length) {
						const [key, entity] = queue.pop();
						try {
							const ref = segment(entity.schema) + '/' + segment(entity.name);
							const { isFrozen, columnFields } = await request('/entities/' + ref + '/info', undefined, 'GET');
							view.permissions[key] = { isFrozen, columnFields };
						} catch { restricted = true; }
					}
				}
				await Promise.all(Array.from({ length: Math.min(4, queue.length) }, loadPermissions));
				return { view, more, restricted };
			}
			case 'save': {
				const { operations } = operation;
				if (!Array.isArray(operations) || !operations.length || operations.some(op => op.type !== 'update' || !Number.isSafeInteger(op.id))) {
					throw Error('Invalid UserView update.');
				}
				const result = await request('/transaction/', { operations });
				if (result.results?.length !== operations.length || operations.some((op, i) => op.id !== result.results[i]?.id)) {
					throw Error('Save was not confirmed. Check the server before retrying.');
				}
				return { saved: true };
			}
			case 'action': {
				const ref = segment(operation.schema) + '/' + segment(operation.name);
				return { action: await request('/actions/' + ref + '/run', operation.args) };
			}
			default: throw Error('Unknown UserView operation.');
		}
	}

	return { catalog, source, preview, query, publish, userView, close: () => controller.abort() };
}

module.exports = { connect };
