'use strict';

const api = acquireVsCodeApi();
const $ = id => document.getElementById(id);
const labels = { postgres: 'PostgreSQL', mysql: 'MySQL', mariadb: 'MariaDB', mongodb: 'MongoDB', sqlite: 'SQLite', files: 'CSV / JSON Files', ozma: 'OzmaCRM / DB' };
const ports = { postgres: 5432, mysql: 3306, mariadb: 3306, mongodb: 27017 };
let revisions = new Map();
let replaced = new Map();
// What each session looked like when the panel left it, by session id, and what it was sent since.
const states = new Map(), inbox = new Map();
let current, roster = { sessions: [], saved: [] }, shownMessage = [], resultsAt = [0, 0];
const narrow = matchMedia('(max-width:540px)');
let crm, draftKey, lastPreview, engine, items, index, busy, selectedMode, drafts = new Map();
let askable, production, result, stats, lastQuery, failure, sort, order, cards, structure, objectView = 'data', inspecting = false, menuAnchor;
const logic = gridLogic;
const engineIcons = { sqlite: 'file', files: 'table', mongodb: 'documents', ozma: 'code' };

function node(tag, text, parent) {
	const el = document.createElement(tag);
	el.textContent = text;
	parent.append(el);
	return el;
}

function button(parent, title, action) {
	const el = node('button', title, parent);
	el.type = 'button';
	el.onclick = action;
	return el;
}

function icon(parent, id, style) {
	const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
	const use = document.createElementNS(svg.namespaceURI, 'use');
	use.setAttribute('href', '#' + id);
	if (style) svg.classList.add(style);
	svg.setAttribute('aria-hidden', 'true');
	svg.append(use);
	parent.prepend(svg);
}

function notice(text) {
	$('notice').hidden = !text;
	$('notice').textContent = text || '';
}

// A message about the current session carries its id, so that a slow one never gets another's.
function post(type, extra = {}) {
	api.postMessage({ type, ...current && { session: current }, ...extra });
}

function setBusy(value) {
	busy = value;
	// Moving to another session never waits for this one.
	for (const el of document.querySelectorAll('button:not(#disconnect,#toggle,#closeInspector,#switcher,.live,#menu button),select,#form input')) el.disabled = value;
	$('query').readOnly = value;
	$('disconnect').textContent = value ? 'Stop & Disconnect' : 'Disconnect';
	$('connect').textContent = value ? 'Connecting…' : engine === 'sqlite' ? 'Choose File…' : engine === 'files' ? 'Choose Files…' : 'Connect';
	if (!$('work').hidden) $('stats').textContent = value ? 'Working…' : '';
}

function request(type, extra = {}) {
	if (busy) return;
	notice('');
	setBusy(true);
	post(type, extra);
}

function choose(key) {
	engine = key;
	const ozma = key === 'ozma', data = key === 'files', file = key === 'sqlite' || data;
	for (const el of $('engines').children) el.setAttribute('aria-pressed', el.dataset.engine === key);
	for (const field of ['host', 'port', 'database', 'user', 'auth', 'tls']) {
		const hide = file || (ozma && ['port','tls'].includes(field)) || (field === 'auth' && key !== 'mongodb');
		$(field + 'Field').hidden = hide;
	}
	$('saveField').hidden = project;
	$('rememberField').hidden = file;
	$('host').required = !file;
	$('port').required = !file && !ozma;
	$('port').value = ports[key] || '';
	$('hostField').classList.toggle('wide', ozma);
	$('databaseField').classList.toggle('wide', ozma);
	$('secretField').hidden = !ozma;
	$('hostLabel').textContent = ozma ? 'Instance or API URL' : 'Host';
	$('host').value = ozma ? '' : 'localhost';
	$('databaseLabel').textContent = ozma ? 'OAuth Token URL' : 'Database';
	$('database').placeholder = ozma ? 'Default Ozma account server' : '';
	$('userLabel').textContent = ozma ? 'Client ID' : 'User';
	$('user').placeholder = ozma ? 'Optional' : '';
	$('user').value = $('database').value = $('secret').value = '';
	$('hint').textContent = data ? 'Choose CSV, TSV, JSON or NDJSON files, or a folder of them. Each file is a table. The files are only read, and their rows are not written to disk.'
		: file ? 'Choose a local SQLite file. Queries can modify this file.'
		: ozma ? 'Enter an OzmaCRM instance name or OzmaDB API URL. To sign in with OAuth, enter the client ID and client secret. Without a client ID, a bearer token is asked for next. Leave it blank for anonymous access.'
		: 'A password is asked for next, and kept in the system keychain only if you choose Remember Password. ' + (key === 'mongodb' ? 'Use Extended JSON to filter documents.' : 'SQL statements run directly on this database.');
	setBusy(false);
}

for (const key of engines) {
	const el = button($('engines'), labels[key], () => choose(key));
	el.dataset.engine = key;
	icon(el, engineIcons[key] ?? 'db');
}

$('form').onsubmit = event => {
	event.preventDefault();
	const profile = { engine, tls: $('tls').checked, remember: !$('rememberField').hidden && $('save').checked && $('remember').checked };
	for (const key of ['host','port','database','user','name','authSource']) profile[key] = $(key).value;
	request('connect', { profile, save: $('save').checked, ...engine === 'ozma' && $('secret').value && { secret: $('secret').value } });
};

function closeMenu(focus) {
	if ($('menu').hidden) return;
	$('menu').hidden = true;
	menuAnchor.setAttribute('aria-expanded', 'false');
	if (focus) menuAnchor.focus();
}

// An entry is [title, action, options]; a bare string starts a labelled group.
function openMenu(anchor, entries, { start = false } = {}) {
	const menu = $('menu');
	closeMenu();
	menuAnchor = anchor;
	menu.replaceChildren();
	let group = menu;
	for (const entry of entries) {
		if (entry === null) {
			node('hr', '', menu);
			group = menu;
			continue;
		}
		if (typeof entry === 'string') {
			group = node('div', '', menu);
			group.setAttribute('role', 'group');
			group.setAttribute('aria-label', entry);
			node('small', entry, group).setAttribute('aria-hidden', 'true');
			continue;
		}
		const [title, action, { checked, detail, production } = {}] = entry;
		const item = button(group, '', () => {
			closeMenu(true);
			action();
		});
		item.setAttribute('role', checked === undefined ? 'menuitem' : 'menuitemradio');
		if (checked !== undefined) {
			item.setAttribute('aria-checked', checked);
			node('span', checked ? '✓' : '', item).className = 'mark';
			item.firstChild.setAttribute('aria-hidden', 'true');
		}
		node('span', title, item).className = 'label';
		if (production) node('span', 'Production', item).className = 'badge';
		if (detail) node('small', detail, item);
	}
	menu.hidden = false;
	anchor.setAttribute('aria-expanded', 'true');
	const box = anchor.getBoundingClientRect();
	menu.style.left = Math.max(4, Math.min(start ? box.left : box.right - menu.offsetWidth, innerWidth - menu.offsetWidth - 4)) + 'px';
	menu.style.top = (box.bottom + menu.offsetHeight + 4 > innerHeight && box.top > menu.offsetHeight ? box.top - menu.offsetHeight : box.bottom + 2) + 'px';
	(menu.querySelector('[aria-checked=true]') ?? menu.querySelector('button')).focus();
}

function connectionRow(profile, list, open) {
	const row = node('li', '', list);
	const connect = button(row, '', () => open ? switchTo(profile.id) : request('connect', { id: profile.id }));
	connect.className = 'connection' + (open ? ' live' : '');
	const identity = node('span', '', connect);
	identity.className = 'identity';
	node('strong', profile.name, identity);
	node('small', [labels[profile.engine], profile.location].filter(Boolean).join(' · '), identity);
	icon(connect, engineIcons[profile.engine] ?? 'db');
	if (profile.production) node('span', 'Production', connect).className = 'badge';
	const more = button(row, '', () => openMenu(more, open ? [
		['Disconnect', () => post('disconnect', { session: profile.id })],
	] : [
		['Rename…', () => request('rename', { id: profile.id })],
		...['sqlite', 'files'].includes(profile.engine) ? [] : [[profile.remember ? 'Forget Password' : 'Remember Password', () => request('remember', { id: profile.id })]],
		[profile.production ? 'Remove Production Mark' : 'Mark as Production', () => request('production', { id: profile.id })],
		['Forget…', () => request('forget', { id: profile.id })],
	]));
	more.className = 'icon more' + (open ? ' live' : '');
	more.title = 'More';
	more.setAttribute('aria-label', 'More actions for ' + profile.name);
	more.setAttribute('aria-haspopup', 'menu');
	more.setAttribute('aria-expanded', 'false');
	icon(more, 'more');
}

// Keeps the sessions the host still has, and redraws the lists. A half-filled form stays.
function setRoster({ sessions = roster.sessions, saved = roster.saved }) {
	roster = { sessions, saved };
	const ids = new Set(sessions.map(session => session.id));
	for (const map of [states, inbox]) for (const id of map.keys()) if (!ids.has(id)) map.delete(id);
	for (const [section, list, entries, open] of [['open', 'sessions', sessions, true], ['saved', 'profiles', saved, false]]) {
		$(section).hidden = !entries.length;
		$(list).replaceChildren();
		for (const entry of entries) connectionRow(entry, $(list), open);
	}
}

function openSwitcher() {
	const { sessions, saved } = roster;
	const connect = profile => {
		notice('');
		$('connecting').textContent = 'Connecting to ' + profile.name + '…';
		api.postMessage({ type: 'connect', id: profile.id });
	};
	openMenu($('switcher'), [
		'Connected',
		...sessions.map(s => [s.name, () => switchTo(s.id), { checked: s.id === current, detail: labels[s.engine], production: s.production }]),
		...saved.length ? [null, 'Saved', ...saved.map(p => [p.name, () => connect(p), { detail: labels[p.engine], production: p.production }])] : [],
		null,
		['New Connection…', () => api.postMessage({ type: 'home', form: true })],
		['All Connections', () => api.postMessage({ type: 'home' })],
		['Disconnect', () => post('disconnect')],
	], { start: true });
}

function showForm(open) {
	const saved = !$('saved').hidden || !$('open').hidden;
	$('form').hidden = !open;
	$('new').hidden = !saved || open;
	$('new').setAttribute('aria-expanded', open);
	$('empty').hidden = saved;
	$('cancelForm').hidden = !saved;
}

function fresh() {
	lastPreview = draftKey = selectedMode = index = lastQuery = structure = undefined;
	drafts = new Map();
	revisions = new Map();
	replaced = new Map();
	items = [];
	inspecting = false;
	$('query').value = $('search').value = $('title').textContent = '';
	$('objects').replaceChildren();
	$('paint').replaceChildren();
}

// Leaves the current session on screen for later.
function stash() {
	if (!current) return;
	states.set(current, {
		crm, draftKey, lastPreview, engine, items, index, busy, selectedMode, drafts, revisions, replaced, production,
		result, stats, lastQuery, failure, sort, order, cards, structure, objectView, inspecting, shownMessage,
		title: $('title').textContent, query: $('query').value, search: $('search').value, filter: $('filter').value,
		fold: $('layout').classList.contains('fold'), scroll: [$('objects').scrollTop, ...result ? [$('grid').scrollTop, $('grid').scrollLeft] : resultsAt],
	});
	current = undefined;
}

function showWork() {
	$('home').hidden = true;
	$('secret').value = '';
	$('work').hidden = false;
	$('engine').textContent = labels[engine];
	$('production').hidden = !production;
	$('readonly').hidden = engine !== 'files';
	$('switcher').setAttribute('aria-label', 'Connection ' + $('title').textContent + ', ' + labels[engine] + '. Switch connection');
}

function modeOptions() {
	$('mode').replaceChildren();
	const modes = engine === 'ozma' ? { funql: 'FunQL', sql: 'SQL · Read Only', javascript: 'JavaScript · Check', view: 'View Arguments' }
		: engine === 'mongodb' ? { filter: 'JSON Filter' } : { sql: 'SQL' };
	for (const [key, label] of Object.entries(modes)) node('option', label, $('mode')).value = key;
}

function restore(id) {
	const state = states.get(id);
	states.delete(id);
	closeMenu();
	clearResults('');
	fresh();
	current = id;
	({ crm, draftKey, lastPreview, engine, items, index, drafts, revisions, replaced, production,
		lastQuery, structure, objectView, inspecting } = state);
	$('title').textContent = state.title;
	$('search').value = state.search;
	$('layout').classList.toggle('fold', state.fold);
	showWork();
	modeOptions();
	changeMode(state.selectedMode, state.query);
	renderTree();
	const { result: kept, stats: timing, failure: hint, sort: by, cards: asCards } = state;
	if (kept) {
		result = kept;
		stats = timing;
		if (kept.columns.length) grid.show(kept);
		$('filter').value = state.filter;
		cards = asCards;
		if (by || state.filter) {
			sort = by;
			order = grid.arrange({ sort, filter: state.filter });
		}
		if (cards) renderCards();
	}
	failure = hint;
	message(...state.shownMessage);
	if (structure) renderStructure();
	setBusy(state.busy);
	updateToolbar();
	$('objects').scrollTop = state.scroll[0];
	$('grid').scrollTop = state.scroll[1];
	$('grid').scrollLeft = state.scroll[2];
	for (const data of inbox.get(id) ?? []) receive(data);
	inbox.delete(id);
}

function switchTo(id) {
	if (id === current) return;
	$('connecting').textContent = '';
	notice('');
	stash();
	if (!states.has(id)) return post('switch', { session: id });
	restore(id);
	post('switch', { cached: true });
}

function showHome(data) {
	stash();
	$('work').hidden = true;
	$('home').hidden = false;
	$('form').reset();
	$('remember').checked = project;
	fresh();
	clearResults();
	setRoster({ sessions: data.sessions ?? [], saved: data.profiles });
	showForm(!(data.profiles.length || data.sessions?.length) || !!data.engine || !!data.form);
	choose(engines.includes(data.engine) ? data.engine : engines[0]);
	setBusy(!!data.connecting);
	if (data.form) $('name').focus();
}

function renderTree() {
	const nav = $('objects');
	nav.replaceChildren();
	const groups = new Map();
	const search = $('search').value.toLowerCase();
	items.forEach(({ name, schema, kind }, n) => {
		if (![schema,name,kind].join(' ').toLowerCase().includes(search)) return;
		const label = [schema, kind === 'Entity' ? 'Entities' : kind === 'View' && engine === 'ozma' ? 'UserViews' : kind + 's'].filter(Boolean).join(' · ');
		if (!groups.has(label)) groups.set(label, []);
		groups.get(label).push(n);
	});
	if (!groups.size) node('p', search ? 'No matches' : 'No objects found', nav);
	for (const [label, ids] of groups) {
		const group = node('details', '', nav);
		group.open = true;
		node('summary', label + ' (' + ids.length + ')', group);
		for (const n of ids) {
			const item = items[n];
			const el = button(group, '', () => openObject(n));
			el.dataset.index = n;
			el.title = item.name;
			el.setAttribute('aria-pressed', n === index);
			icon(el, ['Entity','Table','View'].includes(item.kind) ? 'table' : 'code', 'object');
			node('span', item.name, el);
		}
	}
}

function openObject(n, tab = 'data') {
	if (busy) return;
	const item = items[n];
	index = n;
	objectView = tab;
	structure = undefined;
	for (const other of $('objects').querySelectorAll('button')) other.setAttribute('aria-pressed', Number(other.dataset.index) === n);
	if (narrow.matches) $('layout').classList.add('fold');
	clearResults();
	const code = ['Action', 'Trigger', 'Module'].includes(item.kind);
	if (engine === 'ozma') changeMode(code ? 'javascript' : item.kind === 'View' ? 'view' : 'funql');
	else changeMode(selectedMode);
	if (tab === 'structure') return showTab('structure');
	if (code && revisions.has(draftKey)) return;
	lastQuery = '';
	request(code ? 'source' : 'preview', { index });
}

function hasStructure() {
	const item = items?.[index];
	return !!item && ['Table', 'View', 'Entity', 'Collection'].includes(item.kind) && !(engine === 'ozma' && item.kind === 'View');
}

function objectName() {
	const item = items?.[index];
	return item ? [item.schema, item.name].filter(Boolean).join('.') : '';
}

function objectKey(mode) {
	const item = items[index];
	return JSON.stringify([mode, item?.kind, item?.id, item?.schema, item?.name]);
}

function changeMode(mode, text) {
	if (selectedMode && ($('query').value || drafts.has(draftKey))) drafts.set(draftKey, $('query').value);
	const scoped = ['javascript','view','filter'].includes(mode) || (mode === 'funql' && items[index]?.kind === 'View');
	draftKey = scoped ? objectKey(mode) : mode;
	selectedMode = $('mode').value = mode;
	$('restore').hidden = !replaced.has(draftKey);
	$('query').value = text ?? drafts.get(draftKey) ?? (['filter','view'].includes(mode) ? '{}' : '');
	$('query').placeholder = { filter: '{}', view: '{"id": 1}', sql: 'select 1', funql: 'select id from public.entities', javascript: 'export default async function () {\n\n}' }[mode];
	$('run').textContent = (mode === 'javascript' ? 'Check' : '▶ Run') + (/Mac/.test(navigator.platform) ? '  ⌘↵' : '  Ctrl+↵');
	$('validate').hidden = mode !== 'funql';
	const view = engine === 'ozma' && items[index]?.kind === 'View';
	$('crm').hidden = !crm || !view || !['view','funql'].includes(mode);
	const script = engine === 'ozma' && ['Action','Trigger','Module'].includes(items[index]?.kind);
	const editing = view && mode === 'funql' || script && mode === 'javascript';
	$('source').hidden = !view && !editing;
	$('source').textContent = editing && revisions.has(draftKey) ? 'Reload Source' : 'Edit Source';
	$('publish').hidden = !revisions.has(draftKey) || !editing;
	paint();
	$('context').textContent = objectName() || (mode === 'filter' ? 'Choose a collection' : 'Up to 250 rows');
	updateToolbar();
}

const grid = createGrid($('grid'), {
	onSort(next) {
		sort = next;
		arrange();
	},
	onSelect: inspect,
	onOpen() {
		inspecting = true;
		updateInspector();
		grid.reveal();
	},
	onCopy: copy,
});

let cell;

function inspect(next) {
	cell = next;
	updateInspector();
}

function updateInspector() {
	const open = inspecting && !!result?.rows.length && !cards;
	$('inspector').hidden = !open || objectView !== 'data';
	$('inspect').setAttribute('aria-pressed', inspecting);
	if (!open) return;
	$('column').textContent = cell ? cell.column : 'No cell selected';
	$('columnType').textContent = cell ? [cell.type, 'row ' + cell.row].filter(Boolean).join(' · ') : '';
	$('value').textContent = cell ? logic.pretty(cell.value) : 'Select a cell to see its full value.';
	$('value').className = cell?.value === null ? 'null' : '';
	$('copyValue').hidden = !cell;
}

function copy(text) {
	post('copy', { text });
}

function message(text, detail, ask) {
	shownMessage = [text, detail, ask];
	const box = $('message');
	box.replaceChildren();
	if (!text) return;
	node('p', text, box);
	if (detail) node('p', detail, box).className = 'error';
	if (ask && askable) button(box, 'Ask Agent', ask).className = 'secondary';
}

function clearResults(text = 'Choose an object or run a query.') {
	result = stats = failure = sort = order = undefined;
	cards = false;
	closeMenu();
	grid.clear();
	$('cards').replaceChildren();
	$('cards').hidden = true;
	$('filter').value = '';
	message(text);
	updateToolbar();
}

function updateStats() {
	if (!result) return $('stats').textContent = busy ? 'Working…' : '';
	const { columns, rows, clipped, affected } = result;
	const shown = order?.length ?? rows.length;
	$('stats').textContent = [stats.preview && 'Preview',
		columns.length ? (shown < rows.length ? shown + ' of ' + rows.length : rows.length) + ' rows' : affected != null && affected + ' affected',
		clipped && 'Truncated', sort && 'Sorted locally', stats.elapsed + ' ms'].filter(Boolean).join(' · ');
	$('stats').title = $('stats').textContent + (sort || $('filter').value ? '. Sorting and filtering cover the loaded rows only.' : '');
}

function updateToolbar() {
	const tabs = hasStructure();
	if (!tabs && objectView === 'structure') objectView = 'data';
	const data = objectView === 'data';
	const rows = data && !!result?.rows.length;
	$('tabs').hidden = !tabs;
	$('resultsTitle').hidden = tabs;
	for (const [id, name] of [['tabData', 'data'], ['tabStructure', 'structure']]) {
		$(id).setAttribute('aria-selected', objectView === name);
		$(id).tabIndex = objectView === name ? 0 : -1;
	}
	$('dataPane').hidden = !data;
	$('structurePane').hidden = data;
	if (tabs) {
		$('dataPane').setAttribute('role', 'tabpanel');
		$('dataPane').setAttribute('aria-labelledby', 'tabData');
	} else {
		$('dataPane').removeAttribute('role');
		$('dataPane').removeAttribute('aria-labelledby');
	}
	$('stats').hidden = !data;
	$('filter').hidden = !rows;
	$('inspect').hidden = !rows || cards;
	$('copy').hidden = !rows;
	$('presentation').hidden = !rows || engine !== 'ozma';
	$('presentation').textContent = cards ? 'Table' : 'Form';
	$('ask').hidden = !askable || !(data ? result : structure?.columns);
	$('grid').hidden = cards;
	$('cards').hidden = !cards;
	updateStats();
	updateInspector();
}

function arrange() {
	order = grid.arrange({ sort, filter: $('filter').value });
	message(order.length ? '' : 'No loaded row matches the filter. Change or clear it.');
	if (cards) renderCards();
	updateStats();
}

function renderCards() {
	const box = $('cards');
	box.replaceChildren();
	const rows = order ?? result.rows.map((_, i) => i);
	const more = from => {
		for (const i of rows.slice(from, from + 20)) {
			const fields = node('dl', '', box);
			result.columns.forEach((column, c) => {
				node('dt', column, fields);
				node('dd', result.rows[i][c] ?? 'NULL', fields);
			});
		}
		if (rows.length <= from + 20) return;
		const next = button(box, 'Show More', () => {
			next.remove();
			more(from + 20);
		});
	};
	more(0);
}

function results(data) {
	const { elapsed, preview, text } = data;
	clearResults('');
	result = data.result;
	stats = { elapsed, preview };
	lastQuery = text ?? '';
	if (preview && (!$('query').value.trim() || $('query').value === lastPreview)) {
		$('query').value = lastPreview = text;
		paint();
	}
	const { columns, rows } = result;
	if (!columns.length) message('Statement completed.');
	else {
		grid.show(result);
		if (!rows.length) message('The query returned no rows.');
	}
	cards = engine === 'ozma' && !!result.form && !!rows.length;
	if (cards) renderCards();
	updateToolbar();
}

function ask(kind) {
	post('ask', { text: logic.askDraft({ kind, object: objectName(), query: lastQuery, hint: failure }) });
}

function showError(error, hint) {
	clearResults('');
	// Only the hint may reach an AI provider; the full text stays on screen.
	failure = hint || 'The request failed.';
	message('The request failed. Check the query and run it again.', error, () => ask('error'));
}

function renderStructure() {
	const pane = $('structurePane');
	pane.replaceChildren();
	if (!structure) return node('p', 'Loading structure…', pane);
	if (structure.error) return node('p', structure.error + ' Select the Structure tab to try again.', pane);
	if (!structure.columns.length) return node('p', 'No columns found. Refresh the catalog and try again.', pane);
	const table = node('table', '', pane);
	table.setAttribute('aria-label', 'Columns of ' + objectName());
	const head = table.createTHead().insertRow();
	for (const label of ['Column', 'Type', 'Nullable', 'Key', 'References']) node('th', label, head).scope = 'col';
	const body = table.createTBody();
	for (const column of structure.columns) {
		const row = body.insertRow();
		node('td', column.name, row);
		node('td', column.type ?? '', row);
		node('td', column.nullable === undefined ? '' : column.nullable ? 'Yes' : 'No', row).className = 'muted';
		node('td', column.key ? 'Primary' : '', row);
		const target = column.references ? logic.findReference(items, column.references) : -1;
		const reference = node('td', target < 0 ? column.references ?? '' : '', row);
		if (target >= 0) button(reference, column.references, () => openObject(target, 'structure')).className = 'link';
	}
}

function showTab(name) {
	objectView = name;
	closeMenu();
	if (name === 'structure') {
		if (!structure || structure.error) {
			structure = undefined;
			post('describe', { index });
		}
		renderStructure();
	} else if (!result && !failure && !busy && ['Table', 'View', 'Entity', 'Collection'].includes(items[index]?.kind)) {
		lastQuery = '';
		request('preview', { index });
	}
	updateToolbar();
}

function replaceSource(text, revision) {
	if ($('query').value && $('query').value !== text) {
		replaced.set(draftKey, { text: $('query').value, revision: revisions.get(draftKey) });
	}
	if (typeof revision === 'string') revisions.set(draftKey, revision);
	else revisions.delete(draftKey);
	changeMode(selectedMode, text);
}

function applyDraft(draft) {
	if (!draft) return;
	$('layout').classList.toggle('fold', narrow.matches);
	index = draft.index >= 0 ? draft.index : undefined;
	renderTree();
	changeMode(draft.mode);
	if (draft.mode === 'funql' && items[index]?.kind === 'View' && typeof draft.argumentsText === 'string') {
		const key = objectKey('view');
		if (drafts.has(key) && drafts.get(key) !== draft.argumentsText) {
			replaced.set(key, { text: drafts.get(key) });
		}
		drafts.set(key, draft.argumentsText);
	}
	replaceSource(draft.text, draft.revision);
	objectView = 'data';
	clearResults('Review the editor selection before running it.');
	$('query').focus();
}

function receive(data) {
	// These leave a pending request alone.
	if (data.type === 'design') { document.body.dataset.isleDesign = data.design; return; }
	if (data.type === 'askable') { askable = true; updateToolbar(); return; }
	if (data.type === 'sessions') {
		$('connecting').textContent = '';
		setRoster(data);
		if (data.notice) notice(data.notice);
		return;
	}
	if (data.type === 'connectError') {
		$('connecting').textContent = '';
		notice(data.error);
		if ($('work').hidden) setBusy(false);
		return;
	}
	if (data.type === 'show') return switchTo(data.session);
	if (data.type === 'catalog' && data.show) {
		stash();
		states.delete(data.session);
		fresh();
		current = data.session;
		$('connecting').textContent = '';
		notice('');
	} else if (data.session && data.session !== current) {
		// For a session that is not on screen: kept until it is.
		if (!inbox.has(data.session)) inbox.set(data.session, []);
		inbox.get(data.session).push(data);
		return;
	}
	if (data.type === 'copied') { $('stats').textContent = 'Copied'; return; }
	if (data.type === 'structure') {
		if (data.index !== index) return;
		structure = data;
		renderStructure();
		updateToolbar();
		return;
	}
	setBusy(false);
	const inWork = !$('work').hidden && data.type === 'error';
	notice(inWork ? '' : data.error);
	if (inWork) {
		objectView = 'data';
		showError(data.error, data.hint);
	}
	if (data.type === 'cancelled' && !$('work').hidden) clearResults('Cancelled. Nothing was run.');
	if (data.type === 'home') showHome(data);
	if (data.type === 'catalog') {
		engine = data.engine;
		crm = data.crm;
		items = data.items;
		index = undefined;
		production = data.production;
		structure = undefined;
		objectView = 'data';
		$('title').textContent = data.name;
		showWork();
		if (data.sessions) setRoster(data);
		if (data.initial) {
			selectedMode = undefined;
			$('layout').classList.remove('fold');
			$('search').value = '';
			modeOptions();
		}
		changeMode($('mode').value);
		renderTree();
		clearResults(items.length ? undefined : 'This database has no objects yet. Run a query to create one, then refresh the catalog.');
		applyDraft(data.draft);
		if (data.busy) setBusy(true);
		for (const queued of inbox.get(current) ?? []) receive(queued);
		inbox.delete(current);
	}
	if (data.type === 'published') {
		revisions.set(draftKey, data.revision);
		if (items[index].kind === 'View') changeMode('view');
		clearResults('Published ' + items[index].name + '.');
	}
	if (data.type === 'source') {
		index = data.index;
		changeMode(items[index].kind === 'View' ? 'funql' : 'javascript');
		replaceSource(data.text, data.revision);
		clearResults('Source loaded. Changes stay local.');
	}
	if (data.type === 'draft') applyDraft(data.draft);
	if (data.type === 'opening') setBusy(true);
	if (data.type === 'result') results(data);
}

window.addEventListener('message', ({ data }) => receive(data));

function run(mode) {
	const query = $('query');
	const text = query.value.slice(query.selectionStart, query.selectionEnd) || query.value;
	if (!text.trim()) return notice('Enter a query first.');
	if (busy) return;
	objectView = 'data';
	clearResults('Working…');
	lastQuery = text;
	const argumentsText = items[index]?.kind === 'View' ? drafts.get(objectKey('view')) : undefined;
	request('query', { index, mode, text, argumentsText });
}
$('mode').onchange = () => changeMode($('mode').value);
$('search').oninput = renderTree;
$('toggle').onclick = () => $('layout').classList.toggle('fold');
$('disconnect').onclick = () => post('disconnect');
$('switcher').onclick = openSwitcher;
$('refresh').onclick = () => request('catalog');
function sendDraft(type) {
	const argumentsText = items[index]?.kind === 'View'
		? selectedMode === 'view' ? $('query').value : drafts.get(objectKey('view'))
		: undefined;
	post(type, { index, mode: selectedMode, text: $('query').value, revision: revisions.get(draftKey), argumentsText });
}
$('editor').onclick = () => sendDraft('editor');
$('crm').onclick = () => sendDraft('crm');
$('source').onclick = () => {
	if (items[index].kind === 'View' && selectedMode !== 'funql') {
		changeMode('funql');
		if (revisions.has(draftKey)) return;
	}
	request('source', { index });
};
$('restore').onclick = () => {
	const previous = replaced.get(draftKey);
	if (!previous) return;
	replaceSource(previous.text, previous.revision);
	replaced.delete(draftKey);
	$('restore').hidden = true;
};
$('publish').onclick = () => request('publish', { index, text: $('query').value, revision: revisions.get(draftKey) });
$('run').onclick = () => run(selectedMode);
$('validate').onclick = () => run('validate');
$('new').onclick = () => {
	showForm($('form').hidden);
	if (!$('form').hidden) $('name').focus();
};
$('cancelForm').onclick = () => {
	showForm(false);
	$('new').focus();
};
$('filter').oninput = () => arrange();
$('inspect').onclick = () => {
	inspecting = !inspecting;
	updateInspector();
	grid.reveal();
};
$('closeInspector').onclick = () => {
	inspecting = false;
	updateInspector();
	$('grid').focus();
};
$('copyValue').onclick = () => cell && copy(cell.value ?? 'NULL');
$('presentation').onclick = () => {
	cards = !cards;
	if (cards) renderCards();
	updateToolbar();
};
$('copy').onclick = () => {
	const { columns, types, rows } = result;
	const shown = () => (order ?? rows.map((_, i) => i)).map(i => rows[i]);
	openMenu($('copy'), [
		['Copy as CSV', () => copy(logic.toCsv(columns, shown()))],
		['Copy as Markdown', () => copy(logic.toMarkdown(columns, shown()))],
		['Copy as JSON', () => copy(logic.toJson(columns, types, shown()))],
	]);
};
$('ask').onclick = () => ask(objectView === 'structure' ? 'structure' : 'result');
$('tabData').onclick = () => showTab('data');
$('tabStructure').onclick = () => showTab('structure');
$('tabs').onkeydown = event => {
	if (!['ArrowLeft', 'ArrowRight'].includes(event.key)) return;
	const name = objectView === 'data' ? 'structure' : 'data';
	showTab(name);
	$(name === 'data' ? 'tabData' : 'tabStructure').focus();
};
$('menu').onkeydown = event => {
	const entries = [...$('menu').querySelectorAll('button')];
	const at = entries.indexOf(document.activeElement);
	const next = { ArrowDown: (at + 1) % entries.length, ArrowUp: (at + entries.length - 1) % entries.length,
		Home: 0, End: entries.length - 1 }[event.key];
	if (next !== undefined) {
		event.preventDefault();
		entries[next].focus();
	} else if (event.key === 'Tab') closeMenu();
};
document.addEventListener('pointerdown', event => {
	if (!$('menu').hidden && !$('menu').contains(event.target) && !menuAnchor.contains(event.target)) closeMenu();
});
document.addEventListener('keydown', event => {
	if (event.key !== 'Escape') return;
	if (!$('menu').hidden) closeMenu(true);
	else if (!$('inspector').hidden) $('closeInspector').click();
});
$('query').onkeydown = event => {
	if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
		event.preventDefault();
		run(selectedMode);
	}
};
function syncScroll() {
	$('paint').scrollTop = $('query').scrollTop;
	$('paint').scrollLeft = $('query').scrollLeft;
}

function paint() {
	const layer = $('paint'), input = $('query');
	const text = input.value;
	layer.replaceChildren();
	const plain = text.length > 250000;
	$('codeArea').classList.toggle('plain', plain);
	if (plain) return;
	const fragment = document.createDocumentFragment();
	let pos = 0;
	for (const token of ozmaTokens.scan(text, items, selectedMode)) {
		fragment.append(text.slice(pos, token.start));
		pos = token.start + token.length;
		node('span', text.slice(token.start, pos), fragment).className = token.type;
	}
	fragment.append(text.slice(pos) + '\n');
	layer.append(fragment);
	syncScroll();
}

$('query').oninput = paint;
$('query').onscroll = syncScroll;
api.postMessage({ type: 'ready' });
