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

function validName(name) {
	return typeof name === 'string' && name.length > 0 && name !== '.' && name !== '..' && !/[\/\\\x00 ]|__/.test(name);
}

function segment(name) {
	if (!validName(name)) throw new Error('Invalid Ozma name.');
	return encodeURIComponent(name);
}

// Shared with ozma/model.rs::permission_key. A dot in either component must
// never transfer another entity's permission metadata to this binding.
function permissionKey({ schema, name }) {
	const part = value => value.replaceAll('%', '%25').replaceAll('.', '%2E');
	return part(schema) + '.' + part(name);
}

function optionColumns(columns) {
	const names = columns.map(c => c.name);
	const value = names.includes('value') ? 'value' : 'id';
	const pun = names.includes('pun') ? 'pun' : 'name';
	if (!names.includes(value) || !names.includes(pun)) throw Error('Expected value and pun columns in the options view.');
	return { value, pun };
}

function refPath(ref) {
	return segment(ref?.schema) + '/' + segment(ref?.name);
}

function chunkFor({ offset, limit }, maximum = 250) {
	if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 1 || limit > maximum) throw Error('Invalid page.');
	return { offset, limit: limit + 1 };
}

// UserView.vue::reload and Table.vue::TableLazyLoad. Menus and chip lists still mount every item.
function initialPageSize(attributes, fallback) {
	switch (attributes?.type) {
		case 'board':
		case 'timeline': return 5000;
		case 'menu':
		case 'multi_select': return 250;
		default: {
			const size = attributes?.lazy_load?.pagination?.per_page;
			return Number.isInteger(size) && size > 0 ? Math.min(size, 500) : fallback;
		}
	}
}

function object(value) {
	return value != null && typeof value === 'object' && !Array.isArray(value);
}

// OzmaCRM state/translations.ts::$ustOrEmpty. Only visit presentation attributes.
// Cell values, mapping keys, action arguments and link targets can contain identical JSON.
async function localizeView(view, locale = 'en', translations, args) {
	const { info, result } = view;
	// The projection is derived here, even if the response already included a field by this name.
	delete view.userStrings;
	locale = locale.toLowerCase().replaceAll('_', '-');
	const language = locale.split('-')[0];
	const pending = [];
	const cellLabels = [];
	const isMessage = value => typeof value?.schema === 'string' && typeof value?.message === 'string';
	function label(container, key, destination = key) {
		const value = container?.[key];
		if (!object(value)) return;
		if (isMessage(value)) {
			pending.push([container, destination, value]);
			return;
		}
		const variants = value.strings ?? value;
		if (!object(variants)) return;
		const keys = Object.keys(variants);
		if (variants === value && !keys.every(k => /^[a-z]{2,3}([-_][a-z0-9]{2,8})*$/i.test(k))) return;
		const lookup = code => variants[keys.find(k => k.toLowerCase().replaceAll('_', '-') === code)];
		const text = lookup(locale) ?? lookup(language) ?? value.default ?? variants.en ?? variants[keys[0]];
		if (typeof text === 'string') container[destination] = text;
	}
	function confirm(value) {
		if (!object(value)) return;
		for (const key of Object.keys(value)) {
			if (/^(title|message|okTitle|cancelTitle)$/i.test(key)) label(value, key);
		}
	}
	function buttons(value) {
		if (Array.isArray(value)) return value.forEach(buttons);
		if (!object(value) || value.visible === false) return;
		label(value, 'caption');
		// navigation::target interprets a bare name as a UserView identifier.
		if (object(value.ref) || object(value.action) || (!Object.hasOwn(value, 'schema') &&
			(Array.isArray(value.buttons) || Array.isArray(value.actions) || typeof value.href === 'string'))) {
			label(value, 'name');
		} else if (!Object.hasOwn(value, 'caption')) {
			label(value, 'name', 'caption');
		}
		confirm(value.confirm);
		buttons(value.buttons);
		buttons(value.actions);
	}
	function attributes(attrs) {
		if (!object(attrs)) return;
		for (const key of ['caption', 'title', 'description', 'placeholder']) label(attrs, key);
		for (const key of ['buttons', 'panel_buttons', 'actions', 'extra_actions', 'create_buttons', 'form_buttons']) buttons(attrs[key]);
		confirm(attrs.save_confirm);
		for (const block of Object.values(attrs.sub_block_titles ?? {})) {
			for (const key of Object.keys(block ?? {})) label(block, key);
		}
		if (Array.isArray(attrs.board_columns)) {
			for (const lane of attrs.board_columns) label(lane, 'name');
		}
		if (attrs.form_mode_overrides) Object.values(attrs.form_mode_overrides).forEach(attributes);
	}
	// Cell controls consume the original JSON. Collect references to displayed labels only.
	function collect(value) {
		if (isMessage(value)) cellLabels.push(value);
	}
	function collectButtons(value) {
		if (Array.isArray(value)) return value.forEach(collectButtons);
		if (!object(value) || value.visible === false) return;
		collect(value.caption ?? value.name);
		collectButtons(value.buttons);
		collectButtons(value.actions);
	}
	function collectMenu(value) {
		if (Array.isArray(value)) return value.forEach(collectMenu);
		if (!object(value) || value.visible === false) return;
		collect(value.name);
		if (Array.isArray(value.content)) value.content.forEach(collectMenu);
	}
	attributes(result.attributes);
	for (const attrs of result.columnAttributes ?? []) attributes(attrs);
	for (const attrs of Object.values(result.argumentAttributes ?? {})) attributes(attrs);
	// form_modes.ts::currentFormMode resolves a declared string or enum before applying overrides.
	const modeName = result.attributes?.type === 'form' ? result.attributes.form_mode_argument : undefined;
	const argument = typeof modeName === 'string' && Array.isArray(info.arguments)
		? info.arguments.find(arg => arg?.name === modeName) : undefined;
	const mode = ['enum', 'string'].includes(argument?.argType?.type)
		? (args?.[modeName] ?? argument.defaultValue) : null;
	function effective(attrs) {
		const overrides = typeof mode === 'string' && attrs?.form_mode_overrides?.[mode];
		return object(overrides) ? { ...attrs, ...overrides } : attrs;
	}
	const page = effective(result.attributes);
	const columns = result.columnAttributes?.map(effective);
	const menu = page?.type === 'menu' && info.columns?.length === 1 && info.columns[0].valueType?.type === 'json';
	for (const row of result.rows) {
		attributes(row.attributes);
		for (const [index, cell] of (row.values ?? []).entries()) {
			attributes(cell?.attributes);
			if (!cell?.value || typeof cell.value !== 'object') continue;
			const sources = [cell.attributes, columns?.[index], row.attributes, page];
			const attr = key => sources.find(src => src && Object.hasOwn(src, key))?.[key];
			const visible = attr('visible');
			if (visible === false || visible === 0 || visible === '') continue;
			const control = attr('control');
			const type = typeof control === 'string' ? control : attr('column_type');
			if (menu) collectMenu(cell.value);
			else if (type === 'buttons') collectButtons(cell.value);
			else if (type === 'user_view') collect(cell.value.caption);
		}
	}
	for (const column of info.columns ?? []) {
		for (const types of [column.cellAttributeTypes, column.attributeTypes]) {
			const mapping = types?.text?.mapping;
			if (!mapping) continue;
			label(mapping, 'default');
			if (Array.isArray(mapping.entries)) {
				for (const entry of mapping.entries) label(entry, 'value');
			}
		}
	}
	if (!pending.length && !cellLabels.length) return;
	const dictionary = await translations(language);
	for (const [container, key, { schema, message }] of pending) {
		container[key] = dictionary?.get(schema)?.get(message) ?? message;
	}
	for (const { schema, message } of cellLabels) {
		const text = dictionary?.get(schema)?.get(message);
		if (text === undefined || text === message) continue;
		view.userStrings ??= Object.create(null);
		view.userStrings[schema] ??= Object.create(null);
		view.userStrings[schema][message] = text;
	}
}

function hasKeys(value, ...keys) {
	return object(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function rowMutation(op) {
	const entity = op?.entity;
	if (!hasKeys(entity, 'schema', 'name') || !validName(entity.schema) || !validName(entity.name)) return false;
	if (op.type === 'delete') return hasKeys(op, 'type', 'entity', 'id') && Number.isSafeInteger(op.id);
	if (!object(op.fields) || !Object.keys(op.fields).every(validName)) return false;
	if (op.type === 'insert') return hasKeys(op, 'type', 'entity', 'fields');
	return op.type === 'update' && hasKeys(op, 'type', 'entity', 'id', 'fields') && Number.isSafeInteger(op.id);
}

class InconclusiveResponse extends Error {}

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
		}).catch(() => { throw new InconclusiveResponse('Ozma request failed. Check the endpoint, TLS and connection.'); });
		if (!response.ok) {
			await response.body?.cancel().catch(() => {});
			const target = url === tokenUrl ? 'OAuth' : 'Ozma';
			const hint = response.status === 403 ? ' Check permissions.' :
				response.status === 401 ? ' Check credentials.' :
				response.status === 404 ? ' Check server support for this API.' : '';
			const Failure = response.status === 408 || response.status >= 500 ? InconclusiveResponse : Error;
			throw new Failure(`${target} HTTP ${response.status}.${hint}`);
		}
		try { return await response.json(); } catch { throw new InconclusiveResponse('Expected an Ozma JSON response.'); }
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
		// A lost reply can follow a committed insert. OAuth failures above happen before the write.
		return post(base + path, data, token, method).catch(error => {
			if (path === '/transaction/' && error instanceof InconclusiveResponse) return { uncertain: true };
			throw error;
		});
	}

	async function entries({ limit, offset, render, ...body }, item) {
		const path = item ? 'by_name/' + refPath(item) : 'anonymous';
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

	// OzmaCRM state/entries.ts scopes a reference to an options view or the referring row's
	// domain. Only array references without a field use the referenced entity directly.
	const optionsMetadata = new Map();
	async function referenceOptions(operation) {
		const { source, search = '', limit, ids } = operation;
		const { entity, field, rowId, view } = source;
		const chunk = chunkFor(operation);
		if (typeof search !== 'string' || !validName(entity?.schema) || !validName(entity?.name)) throw Error('Invalid reference source.');
		if (ids != null && (!Array.isArray(ids) || !ids.length || ids.length > limit || !ids.every(Number.isSafeInteger) || search || chunk.offset)) {
			throw Error('Invalid reference IDs.');
		}
		const path = view != null ? '/views/by_name/' + refPath(view) : null;
		if (path && (ids || search) && !optionsMetadata.has(path)) {
			const meta = await request(path + '/info', undefined, 'GET');
			optionsMetadata.set(path, optionColumns(meta.info.columns));
		}
		if (path || field != null) {
			const { value, pun } = optionsMetadata.get(path) ?? { value: 'value', pun: 'pun' };
			if (ids != null) {
				chunk.where = { expression: value + ' = any ($ids)', arguments: { ids: { type: 'array(int)', value: ids } } };
			} else if (search) {
				chunk.where = {
					expression: '(' + pun + ' :: string) ilike $search',
					arguments: { search: { type: 'string', value: '%' + search.replaceAll(/[\\%_]/g, '\\$&') + '%' } },
				};
			}
		}
		let rows;
		if (path) {
			const result = await request(path + '/entries', { args: view.args ?? {}, chunk });
			const names = optionColumns(result.info.columns);
			optionsMetadata.set(path, names);
			const id = result.info.columns.findIndex(col => col.name === names.value);
			const pun = result.info.columns.findIndex(col => col.name === names.pun);
			rows = result.result.rows.map(row => [row.values[id].value, row.values[pun].value]);
		} else if (field != null) {
			if (rowId != null && !Number.isSafeInteger(rowId)) throw Error('Invalid reference row.');
			const path = '/domains/' + refPath(entity) + '/' + segment(field) + '/entries';
			const result = await request(path, { rowId: rowId ?? undefined, chunk });
			rows = result.values.map(row => [row.value, row.pun]);
		} else {
			if (search) chunk.search = search;
			const quote = name => '"' + name.replaceAll('"', '""') + '"';
			const select = 'select id, __main :: string as main from ' + quote(entity.schema) + '.' + quote(entity.name);
			const query = ids ? '{ $ids array(int) }: ' + select + ' where id = any ($ids)' : select;
			const result = await request('/views/anonymous/entries', { query, args: ids ? { ids } : {}, chunk });
			rows = result.result.rows.map(row => [row.values[0].value, row.values[1].value]);
		}
		const options = rows.slice(0, limit).map(([id, label]) => {
			if (!Number.isSafeInteger(id)) throw Error('Expected a numeric reference ID.');
			return { id, label: label && typeof label === 'object' ? JSON.stringify(label) : String(label ?? id) };
		});
		return { options, more: rows.length > limit };
	}

	// One dictionary per connection. Concurrent nested views share the pending request.
	let dictionary;
	async function loadTranslations(language) {
		const source = { schema: 'funapp', name: 'translations_by_language' };
		const translations = new Map();
		const limit = 5000;
		let remaining = 4 * 1024 * 1024; // UTF-16 code units, in addition to the row bound.
		for (let offset = 0; offset < 50000; offset += limit) {
			const { columns, rows } = await entries({ args: { language }, limit, offset }, source);
			const schema = columns.indexOf('schema_name'), message = columns.indexOf('message'), text = columns.indexOf('translation');
			let added = false;
			for (const row of rows) {
				const name = row[schema], key = row[message], value = row[text];
				if (typeof name !== 'string' || typeof key !== 'string' || typeof value !== 'string') continue;
				remaining -= name.length + key.length + value.length;
				if (remaining < 0) return translations;
				if (!translations.has(name)) translations.set(name, new Map());
				const schemaTranslations = translations.get(name);
				if (!schemaTranslations.has(key)) added = true;
				schemaTranslations.set(key, value);
			}
			// A server ignoring the offset repeats the same keys.
			if (rows.length < limit || !added) break;
		}
		return translations;
	}
	function translations(language) {
		if (dictionary?.language !== language) {
			const pending = loadTranslations(language).catch(error => {
				if (dictionary?.pending === pending && !/^Ozma HTTP (400|403|404)\./.test(error.message)) dictionary = undefined;
			});
			dictionary = { language, pending };
		}
		return dictionary.pending;
	}

	// The Rust editor owns edits and action ordering. Only the worker has connection credentials.
	async function userView({ item, text, args, operation, language }) {
		switch (operation.type) {
			case 'load': {
				const { target, limit, offset, search = '' } = operation;
				const parameters = operation.args ?? (target == null ? args : target.args) ?? {};
				if (!object(parameters) || typeof search !== 'string') throw Error('Invalid UserView parameters.');
				const draft = target == null && text;
				const path = draft ? 'anonymous' : 'by_name/' + refPath(target ?? item);
				let pageSize = limit;
				let view;
				if (target?.new === true) {
					// Creation forms use constant metadata, even if the entries query needs an id.
					const meta = await request('/views/' + path + '/info', undefined, 'GET');
					view = { info: meta.info, result: {
						attributes: meta.constAttributes, columnAttributes: meta.constColumnAttributes, rows: [],
						...(meta.constArgumentAttributes && { argumentAttributes: meta.constArgumentAttributes }),
					} };
				} else {
					const read = limit => {
						const chunk = chunkFor({ offset, limit }, 5000);
						if (search.trim()) chunk.search = search.trim();
						return request('/views/' + path + '/entries', { ...(draft ? { query: text } : {}), args: parameters, chunk });
					};
					view = await read(limit);
					if (operation.autoPage === true && offset === 0) {
						pageSize = initialPageSize(view.result.attributes, limit);
						// Only the final page needs permissions and translations. The extra row proves truncation.
						if (pageSize > limit && view.result.rows.length > limit) view = await read(pageSize);
					}
				}
				const more = view.result.rows.length > pageSize;
				if (more) view.result.rows.length = pageSize;
				const entities = new Map();
				const main = view.info.mainEntity?.entity;
				if (main) entities.set(permissionKey(main), main);
				const columnIndices = new Map((view.info.columns ?? []).map((column, index) => [column.name, index]));
				for (const row of view.result.rows) {
					if (row.domainId == null) continue;
					for (const [name, binding] of Object.entries(view.info.domains?.[row.domainId] || {})) {
						const target = row.entityIds?.[binding.idColumn];
						if (!target) continue;
						const entity = target.subEntity || binding.ref?.entity;
						if (!entity) continue;
						// Selectable joined IDs have no writable field, but need the actual entity's ancestors.
						if (!binding.field) {
							const col = columnIndices.get(name);
							const selectable = row.values?.[col]?.attributes?.selectable ?? view.result.columnAttributes?.[col]?.selectable
								?? row.attributes?.selectable ?? view.result.attributes?.selectable;
							if (selectable !== true) continue;
						}
						entities.set(permissionKey(entity), entity);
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
							const { access, isFrozen, isAbstract, columnFields, parents } = await request('/entities/' + refPath(entity) + '/info', undefined, 'GET');
							if (!object(access) || !object(columnFields) || typeof isFrozen !== 'boolean' || typeof isAbstract !== 'boolean') {
								restricted = true;
								continue;
							}
							view.permissions[key] = { access, isFrozen, isAbstract, columnFields };
							if (Array.isArray(parents) && parents.length) view.permissions[key].parents = parents;
						} catch { restricted = true; }
					}
				}
				await Promise.all([
					...Array.from({ length: Math.min(4, queue.length) }, loadPermissions),
					localizeView(view, language, translations, parameters),
				]);
				return { view, more, restricted, pageSize };
			}
			case 'author': {
				const { rows } = await entries({ query: 'select $$user as username', limit: 1 });
				return { username: typeof rows[0]?.[0] === 'string' ? rows[0][0] : null };
			}
			case 'options': return referenceOptions(operation);
			case 'save': {
				const { operations } = operation;
				if (!Array.isArray(operations) || !operations.length || !operations.every(rowMutation)) {
					throw Error('Invalid UserView transaction.');
				}
				const result = await request('/transaction/', { operations });
				return Array.isArray(result?.results) ? { results: result.results } : { uncertain: true };
			}
			case 'action': {
				return { action: await request('/actions/' + refPath(operation) + '/run', operation.args) };
			}
			default: throw Error('Unknown UserView operation.');
		}
	}

	return { catalog, source, preview, query, publish, userView, close: () => controller.abort() };
}

module.exports = { connect };
