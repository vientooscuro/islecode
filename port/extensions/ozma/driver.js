'use strict';

const { createHash, randomUUID } = require('node:crypto');
const { isDeepStrictEqual: equal } = require('node:util');
const files = require('./files');
const { encodeCsv } = require('./csv');
const { createRealtime } = require('./realtime');

// OzmaDBSchema/src/System.cs has different name and source fields for each object.
const metadata = new Map([
	['Entity', ['entities', 'name']],
	['View', ['user_views', 'name', 'query']],
	['Action', ['actions', 'name', 'function']],
	['Trigger', ['triggers', 'full_name', 'procedure']],
	['Module', ['modules', 'path', 'source']],
]);

// What OzmaDB's Introspection.fs::searchKinds calls the objects that have code.
const searchKinds = new Map([['View', 'user_views'], ['Action', 'actions'], ['Trigger', 'triggers'], ['Module', 'modules']]);
const foundKinds = { user_view: 'View', action: 'Action', trigger: 'Trigger', module: 'Module' };
const maxExcerpt = 240;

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

// OzmaCRM utils_colors.ts::getPreferredTheme, whose stored choice only the browser knows.
const themeNames = {
	light: ['light', 'light-glass', 'light-glass-cool', 'light-glass-warm', 'light-glass-editorial'],
	dark: ['dark', 'dark-glass', 'dark-glass-editorial'],
};

function typeName(type) {
	if (type?.type !== 'array') return type?.type;
	const item = typeName(type.subtype);
	return item && item + '[]';
}

// A reference shown by its name is no longer a number.
function valueTypes(columns, rows) {
	return columns.map(({ column, index }) => rows.some(row => row.values[index].pun != null) ? undefined : typeName(column.valueType));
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

function pageMode(attributes) {
	if (['board', 'timeline', 'menu', 'multi_select'].includes(attributes?.type)) return 'eager';
	const size = attributes?.lazy_load?.pagination?.per_page;
	return Number.isInteger(size) && size > 0 ? 'pages' : 'infinite';
}

function initialWindowSize(scope) {
	return scope === 0 ? 50 : 20;
}

function pageWidth(scope, size) {
	return Math.ceil(initialWindowSize(scope) / size) * size;
}

function schemaOf({ info, result: { attributes, columnAttributes, argumentAttributes } }) {
	return { info, attributes, columnAttributes, argumentAttributes };
}

function sliceView(view, start, count) {
	return { ...view, result: { ...view.result, rows: view.result.rows.slice(start, start + count) } };
}

// Translate the original HTTP window into the displayed slice. A move from an
// unseen row or a repeated source must supply a new row to the native model.
function visiblePatch(page, rows) {
	const { offset, loaded } = page.projection;
	const from = offset - page.wire.start;
	const old = page.wire.raw.result.rows;
	let first = 0;
	while (first < loaded && first < rows.length && old[from + first] === rows[first]) first++;
	const sources = new Map();
	for (let i = first; i < loaded; i++) sources.set(old[from + i], i);
	const moves = [], indices = [];
	for (let i = first; i < rows.length; i++) {
		const row = rows[i];
		const source = sources.get(row);
		if (source === undefined) indices.push(i);
		else {
			sources.delete(row);
			if (source !== i) moves.push([i, source]);
		}
	}
	return { base: page.token, length: rows.length, indices, moves };
}

function signature(value) {
	return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

// A row moving across the join can leave the last few rows unchanged. Track a bounded
// set of recent unique identities as an extra signal to reread, never to drop rows.
function identityOf(view) {
	const col = view.result.columnAttributes?.findIndex(a => a?.entry_id === true) ?? -1;
	return row => {
		const main = Number.isSafeInteger(row.mainId) ? row.mainId : null;
		if (col < 0) return main;
		const entry = row.values?.[col]?.value;
		if (Number.isSafeInteger(entry) || (typeof entry === 'string' && entry.length > 0 && entry.length <= 256)) {
			return JSON.stringify([main, entry]);
		}
		return null;
	};
}

// A selection can move between the click and the server read. Never substitute
// a different occurrence of a joined record, even if its main ID still exists.
function selectCsvRows(view, selection) {
	const { main, rows, entry } = selection;
	const column = view.result.columnAttributes?.findIndex(a => a?.entry_id === true) ?? -1;
	const entity = view.info.mainEntity?.entity;
	const changed = () => new Error('The selection changed. Reload before exporting.');
	if (!Array.isArray(rows) || !rows.length || rows.length > 10000 || (entity?.name ?? null) !== (main?.name ?? null) ||
		(entity?.schema ?? null) !== (main?.schema ?? null) || (view.info.columns[column]?.name ?? null) !== entry) throw changed();
	const ids = new Map();
	for (const row of view.result.rows) {
		const id = JSON.stringify([row.mainId ?? null, column < 0 ? null : row.values[column]?.value]);
		ids.set(id, ids.has(id) ? null : row);
	}
	view.result.rows = rows.map(key => {
		const id = JSON.stringify(key);
		const row = ids.get(id);
		const value = key[column < 0 ? 0 : 1];
		if (!row || !(Number.isSafeInteger(value) || (column >= 0 && typeof value === 'string' && value.length))) throw changed();
		ids.delete(id);
		return row;
	});
}

// The query exposes a reference as an integer in valueType. A pun may
// refer to another entity even when this projection has no writable field.
function csvEntities({ info, result }) {
	const entities = new Map();
	function include(entity) {
		if (!entity?.schema || !entity.name) return;
		entities.set(permissionKey(entity), entity);
	}
	function reference(type) {
		const field = type?.type === 'array' ? type.subtype : type;
		if (field?.type === 'reference') include(field.entity);
	}
	const columns = new Set();
	for (const [i, column] of info.columns.entries()) {
		if (result.columnAttributes?.[i]?.csv_skip) continue;
		columns.add(column.name);
		reference(column.valueType);
		reference(column.mainField?.field?.fieldType);
	}
	const domains = new Map();
	for (const row of result.rows) {
		let ids = domains.get(row.domainId);
		if (!ids) {
			ids = new Set();
			for (const [name, binding] of Object.entries(info.domains?.[row.domainId] ?? {})) {
				if (!columns.has(name)) continue;
				include(binding.ref?.entity);
				reference(binding.field?.fieldType);
				ids.add(binding.idColumn);
			}
			domains.set(row.domainId, ids);
		}
		for (const id of ids) include(row.entityIds?.[id]?.subEntity);
	}
	return entities;
}

function exportAllowed({ info, result, permissions }) {
	if (Object.values(permissions).some(rights => rights.access.select === false)) return false;
	const selected = payload => payload?.access?.select !== false;
	const readable = (entity, name) => {
		if (!entity?.schema || !entity.name) return true;
		const rights = permissions[permissionKey(entity)];
		return !!rights && selected(rights) && (name == null || selected(rights.columnFields[name]));
	};
	if (!readable(info.mainEntity?.entity)) return false;
	return info.columns.every((column, i) => {
		if (result.columnAttributes?.[i]?.csv_skip) return true;
		if (!selected(column) || !selected(column.mainField?.field) || !readable(info.mainEntity?.entity, column.mainField?.name)) return false;
		return result.rows.every(row => {
			const field = info.domains?.[row.domainId]?.[column.name];
			if (!field) return true;
			return selected(field.field) && readable(field.ref?.entity, field.ref?.name)
				&& readable(row.entityIds?.[field.idColumn]?.subEntity, field.ref?.name);
		});
	});
}

function movedRow(previous, view) {
	const identity = identityOf(view);
	const edge = new Set(previous.tail.map(identity));
	// The first row was verified with the previous tail. Include the new lookahead
	// here because it will be the first row of the next batch.
	for (let i = 1; i < view.result.rows.length; i++) {
		const key = identity(view.result.rows[i]);
		if (!edge.has(key) && previous.ids.get(key) === true) return true;
	}
	return false;
}

function recentIds(view, count, ids = new Map()) {
	const identity = identityOf(view);
	for (let i = Math.max(0, count - 1024); i < count; i++) {
		const key = identity(view.result.rows[i]);
		if (key === null) continue;
		ids.set(key, !ids.has(key));
		if (ids.size > 1024) ids.delete(ids.keys().next().value);
	}
	return ids;
}

function object(value) {
	return value != null && typeof value === 'object' && !Array.isArray(value);
}

const isMessage = value => typeof value?.schema === 'string' && typeof value?.message === 'string';
const confirmLabel = /^(title|message|okTitle|cancelTitle)$/i;

function projectLabels(target, labels, dictionary) {
	for (const { schema, message } of labels) {
		const text = dictionary?.get(schema)?.get(message);
		if (text === undefined || text === message) continue;
		target.userStrings ??= Object.create(null);
		target.userStrings[schema] ??= Object.create(null);
		target.userStrings[schema][message] = text;
	}
}

// Follow only the display fields in links.ts. Query arguments, defaults and
// raw action results must survive unchanged, even if they look like labels.
function collectLinkLabels(link, labels, depth = 0) {
	if (!object(link) || depth > 3 || link.visible === false) return;
	for (const key of ['caption', 'message', 'toast', 'title']) {
		if (isMessage(link[key])) labels.push(link[key]);
	}
	for (const prompt of [link.confirm, link.question]) {
		if (!object(prompt)) continue;
		for (const key of Object.keys(prompt)) {
			if (confirmLabel.test(key) && isMessage(prompt[key])) labels.push(prompt[key]);
		}
	}
	for (const next of [link.next, link.yes, link.no]) collectLinkLabels(next, labels, depth + 1);
	if (object(link.popup)) {
		const choices = list => {
			if (Array.isArray(list)) for (const item of list) collectLinkLabels(item?.link, labels, depth + 1);
		};
		choices(link.popup.buttons);
		if (Array.isArray(link.popup.sections)) for (const section of link.popup.sections) choices(section?.items);
	}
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
	function confirm(value, project = label) {
		if (!object(value)) return;
		for (const key of Object.keys(value)) {
			if (confirmLabel.test(key)) project(value, key);
		}
	}
	function buttons(value) {
		if (Array.isArray(value)) return value.forEach(buttons);
		if (!object(value) || value.visible === false) return;
		label(value, 'caption');
		label(value, 'tooltip');
		// navigation::target interprets a bare name as a UserView identifier.
		if (object(value.ref) || object(value.action) || object(value.document_template) || (!Object.hasOwn(value, 'schema') &&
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
		for (const key of ['caption', 'title', 'description', 'placeholder', 'csv_column_name']) label(attrs, key);
		for (const key of ['buttons', 'panel_buttons', 'actions', 'extra_actions', 'create_buttons', 'form_buttons']) buttons(attrs[key]);
		confirm(attrs.save_confirm);
		collectLinkLabels(attrs.post_create_link, cellLabels);
		for (const block of Object.values(attrs.sub_block_titles ?? {})) {
			for (const key of Object.keys(block ?? {})) label(block, key);
		}
		if (Array.isArray(attrs.board_columns)) {
			for (const lane of attrs.board_columns) label(lane, 'name');
		}
		if (Array.isArray(attrs.form_modes)) {
			for (const mode of attrs.form_modes) label(mode, 'caption');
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
		collect(Object.hasOwn(value, 'caption') ? value.caption : value.name);
		collect(value.tooltip);
		confirm(value.confirm, (source, key) => collect(source[key]));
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
	function textMapping(types) {
		const mapping = types?.text?.mapping;
		if (!mapping) return;
		label(mapping, 'default');
		if (Array.isArray(mapping.entries)) {
			for (const entry of mapping.entries) label(entry, 'value');
		}
	}
	for (const column of info.columns ?? []) {
		textMapping(column.cellAttributeTypes);
		textMapping(column.attributeTypes);
	}
	if (Array.isArray(info.arguments)) {
		for (const argument of info.arguments) textMapping(argument?.attributeTypes);
	}
	if (!pending.length && !cellLabels.length) return;
	const dictionary = await translations(language);
	for (const [container, key, { schema, message }] of pending) {
		container[key] = dictionary?.get(schema)?.get(message) ?? message;
	}
	projectLabels(view, cellLabels, dictionary);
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

// Conditions on the columns of a view, over all of its rows: OzmaDB's Chunk.fs::SourceChunkWhere.
// Only these templates reach the server. Names are quoted and values are arguments.
const conditions = {
	contains: ['like', c => `${c} ilike `], notContains: ['like', (c, v) => `(${c} is null or not (${c} ilike ${v}))`],
	startsWith: ['prefix', c => `${c} ilike `],
	equal: ['value', c => `${c} = `], notEqual: ['value', (c, v) => `(${c} is null or ${c} <> ${v})`],
	greater: ['value', c => `${c} > `], atLeast: ['value', c => `${c} >= `],
	less: ['value', c => `${c} < `], atMost: ['value', c => `${c} <= `],
	empty: [undefined, c => `${c} is null`], notEmpty: [undefined, c => `${c} is not null`],
};
const conditionTypes = ['string', 'int', 'decimal', 'bool', 'date', 'datetime', 'uuid'];

function whereOf(filters) {
	if (filters == null) return;
	if (!Array.isArray(filters) || filters.length > 200) throw Error('Invalid column filters.');
	if (!filters.length) return;
	const parts = [], args = {};
	for (const { column, op, type, value, pun } of filters) {
		if (typeof column !== 'string' || !column || column.includes('\0') || !Object.hasOwn(conditions, op)) throw Error('Invalid column filters.');
		const [kind, text] = conditions[op];
		const name = '"' + ((pun ? '__pun__' : '') + column).replaceAll('"', '""') + '"';
		if (!kind) {
			// A cleared text field can hold an empty string.
			parts.push(type !== 'string' ? text(name) : op === 'empty' ? `(${name} is null or ${name} = '')` : `(${name} is not null and ${name} <> '')`);
			continue;
		}
		if (value == null || typeof value === 'object' || !conditionTypes.includes(type) || (kind !== 'value' && typeof value !== 'string')) throw Error('Invalid column filters.');
		const key = 'filter_' + parts.length;
		const pattern = kind !== 'value' && value.replaceAll(/[\\%_]/g, '\\$&') + '%';
		args[key] = { type, value: kind === 'like' ? '%' + pattern : pattern || value };
		parts.push(text.length > 1 ? text(name, '$' + key) : text(name) + '$' + key);
	}
	return { expression: parts.map(part => '(' + part + ')').join(' and '), arguments: args };
}

// Marks a text that holds no stored values, so it may be shown to an AI provider.
const own = error => Object.assign(error, { safe: true });

class InconclusiveResponse extends Error {}
class AccessDenied extends Error {}

// Some routes are for root only, and a role without them still has everything else. Such a refusal must not
// reach `checked`, which would drop the revisions of all open documents.
const forbidden = error => error instanceof AccessDenied && error.status === 403;

// The lines of a source that hold `text`, whatever its case, as the server's own search gives them.
function linesWith(source, text) {
	const matches = [], wanted = text.toLowerCase(), searched = source.toLowerCase();
	let line = 1, start = 0;
	for (let at = searched.indexOf(wanted); at >= 0; at = searched.indexOf(wanted, at + wanted.length)) {
		for (let end; (end = source.indexOf('\n', start)) >= 0 && end < at; line++) start = end + 1;
		const end = source.indexOf('\n', start), whole = source.slice(start, end < 0 ? undefined : end).trimEnd();
		const from = Math.max(0, Math.min(at - start - maxExcerpt / 4, whole.length - maxExcerpt));
		matches.push({ line, excerpt: whole.slice(from, from + maxExcerpt) });
	}
	return matches;
}

// The tables a PostgreSQL plan reads.
function relations(plan, found = new Set()) {
	if (!plan || typeof plan !== 'object') return found;
	if (typeof plan['Relation Name'] === 'string') found.add(plan['Relation Name']);
	for (const child of Object.values(plan)) relations(child, found);
	return found;
}

// Http/Utils.fs::requestError answers with { error, message }, and an argument that was refused
// also with its name and { inner: { error: 'required' | 'invalidType' } }.
async function refusalOf(response) {
	if (!/\bjson\b/.test(response.headers?.get('content-type') ?? '')) return void await response.body?.cancel().catch(() => {});
	const body = await response.json().catch(() => {});
	if (!object(body)) return;
	const text = typeof body.message === 'string' ? body.message.trim().slice(0, 800) : '';
	return { ...(text && { text }), ...(body.error === 'argument' && typeof body.argument === 'string' && { argument: body.argument, reason: body.inner?.error }) };
}

// The server's own words can quote stored values, so the thrown message keeps only the status
// (agents read it) and a person who looks at the view gets both.
function told(error) {
	if (!error.refusal?.text) return error.message;
	return error.refusal.text.replace(/[.\s]*$/, '. ') + error.message;
}

function diagnostics(result) {
	const rows = [...result.errors, ...(result.warnings ?? [])]
		.map(issue => [issue.kind, issue.line, issue.column, issue.message]);
	if (!rows.length) rows.push(['OK', null, null, 'Validation passed']);
	return { columns: ['Status', 'Line', 'Column', 'Message'], rows };
}

async function connect({ host, user, database, username }, password = '') {
	const base = endpoint(/^[a-z0-9][a-z0-9-]{0,62}$/i.test(host) ? `https://${host}.api.ozma.org` : host);
	const tokenUrl = user && endpoint(database || 'https://account.ozma.io/auth/realms/default/protocol/openid-connect/token');
	// A person's login carries two secrets in the one string: see the vault's `pack`.
	const login = username ? JSON.parse(password || '{}') : { secret: password };
	if (username && !user) throw own(new Error('Enter the client ID to sign in with a user name.'));
	if (username && !login.password) throw own(new Error('Enter the password of this user.'));
	if (user && !username && !password) throw new Error('Enter an OAuth client secret.');
	const controller = new AbortController();
	let token = user ? null : password;
	let expires = 0;

	// Heavy windows may be evicted by sibling views. A receipt has no data or rights:
	// it only permits a new, fully authorized prefix read for the same placement.
	const windows = new Map();
	const receipts = new Map();
	// Returning to a native history entry may replace the same placement's
	// window. Save just its proof for a fresh prefix read, never another window.
	const history = new Map();
	const depths = new Map();
	let generation = 0, onInvalidate;
	function remember(map, slot, value, max) {
		map.delete(slot);
		if (map.size >= max) {
			// A wide root form can open many panels before its first scroll.
			let evict = map.keys().next().value;
			if (map === receipts) {
				for (const [key, receipt] of map) {
					if (receipt.scope !== 0) { evict = key; break; }
				}
			}
			map.delete(evict);
		}
		map.set(slot, value);
	}
	function invalidate(written = false, reason) {
		windows.clear();
		if (written) {
			receipts.clear();
			history.clear();
		}
		generation++;
		if (reason) onInvalidate?.({ generation, reason });
	}
	function revoke(error) {
		if (error) {
			if (!(error instanceof AccessDenied) || error.invalidated) return;
			error.invalidated = true;
			if (user) expires = 0;
		}
		optionsMetadata.clear();
		dictionary = themes = variants = settings = undefined;
		invalidate(true, 'access');
	}
	async function writing(run) {
		invalidate(true);
		try { return await run(); }
		catch (error) { revoke(error); throw error; }
		finally { invalidate(true, 'write'); }
	}

	async function post(url, body, auth, method = 'POST', read) {
		const headers = {};
		if (auth) headers.authorization = 'Bearer ' + auth;
		// OzmaCRM main.ts: the server answers current_theme() with it, and views choose colors by that name.
		if (theme && url.startsWith(base + '/')) headers['x-ozmadb-theme'] = theme;
		if (!(body instanceof URLSearchParams)) {
			headers['content-type'] = 'application/json';
			body = JSON.stringify(body);
		}
		const response = await fetch(url, {
			method, body, headers, redirect: 'error',
			signal: AbortSignal.any([controller.signal, AbortSignal.timeout(30000)]),
		}).catch(() => { throw Object.assign(own(new InconclusiveResponse('Ozma request failed. Check the endpoint, TLS and connection.')), { offline: true }); });
		if (!response.ok) {
			// An OAuth server names what it refused with a code of its own, such as unauthorized_client.
			const refusal = url === tokenUrl ? undefined : await refusalOf(response);
			const code = url === tokenUrl && response.status < 500 ? (await response.json?.().catch(() => {}))?.error : undefined;
			const target = (url === tokenUrl ? 'OAuth' : 'Ozma') + (typeof code === 'string' && /^[a-z_]{1,40}$/.test(code) ? ' ' + code : '');
			const hint = response.status === 403 ? ' Check permissions.' :
				response.status === 401 ? ' Check credentials.' :
				response.status === 404 ? ' Check server support for this API.' : '';
			const Failure = response.status === 401 || response.status === 403 ? AccessDenied :
				response.status === 408 || response.status >= 500 || (method === 'GET' && response.status === 429) ? InconclusiveResponse : Error;
			throw Object.assign(own(new Failure(`${target} HTTP ${response.status}.${hint}`)), { status: response.status, refusal });
		}
		if (read) return read(response);
		try { return await response.json(); } catch { throw new InconclusiveResponse('Expected an Ozma JSON response.'); }
	}

	let authorizing;
	async function authorize() {
		if (!user || Date.now() < expires) return;
		if (authorizing) return authorizing;
		authorizing = (async () => {
			const result = await post(tokenUrl, new URLSearchParams({
				client_id: user, ...login.secret && { client_secret: login.secret },
				...username ? { grant_type: 'password', username, password: login.password } : { grant_type: 'client_credentials' },
			}));
			if (!result.access_token) throw new Error('OAuth did not return an access token.');
			// The first authorization belongs to every initial load awaiting it.
			invalidate(false, token ? 'auth' : undefined);
			dictionary = undefined;
			token = result.access_token;
			expires = Date.now() + Math.max(0, (Number(result.expires_in) || 60) - 10) * 1000;
		})();
		try { await authorizing; }
		catch (error) { revoke(error); throw error; }
		finally { authorizing = undefined; }
	}

	async function request(path, data, method, started) {
		await authorize();
		started?.();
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
		const types = render && valueTypes(visible, result.rows.slice(0, limit));
		return {
			...(render && result.attributes?.type === 'form' ? { form: true } : {}),
			columns: visible.map(({ column, attrs }) => {
				const caption = render && attrs?.caption;
				return typeof caption === 'string' && caption ? caption : column.name;
			}),
			...(types?.some(Boolean) && { types }),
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

	async function source(item) {
		const [table, identity, field] = metadata.get(item?.kind) ?? [];
		if (!field || !Number.isSafeInteger(item.id)) throw new Error('Invalid Ozma source object.');
		const { rows } = await entries({
			query: `select schema_id=>name as schema_name, "${identity}", "${field}" from public.${table} where id = ${item.id}`, limit: 1
		});
		const [schema, name, text] = rows[0] || [];
		if (schema !== item.schema || name !== item.name) throw Error('Object moved or was deleted. Refresh the catalog.');
		if (typeof text !== 'string') throw Error('Ozma source is unavailable.');
		return text;
	}

	// The code of several objects in the order asked for, undefined for one that is gone or has another name now.
	async function sources(items) {
		if (!items.every(item => metadata.get(item?.kind)?.[2] && Number.isSafeInteger(item.id))) throw new Error('Invalid Ozma source object.');
		const found = new Map();
		for (const [kind, [table, identity, field]] of metadata) {
			const ids = items.filter(item => item.kind === kind).map(item => item.id);
			if (!ids.length) continue;
			const { rows } = await entries({
				query: `select id, schema_id=>name as schema_name, "${identity}", "${field}" from public.${table} where id in (${ids.join(', ')})`, limit: ids.length
			});
			for (const [id, ...row] of rows) found.set(kind + id, row);
		}
		return items.map(item => {
			const [schema, name, text] = found.get(item.kind + item.id) ?? [];
			return schema === item.schema && name === item.name && typeof text === 'string' ? text : undefined;
		});
	}

	function preview(item) {
		if (item.kind === 'View') return '{}';
		return `select * from ${JSON.stringify(item.schema)}.${JSON.stringify(item.name)}`;
	}

	const validate = text => request('/introspection/funql/validate', { query: text });
	const checkCode = (kind, text) => request('/introspection/code/check', {
		kind: ['action', 'trigger', 'module'].includes(kind) ? kind : 'module', source: text,
	});

	// What is wrong with new code, by the two checks above. Only root may ask for them, and the reply has to come
	// before the connection's own time limit, so a text can stay unchecked.
	async function review(edits) {
		const end = Date.now() + 20000;
		const results = [];
		let next = 0, refused = false;
		async function run() {
			while (next < edits.length) {
				const index = next++, { item, text } = edits[index];
				results[index] = { unchecked: true };
				if (refused || Date.now() > end) continue;
				try {
					const { ok, errors } = await (item.kind === 'View' ? validate(text) : checkCode(item.kind.toLowerCase(), text));
					results[index] = ok ? {} : { issues: (errors ?? []).slice(0, 5).map(({ line, message }) => (line ? 'Line ' + line + ': ' : '') + message) };
				} catch (error) {
					if (error instanceof AccessDenied && !forbidden(error)) throw error;
					refused ||= forbidden(error);
				}
			}
		}
		await Promise.all(Array.from({ length: Math.min(4, edits.length) }, run));
		return results;
	}

	async function query(text, item, limit, mode, kind, args = {}) {
		if (mode === 'sql') {
			const result = await request('/introspection/sql', { sql: text, maxRows: Math.min(5000, limit) });
			if (!result.ok) return diagnostics(result);
			return { columns: result.columns.map(column => column.name), rows: result.rows.slice(0, limit) };
		}
		if (mode === 'validate') {
			const result = await validate(text);
			if (!result.ok) return diagnostics(result);
			return { columns: ['Status', 'Columns', 'Arguments', 'Used', 'SQL'],
				rows: [['OK', result.columns, result.arguments, result.used, result.sql]] };
		}
		if (mode === 'javascript') {
			return diagnostics(await checkCode(kind ?? item?.kind?.toLowerCase(), text));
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

	// The entity information of /entities is filtered by the role, unlike the public tables.
	async function describe(item) {
		const { columnFields, computedFields } = await request('/entities/' + refPath(item) + '/info', undefined, 'GET');
		const columns = [{ name: 'id', type: 'int', nullable: false, key: true }];
		for (const [name, field] of Object.entries(columnFields ?? {})) {
			if (field.access?.select === false) continue;
			const type = field.fieldType ?? field.valueType;
			const target = (type?.type === 'array' ? type.subtype : type)?.entity;
			columns.push({ name, type: typeName(type) ?? 'unknown',
				...(typeof field.isNullable === 'boolean' && { nullable: field.isNullable }),
				...(target && { references: target.schema + '.' + target.name + '.id' }) });
		}
		for (const name of Object.keys(computedFields ?? {})) columns.push({ name, type: 'computed' });
		return columns;
	}

	// The endpoints of a view do not say what is wrong with a query. Validation does, and reads no rows.
	async function reasonOf(error, text) {
		if (!error.message.startsWith('Ozma HTTP 400.')) return error;
		const check = await validate(text).catch(() => {});
		const issue = check?.errors?.[0]?.message;
		return issue ? own(Error('FunQL: ' + issue)) : error;
	}

	// The plan of a query, or of a stored view as its first page reads it. OzmaDB's HTTP/Views.fs::UserViewExplainHTTPRequest
	// also takes `analyze`, which would run the query, and its reply has the compiled SQL and the arguments: neither is passed on.
	async function explain({ text, item, tables }) {
		let reply;
		try {
			reply = await request('/views/' + (item ? 'by_name/' + refPath(item) : 'anonymous') + '/explain', item ? { chunk: { offset: 0, limit: 51 } } : { query: text });
		} catch (error) {
			if (forbidden(error)) throw own(Error('This Ozma login may not see query plans. It takes a role that can read all data.'));
			throw item ? error : await reasonOf(error, text);
		}
		const plan = { rows: reply.rows?.explanation, ...(reply.attributes && { attributes: reply.attributes.explanation }) };
		if (!tables) return { plan };
		const names = relations(plan);
		// Of the server's reports only this one: the others show the queries of other people. It is for root.
		const report = await request('/introspection/pg/table_sizes', undefined, 'GET').catch(() => {});
		// Not an empty list, which would say that the query reads no table.
		if (!Array.isArray(report?.rows)) return { plan, tables: null };
		const [schema, table, bytes, indexBytes] = ['schema', 'table', 'table_bytes', 'index_bytes'].map(name => report.columns.findIndex(column => column.name === name));
		return { plan, tables: report.rows.filter(row => names.has(row[table]))
			.map(row => ({ schema: row[schema], name: row[table], bytes: Number(row[bytes]), indexBytes: Number(row[indexBytes]) })) };
	}

	// Lines of code by a text, or by a regular expression where the login is root.
	async function find({ text, regex = false, kinds = [...searchKinds.keys()] }, limit = 200) {
		try {
			const query = new URLSearchParams({ q: text, regex, kinds: kinds.map(kind => searchKinds.get(kind)).join(), limit });
			const { errors = [], matches = [], truncated } = await request('/introspection/search?' + query, undefined, 'GET');
			if (errors.length && !matches.length) throw own(Error(errors[0].message));
			// The catalog lists a trigger under the full name of its table.
			return { truncated: truncated === true || errors.length > 0, matches: matches.map(({ kind, schema, name, entity, line, excerpt }) =>
				({ kind: foundKinds[kind], schema, name: kind === 'trigger' ? [schema, entity, name].join('.') : name, line, excerpt })) };
		} catch (error) {
			// An older server has no such route.
			if (!forbidden(error) && error.status !== 404) throw error;
		}
		if (regex) throw own(Error('This Ozma login can search for plain text only. Repeat it without the regular expression.'));
		const matches = [], skipped = [];
		for (const kind of kinds) {
			const [table, identity, field] = metadata.get(kind);
			try {
				const { rows } = await entries({ args: { text: '%' + text.replaceAll(/[\\%_]/g, '\\$&') + '%' }, limit,
					query: `{ $text string }: select schema_id=>name as schema_name, "${identity}", "${field}" from public.${table} where "${field}" ilike $text order by id` });
				for (const [schema, name, source] of rows) {
					for (const match of linesWith(String(source), text)) matches.push({ kind, schema, name, ...match });
				}
			} catch (error) {
				if (!/^Ozma HTTP (400|403|404)\./.test(error.message)) throw error;
				skipped.push(kind);
			}
		}
		if (skipped.length === kinds.length) throw own(Error('This Ozma login may not read the code.'));
		return { truncated: matches.length > limit, matches: matches.slice(0, limit), skipped };
	}

	// A FunQL SELECT for an agent: column names rather than captions, and the value types.
	async function select(text, args, limit) {
		let response;
		try {
			response = await request('/views/anonymous/entries', { query: text, args: args ?? {}, chunk: { limit } });
		} catch (error) {
			throw await reasonOf(error, text);
		}
		const { info, result } = response;
		const rows = result.rows.slice(0, limit);
		return {
			columns: valueTypes(info.columns.map((column, index) => ({ column, index })), rows)
				.map((type, i) => type ? { name: info.columns[i].name, type } : { name: info.columns[i].name }),
			rows: rows.map(row => row.values.map(cell => cell.pun ?? cell.value ?? null)),
		};
	}

	// Only a conditional write closes the race after the identity check.
	// Table and field names come from the fixed metadata above. Source and
	// object names are parameters, including trigger full_name and module path.
	function replacement(item, original, text) {
		const [table, identity, field] = metadata.get(item?.kind) ?? [];
		if (!field || !Number.isSafeInteger(item.id) || typeof original !== 'string') throw Error('Load the source before publishing.');
		if (typeof text !== 'string' || !text.trim()) throw Error('Cannot publish empty source.');
		if (text === original) throw Error('No changes to publish.');
		return {
			type: 'command',
			command: `{ $id int, $schema_name string, $object_name string, $original string, $replacement string }: ` +
				`update public.${table} set "${field}" = $replacement where id = $id and schema_id=>name = $schema_name ` +
				`and "${identity}" = $object_name and "${field}" = $original`,
			args: { id: item.id, schema_name: item.schema, object_name: item.name, original, replacement: text },
		};
	}

	async function publish(item, original, text) {
		const operation = replacement(item, original, text);
		if (await source(item) !== original) throw Error('The server version changed. Reload the source and merge your edits.');
		const response = await request('/transaction/', { operations: [operation] });
		if (response.results?.length !== 1 || response.results[0]?.type !== 'command') throw Error('Unconfirmed update. Check the server before retrying.');
		// Transaction commands do not report the number of affected rows.
		if (await source(item) !== text) throw Error('The server version changed. Reload the source and merge your edits.');
	}

	// Several objects, which the caller has just read, in one transaction. An update of an object that changed since
	// then matches nothing and does not stop the others, so each is read again: 'published', 'changed' or 'unknown'.
	async function publishAll(edits) {
		const operations = edits.map(({ item, original, text }) => replacement(item, original, text));
		const { results } = await request('/transaction/', { operations });
		const unknown = edits.map(() => 'unknown');
		// Without the answer of the server the transaction may have been committed or not.
		if (results?.length !== edits.length || !results.every(({ type }) => type === 'command')) return unknown;
		try {
			const now = await sources(edits.map(({ item }) => item));
			return edits.map(({ text }, i) => now[i] === text ? 'published' : 'changed');
		} catch {
			return unknown;
		}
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

	function advanceWindow({ session, scope, token, snapshot }) {
		const window = windows.get(JSON.stringify([session, scope]));
		if (!window || !token || window.pageToken !== token) return;
		window.revisions = signature([snapshot.schema, snapshot.topics]);
		if (window.raw) window.raw = { ...window.raw, realtime: { ...snapshot } };
	}

	// One read of the themes per connection. A server without them, or a role without access, has none.
	let theme, scheme, themes, variants, settings, locale;
	const kept = (pending, forget) => pending.catch(error => {
		if (!/^Ozma HTTP (400|403|404)\./.test(error.message)) forget();
	});
	async function loadThemes() {
		const named = name => entries({ limit: 1000, offset: 0 }, { schema: 'funapp', name });
		const [{ columns, rows }, settings] = await Promise.all([named('color_themes'), settingsOnce()]);
		const [id, schema, name] = ['id', 'schema_name', 'name'].map(column => columns.indexOf(column));
		const pick = names => {
			for (const wanted of names) {
				const found = rows.filter(row => row[name] === wanted && Number.isSafeInteger(row[id]));
				const row = found.find(row => row[schema] === (settings?.themes_schema ?? 'user')) ?? found[0];
				if (row) return { id: row[id], name: row[schema] + '.' + row[name] };
			}
		};
		return { light: pick(themeNames.light), dark: pick(themeNames.dark) };
	}
	// OzmaCRM state/settings.ts: the settings of the instance under those of the user.
	async function loadSettings() {
		const { columns, rows } = await entries({ limit: 5000, offset: 0 }, { schema: 'funapp', name: 'settings' });
		const [name, value] = ['name', 'value'].map(column => columns.indexOf(column));
		return Object.fromEntries(rows.map(row => [String(row[name]), String(row[value])]));
	}
	function settingsOnce() {
		const pending = settings ??= kept(loadSettings(), () => { if (settings === pending) settings = undefined; });
		return pending;
	}
	function themesOnce() {
		const pending = themes ??= kept(loadThemes(), () => { if (themes === pending) themes = variants = undefined; });
		return pending;
	}
	async function loadVariants() {
		const chosen = await themesOnce();
		const ids = Object.values(chosen ?? {}).filter(Boolean).map(({ id }) => id);
		if (!ids.length) return;
		const fields = ['background', 'foreground', 'border', 'font_weight', 'font_style', 'text_decoration'];
		const { rows } = await entries({ limit: 5000, offset: 0,
			query: `select theme_id, name, ${fields.join(', ')} from funapp.color_variants where theme_id in (${ids.join(', ')})` });
		const result = {};
		for (const kind of ['light', 'dark']) {
			if (!chosen[kind]) continue;
			result[kind] = Object.fromEntries(rows.filter(row => row[0] === chosen[kind].id && typeof row[1] === 'string')
				.map(([, name, ...values]) => [name, values]));
		}
		return result;
	}
	function colors() {
		const pending = variants ??= kept(loadVariants(), () => { if (variants === pending) variants = undefined; });
		return pending;
	}
	async function follow(dark) {
		if (typeof dark !== 'boolean') return;
		// The names are one small page. A slow server shows its rows without them.
		let timer;
		const [chosen, values] = await Promise.race([Promise.all([themesOnce(), settingsOnce()]), new Promise(resolve => { timer = setTimeout(resolve, 5000, []); })]).finally(() => clearTimeout(timer));
		const name = chosen?.[dark ? 'dark' : 'light']?.name;
		// Rows and cursors of the other scheme must not meet the new ones.
		locale = /^[a-z]{2,3}([-_][a-z0-9]{2,8})*$/i.test(values?.language ?? '') ? values.language : undefined;
		const changed = scheme !== undefined && scheme !== dark;
		scheme = dark;
		theme = name && /^[\x21-\x7e]+$/.test(name) ? name : undefined;
		if (changed) {
			invalidate(true);
			live.renew();
		}
	}

	const live = createRealtime(base, async () => {
		try { return await request('/views/realtime-ticket', undefined, 'POST'); }
		catch (error) {
			revoke(error);
			throw error;
		}
	}, (session, scope, schema, token) => {
		if (schema) {
			invalidate(true, 'schema');
			dictionary = undefined;
			optionsMetadata.clear();
		} else {
			const slot = JSON.stringify([session, scope]);
			if (windows.get(slot)?.pageToken === token) windows.delete(slot);
		}
	}, advanceWindow);

	async function prepareView(view, language, parameters, entities, requirePermissions, visible = view.result.rows, permissionsOnly = false) {
		const main = view.info.mainEntity?.entity;
		if (main) entities.set(permissionKey(main), main);
		const columnIndices = new Map((view.info.columns ?? []).map((column, index) => [column.name, index]));
		for (const row of visible) {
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
		let restricted = false, revoked = false, transient;
		const queue = [...entities];
		async function loadPermissions() {
			while (queue.length) {
				const [key, entity] = queue.pop();
				try {
					const { access, isFrozen, isAbstract, columnFields, parents } = await request('/entities/' + refPath(entity) + '/info', undefined, 'GET');
					if (!revoked && access?.select === false) {
						revoked = true;
						revoke();
					}
					if (!object(access) || !object(columnFields) || typeof isFrozen !== 'boolean' || typeof isAbstract !== 'boolean') {
						restricted = true;
						continue;
					}
					view.permissions[key] = { access, isFrozen, isAbstract, columnFields };
					if (Array.isArray(parents) && parents.length) view.permissions[key].parents = parents;
				} catch (error) {
					if (!revoked && error instanceof AccessDenied) {
						revoked = true;
						revoke(error);
					}
					if (error instanceof InconclusiveResponse) transient = error;
					else restricted = true;
				}
			}
		}
		await Promise.all([
			...Array.from({ length: Math.min(4, queue.length) }, loadPermissions),
			permissionsOnly ? undefined : localizeView(view, language, translations, parameters),
		]);
		if (requirePermissions && transient && !restricted) throw transient;
		return restricted || !!transient;
	}

	// Crossing a window verifies the whole previously displayed side of the join.
	// A newly consistent pair alone cannot prove that the old page still matches.
	async function readWindow(read, previous, start, width) {
		if (!previous) return read(start, width);
		const { raw, start: from } = previous;
		if (start === from) return raw;
		const offset = Math.min(start, from);
		const pair = await read(offset, width * 2);
		if (!equal(schemaOf(raw), schemaOf(pair)) || !equal(raw.result.rows, pair.result.rows.slice(from - offset, from - offset + width + 1))) return null;
		return sliceView(pair, start - offset, width + 1);
	}

	async function loadView({ session, item, text, args, operation, language, started }) {
		const { target, limit, offset, search = '', scope, pageMode: mode, append, prefix } = operation;
		const scoped = typeof session === 'string' && session && Number.isSafeInteger(scope) && scope >= 0;
		const slot = scoped && JSON.stringify([session, scope]);
		const previous = slot && windows.get(slot);
		let receipt = slot && receipts.get(slot);
		if (append && receipt?.key !== operation.boundary) {
			const saved = history.get(operation.boundary);
			if (saved?.slot === slot) receipt = saved.receipt;
		}
		const parameters = operation.args ?? (target == null ? args : target.args) ?? {};
		if (!object(parameters) || typeof search !== 'string') throw Error('Invalid UserView parameters.');
		const draft = target == null && text;
		const path = draft ? 'anonymous' : 'by_name/' + refPath(target ?? item);
		const native = scoped && target?.new !== true;
		const filter = search.trim();
		const where = whereOf(operation.filters);
		const usesCursor = mode => mode === 'pages' || (mode === 'infinite' && filter.length > 0);
		const identity = (mode, size) => signature([item, text, target, parameters, language, search, mode, size, where]);
		const reload = (error = 'The view or its permissions changed. Reload the view.') => ({ reload: true, error });
		const auto = operation.autoPage === true && offset === 0;
		const source = operation.realtime && live.find(operation.realtime);
		if (operation.realtime != null && (!scoped || !source?.kind || source.session !== session || source.scope !== scope || append ||
			(source.kind === 'schema' ? !auto : auto || source.projection.offset !== offset || source.projection.identity !== identity(mode, limit)))) {
			throw Error('This UserView update is no longer current.');
		}
		if (slot) {
			if (auto && receipt) remember(history, receipt.key, { slot, receipt }, 128);
			windows.delete(slot);
			receipts.delete(slot);
		}
		let wire;
		const read = async (offset, size) => {
			const chunk = { offset, limit: size + 1 };
			if (filter) chunk.search = filter;
			if (where) chunk.where = where;
			const raw = await request('/views/' + path + '/entries', {
				...(draft ? { query: text } : {}), args: parameters, chunk, ...(native && { realtimeRows: true }),
			});
			wire = native && raw.realtime?.cursor ? { raw, start: offset, limit: chunk.limit } : undefined;
			return raw;
		};
		if (target?.new !== true) chunkFor(operation, 5000);
		const infinite = native && !filter && mode === 'infinite' && !auto;
		if (prefix != null && (!infinite || append || offset || !Number.isSafeInteger(prefix) || prefix < limit || prefix > (depths.get(session) ?? 5000))) {
			throw Error('Invalid UserView prefix.');
		}
		const matches = infinite && receipt && receipt.key === operation.boundary && receipt.loaded === offset && receipt.identity === identity(mode, limit);
		if (append && !matches) return reload();
		let epoch = generation;
		try {
			await authorize();
			epoch = generation;
			started?.();
			if (source && live.find(source.token) !== source) return reload();
			const valid = native && !auto && previous && previous.epoch === epoch && previous.identity === identity(mode, limit);
			const adjacent = valid && usesCursor(mode) && offset % limit === 0 && previous.key === operation.cursor && Math.abs(previous.offset - offset) === limit;
			const witnessed = append && valid && previous.key === receipt.key;
			const owner = valid && previous.pageToken && live.find(previous.pageToken);
			// The window was taken out of the cache before authorization. Its
			// wire data can be evicted during either asynchronous check.
			const current = () => owner && !owner.kind && (!previous.requiresWire || owner.wire) && live.connected(owner.token);
			const buffered = valid && (!previous.pageToken || current());
			let origin;
			const entities = new Map(witnessed ? previous.entities : []);
			let pageSize = limit;
			let view, window, delta = false;
			const next = source?.kind === 'patch' && source.projection.epoch === epoch && source.next;
			const start = next && offset - next.start;
			const countNeeded = (prefix ?? limit) + 1;
			const complete = next && next.raw.result.rows.length < next.limit;
			if (next && start >= 0 && (start + countNeeded <= next.limit || complete)) {
				wire = next;
				view = sliceView(wire.raw, start, countNeeded);
				if (usesCursor(mode)) {
					const width = pageWidth(scope, limit);
					const base = offset - offset % width;
					if (base >= wire.start && (base - wire.start + width + 1 <= wire.limit || complete)) {
						const raw = base === wire.start && wire.raw.result.rows.length <= width + 1 ? wire.raw : sliceView(wire.raw, base - wire.start, width + 1);
						window = { start: base, raw };
					}
				}
			} else if (target?.new === true) {
				// Creation forms use constant metadata, even if the entries query needs an id.
				const meta = await request('/views/' + path + '/info', undefined, 'GET');
				view = { info: meta.info, realtime: meta.realtime, result: {
					attributes: meta.constAttributes, columnAttributes: meta.constColumnAttributes, rows: [],
					...(meta.constArgumentAttributes && { argumentAttributes: meta.constArgumentAttributes }),
				} };
			} else if (append) {
				const baseline = witnessed && buffered && owner?.wire;
				if (baseline && baseline.start === 0 && offset + limit <= 5000) {
					// Grow geometrically. A server cursor for only the tail cannot prove
					// freshness of the prefix the user is still looking at.
					const depth = offset + limit;
					const available = baseline.limit - 1;
					wire = baseline;
					if (available < depth && baseline.raw.result.rows.length === baseline.limit) {
						await read(0, Math.min(5000, Math.max(depth, Math.ceil(available * 2 / limit) * limit)));
					}
					const raw = wire?.raw;
					if (raw) {
						if (receipt.schema !== signature(schemaOf(raw))) return reload();
						if (raw === baseline.raw) origin = owner.token;
						delta = raw === baseline.raw || equal(baseline.raw.result.rows.slice(0, offset + 1), raw.result.rows.slice(0, offset + 1));
						view = sliceView(raw, delta ? offset : 0, (delta ? limit : depth) + 1);
					}
				} else if (witnessed && buffered) {
					// Compare complete raw values positionally. Duplicate joined rows are legal.
					const overlap = previous.tail.length - 1;
					view = await read(offset - overlap, limit + overlap);
					if (receipt.schema !== signature(schemaOf(view))) return reload();
					delta = equal(previous.tail, view.result.rows.slice(0, overlap + 1))
						&& equal(previous.revisions, view.realtime && signature([view.realtime.schema, view.realtime.topics]));
					if (offset !== overlap) wire = undefined;
					if (delta) {
						view = sliceView(view, overlap, limit + 1);
						if (movedRow(previous, view)) delta = false;
					}
				}
				if (!delta && !wire) {
					// A moved edge or explicit retry needs a single authoritative prefix.
					view = await read(0, offset + limit);
					if (receipt.schema !== signature(schemaOf(view))) return reload();
				}
			} else if (native && usesCursor(mode) && !auto && limit <= 500) {
				const width = pageWidth(scope, limit);
				const start = offset % limit ? offset : offset - offset % width;
				const raw = await readWindow(read, adjacent && buffered ? previous : null, start, width);
				if (!raw) return reload('The order or structure of the view changed. Reload before paging.');
				if (adjacent && raw === previous.raw && owner) {
					origin = owner.token;
					wire = owner.wire;
				}
				window = { start, raw };
				view = sliceView(raw, offset - start, limit + 1);
			} else {
				view = await read(offset, prefix ?? limit);
				if (auto) {
					pageSize = initialPageSize(view.result.attributes, limit);
					const pages = native && mode === 'auto' && usesCursor(pageMode(view.result.attributes));
					const width = pages ? pageWidth(scope, pageSize) : pageSize;
					// Only the final page needs permissions and translations. The extra row proves truncation.
					if (width > limit && view.result.rows.length > limit) view = await read(0, width);
					if (pages) {
						window = { start: 0, raw: view };
						view = sliceView(view, 0, pageSize + 1);
					}
				}
			}
			const resolved = pageMode(view.result.attributes);
			const infiniteWindow = native && !filter && resolved === 'infinite' && (append || !offset);
			// A filter can replace pagination with infinite scrolling. Bind the
			// receipt and live projection to the rows PageQuery::resolve will keep.
			if (infiniteWindow && !auto && mode !== 'infinite') pageSize = Math.min(pageSize, initialWindowSize(scope));
			const count = append && !delta ? offset + limit : prefix ?? pageSize;
			const more = view.result.rows.length > count;
			if (infiniteWindow && more) {
				const tail = view.result.rows.slice(Math.max(0, count - 8), count + 1);
				const sameSchema = next && wire === next && next.same && receipt && receipt.key === source.projection.key;
				window = {
					schema: sameSchema ? receipt.schema : signature(schemaOf(view)),
					ids: recentIds(view, count, delta ? previous.ids : undefined),
					tail: wire ? tail : structuredClone(tail),
				};
			} else if (window?.raw && usesCursor(resolved) && (offset || more) && offset % pageSize === 0) {
				const bound = pageWidth(scope, pageSize) + 1;
				if (window.raw.result.rows.length > bound) window.raw = sliceView(window.raw, 0, bound);
			} else {
				window = null;
			}
			if (more) view = sliceView(view, 0, count);
			const snapshot = view.realtime;
			const visible = view.result.rows;
			let rowPatch;
			const sameSize = next && wire === next && source.projection.loaded === visible.length && source.projection.more === more;
			let permissionsOnly = sameSize && next.empty;
			if (!permissionsOnly && next && wire === next && next.same && source.wire) {
				rowPatch = visiblePatch(source, visible);
				permissionsOnly = sameSize && !rowPatch.moves.length && !rowPatch.indices.length;
				if (permissionsOnly) rowPatch = undefined;
				else view = { ...view, result: { ...view.result, rows: rowPatch.indices.map(i => visible[i]) } };
			}
			// Localization mutates metadata and rows. Never mutate a cursor baseline or
			// allow its opaque server identifiers to cross the worker boundary.
			if (!permissionsOnly && (wire || window?.raw)) view = structuredClone(view);
			delete view.realtime;
			const restricted = await prepareView(view, language, parameters, entities, append || adjacent || prefix || source, visible, permissionsOnly);
			const changed = (witnessed || adjacent) && Object.entries(previous.permissions).some(([key, permission]) =>
				(append || Object.hasOwn(view.permissions, key)) && !equal(view.permissions[key], permission));
			const denied = restricted || Object.values(view.permissions).some(p => p.access.select === false);
			if (denied || changed) invalidate();
			if ((append || adjacent || prefix || source) && (changed || denied || epoch !== generation)) return reload();
			if (origin && !current()) {
				// A patch, eviction or disconnect during the permission check makes
				// the buffered rows stale. Retry without the consumed window.
				if (append) remember(receipts, slot, receipt, 128);
				return loadView({ session, item, text, args, operation, language });
			}
			const loaded = (delta ? offset : 0) + visible.length;
			const query = identity(resolved, pageSize);
			const permissions = signature(Object.entries(view.permissions).sort(([a], [b]) => a.localeCompare(b)));
			const unchanged = permissionsOnly && permissions === source.projection.permissions;
			if ((rowPatch || permissionsOnly) && permissions !== source.projection.permissions) {
				// Rebuild every binding with the new rights, without running the query twice.
				const full = structuredClone(sliceView(wire.raw, start, visible.length));
				delete full.realtime;
				full.permissions = view.permissions;
				await localizeView(full, language, translations, parameters);
				view = full;
				rowPatch = undefined;
			}
			if (source && (epoch !== generation || live.find(source.token) !== source ||
				(next && wire === next && (source.kind !== 'patch' || source.next !== wire)))) return reload();
			// An invisible update can invalidate the old window before this request.
			// Rebuild it from the new wire rows but keep the native continuation.
			const key = window && (unchanged ? source.projection.key : randomUUID());
			const result = unchanged ? { unchanged: true, base: source.token } : { view, more, restricted, pageSize };
			if (rowPatch) result.rowPatch = rowPatch;
			if (scoped && snapshot && !denied) {
				const projection = { identity: query, permissions, bound: entities.size > 0, loaded, more, key, offset: append ? 0 : offset, epoch };
				result.pageToken = live.stage(session, scope, snapshot, view.result.attributes?.realtime === false, projection, wire, origin);
			}
			if (append) Object.assign(result, { append: delta, offset: delta ? offset : 0 });
			if (native && resolved === 'infinite' && loaded > (depths.get(session) ?? 5000)) remember(depths, session, loaded, 64);
			if (key && epoch === generation && !denied) {
				// A cursor rejected by the raw budget must not leave the same
				// rows in the paging cache. The prefix receipt owns no rows.
				if (!wire || live.retained(result.pageToken)) {
					const revisions = snapshot && signature([snapshot.schema, snapshot.topics]);
					remember(windows, slot, {
						...window, key, pageToken: result.pageToken, requiresWire: !!wire, revisions, epoch,
						identity: query, offset, entities, permissions: view.permissions,
					}, 12);
				}
				if (!window.raw) remember(receipts, slot, { scope, key, identity: query, loaded, schema: window.schema }, 128);
				if (!unchanged) result[window.raw ? 'cursor' : 'boundary'] = key;
			}
			return result;
		} catch (error) {
			if (scoped && error instanceof AccessDenied) {
				revoke(error);
				return { ...reload(told(error)), status: error.status };
			}
			if (error instanceof InconclusiveResponse && source?.kind === 'patch' && wire?.empty && source.next === wire &&
				previous?.pageToken === source.token && previous.epoch === generation && live.find(source.token) === source &&
				!windows.has(slot) && !receipts.has(slot)) {
				// An empty patch preserves the rows. The pending notification blocks
				// buffered reads until a successful retry confirms the rights.
				remember(windows, slot, previous, 12);
			}
			if ((append || source) && receipt && epoch === generation && !receipts.has(slot)) {
				// The receipt alone permits a fresh authorized read of the prefix.
				remember(receipts, slot, receipt, 128);
			}
			throw error;
		}
	}

	// A view that needs values it did not get answers with an error and no metadata. Its /info runs
	// no query, so it names the arguments that the person can set.
	async function parametersOf({ item, text, args, operation, language }, { status, refusal }) {
		const { target } = operation;
		if (![400, 422, 500].includes(status) || operation.autoPage !== true || operation.scope || target?.new === true) return;
		const draft = target == null && text;
		const { info, constAttributes, constArgumentAttributes } = draft
			? await request('/views/anonymous/info', { query: text })
			: await request('/views/by_name/' + refPath(target ?? item) + '/info', undefined, 'GET');
		if (!Array.isArray(info?.arguments) || !info.arguments.length) return;
		const view = { info: { arguments: info.arguments }, result: { attributes: constAttributes ?? {}, argumentAttributes: constArgumentAttributes ?? {}, rows: [] } };
		await localizeView(view, language, translations, operation.args ?? target?.args ?? args);
		return { ...view, ...(refusal?.argument && { argument: refusal.argument, reason: refusal.reason }) };
	}

	// UserViewCommon.vue::exportToCsv exports the query, not just the rendered window.
	async function exportFile({ item, text, args, operation, language, started }) {
		await authorize();
		started?.();
		if (operation.format === 'document') {
			const { url, ext } = files.report(base, refPath(operation.document_template), operation);
			return { bytes: await post(url, undefined, token, 'GET', response => files.readBody(response, ext)) };
		}
		const { target, search, selection } = operation;
		const parameters = operation.args ?? (target == null ? args : target.args) ?? {};
		if (operation.format !== 'csv' || target?.new || !object(parameters)) throw Error('Invalid export.');
		const draft = target == null && text;
		const path = draft ? 'anonymous' : 'by_name/' + refPath(target ?? item);
		const chunk = { limit: 10001 };
		if (search?.trim()) chunk.search = search.trim();
		const where = whereOf(operation.filters);
		if (where) chunk.where = where;
		const body = { ...(draft ? { query: text } : {}), args: parameters, chunk };
		const bytes = await post(base + '/views/' + path + '/entries', body, token, 'POST', files.readBody);
		const view = JSON.parse(new TextDecoder().decode(bytes));
		const { info, result } = view;
		if (!result?.attributes?.export_to_csv) throw Error('CSV export is not enabled.');
		if (result.rows.length > 10000) throw Error('Too many entries to export');
		if (selection != null) selectCsvRows(view, selection);
		const restricted = await prepareView(view, language, parameters, csvEntities(view), true, result.rows, true);
		if (restricted || !exportAllowed(view)) throw Error('Check permissions before exporting.');
		// Translate headings without applying screen-only transformations to the values.
		if ([result.attributes, ...result.columnAttributes ?? []].some(attrs => object(attrs?.csv_column_name))) {
			await localizeView({ info, result: { ...result, rows: [] } }, language, translations, parameters);
		}
		return { bytes: encodeCsv(view, language) };
	}

	// The Rust editor owns edits and action ordering. Only the worker has connection credentials.
	async function runUserView(message) {
		const { operation } = message;
		await follow(message.dark);
		if (operation.type === 'options' || operation.type === 'author') {
			await authorize();
			message.started?.();
		}
		switch (operation.type) {
			case 'load': {
				let result;
				try { result = await loadView(message); } catch (error) {
					error.parameters = await parametersOf(message, error).catch(() => {});
					throw error;
				}
				// Dates and numbers follow the instance's language. The rows can be shared with a cursor, so copy the envelope.
				return result.view && locale ? { ...result, view: { ...result.view, info: { ...result.view.info, locale } } } : result;
			}
			case 'export': return exportFile(message);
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
				const result = await writing(() => request('/transaction/', { operations }, 'POST', message.started));
				return Array.isArray(result?.results) ? { results: result.results } : { uncertain: true };
			}
			case 'action': {
				const action = await writing(() => request('/actions/' + refPath(operation) + '/run', operation.args, 'POST', message.started));
				const reply = { action }, labels = [];
				if (isMessage(action?.finishInfo?.message)) labels.push(action.finishInfo.message);
				collectLinkLabels(action?.result, labels);
				if (labels.length) {
					const language = (message.language || 'en').toLowerCase().split(/[-_]/)[0];
					projectLabels(reply, labels, await translations(language));
				}
				return reply;
			}
			default: throw Error('Unknown UserView operation.');
		}
	}

	// Only errors escaping the operation signal access loss. Optional catalog
	// sources and translations can be unavailable to an otherwise valid role.
	const checked = run => async (...args) => {
		try { return await run(...args); }
		catch (error) {
			if (error instanceof AccessDenied) revoke(error);
			throw error;
		}
	};
	// `hint` is what an agent gets.
	const explained = run => async (...args) => {
		try { return await run(...args); }
		catch (error) {
			if (error.refusal?.text) Object.assign(error, { hint: error.message, message: told(error), safe: false });
			throw error;
		}
	};
	return {
		catalog: checked(catalog), source: checked(source), preview, query: checked(query),
		userView: checked(explained(runUserView)), watch: live.watch, colors,
		describe: checked(describe), select: checked(select), sources: checked(sources), review: checked(review), find: checked(find), explain: checked(explain),
		onInvalidate(listener) { onInvalidate = listener; },
		publish: explained((...args) => writing(() => publish(...args))),
		publishAll: explained(edits => writing(() => publishAll(edits))),
		close: () => { live.close(); invalidate(true); depths.clear(); controller.abort(); },
	};
}

module.exports = { connect, validName };
