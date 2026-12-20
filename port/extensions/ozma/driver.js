'use strict';

// OzmaDBSchema/src/System.cs has different name and source fields for each object.
const metadata = new Map([
	['Entity', ['entities', 'name']],
	['View', ['user_views', 'name', 'query']],
	['Action', ['actions', 'name', 'function']],
	['Trigger', ['triggers', 'name', 'procedure']],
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

	async function post(url, body, auth) {
		const headers = {};
		if (auth) headers.authorization = 'Bearer ' + auth;
		if (!(body instanceof URLSearchParams)) {
			headers['content-type'] = 'application/json';
			body = JSON.stringify(body);
		}
		const response = await fetch(url, {
			method: 'POST', body, headers, redirect: 'error',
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

	async function request(path, data) {
		if (user && Date.now() >= expires) {
			const result = await post(tokenUrl, new URLSearchParams({
				grant_type: 'client_credentials', client_id: user, client_secret: password,
			}));
			if (!result.access_token) throw new Error('OAuth did not return an access token.');
			token = result.access_token;
			expires = Date.now() + Math.max(0, (Number(result.expires_in) || 60) - 10) * 1000;
		}
		return post(base + path, data, token);
	}

	async function entries({ limit, offset, ...body }, item) {
		const path = item ? 'by_name/' + segment(item.schema) + '/' + segment(item.name) : 'anonymous';
		const { info, result } = await request('/views/' + path + '/entries', { args: {}, ...body, chunk: { limit, offset } });
		return {
			columns: info.columns.map(column => column.name),
			rows: result.rows.slice(0, limit).map(row => row.values.map(cell => cell.value ?? null)),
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

	async function query(text, item, limit, mode, kind) {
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
			return entries({ args, limit }, item);
		}
		return entries({ query: text, limit });
	}

	return { catalog, source, preview, query, close: () => controller.abort() };
}

module.exports = { connect };
