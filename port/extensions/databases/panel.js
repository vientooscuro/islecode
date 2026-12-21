'use strict';

const api = acquireVsCodeApi();
const $ = id => document.getElementById(id);
const labels = { postgres: 'PostgreSQL', mysql: 'MySQL', mariadb: 'MariaDB', mongodb: 'MongoDB', sqlite: 'SQLite', ozma: 'OzmaCRM / DB' };
const ports = { postgres: 5432, mysql: 3306, mariadb: 3306, mongodb: 27017 };
const revisions = new Map();
const replaced = new Map();
const narrow = matchMedia('(max-width:540px)');
let crm, draftKey, lastPreview, engine, items, index, busy, selectedMode, drafts = new Map();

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
	svg.classList.add(style);
	svg.append(use);
	parent.prepend(svg);
}

function notice(text) {
	$('notice').hidden = !text;
	$('notice').textContent = text || '';
}

function setBusy(value) {
	busy = value;
	for (const el of document.querySelectorAll('button:not(#disconnect,#toggle,#close),select,#form input')) el.disabled = value;
	$('query').readOnly = value;
	$('disconnect').textContent = value ? 'Stop & Disconnect' : 'Disconnect';
	$('connect').textContent = value ? 'Connecting…' : engine === 'sqlite' ? 'Choose File…' : 'Connect';
	if (!$('work').hidden) $('stats').textContent = value ? 'Working…' : '';
}

function request(type, extra = {}) {
	if (busy) return;
	notice('');
	setBusy(true);
	api.postMessage({ type, ...extra });
}

function choose(key) {
	engine = key;
	const ozma = key === 'ozma', file = key === 'sqlite';
	for (const el of $('engines').children) el.setAttribute('aria-pressed', el.dataset.engine === key);
	for (const field of ['host', 'port', 'database', 'user', 'auth', 'tls']) {
		const hide = file || (ozma && ['port','tls'].includes(field)) || (field === 'auth' && key !== 'mongodb');
		$(field + 'Field').hidden = hide;
	}
	$('host').required = !file;
	$('port').required = !file && !ozma;
	$('port').value = ports[key] || '';
	$('hostField').classList.toggle('wide', ozma);
	$('hostLabel').textContent = ozma ? 'Instance or API URL' : 'Host';
	$('host').value = ozma ? '' : 'localhost';
	$('databaseLabel').textContent = ozma ? 'OAuth Token URL' : 'Database';
	$('database').placeholder = ozma ? 'Default Ozma account server' : '';
	$('userLabel').textContent = ozma ? 'Client ID' : 'User';
	$('user').placeholder = ozma ? 'Optional' : '';
	$('user').value = $('database').value = '';
	$('hint').textContent = file ? 'Choose a local SQLite file. Queries can modify this file.'
		: ozma ? 'Enter an OzmaCRM instance name or OzmaDB API URL. Supply a client ID for OAuth, or enter a bearer token at the next prompt. Leave the token blank for anonymous access.'
		: 'Passwords stay in this session. ' + (key === 'mongodb' ? 'Use Extended JSON to filter documents.' : 'SQL statements run directly on this database.');
	setBusy(false);
}

for (const key of engines) {
	const el = button($('engines'), labels[key], () => choose(key));
	el.dataset.engine = key;
	icon(el, key === 'ozma' ? 'code' : 'db', key);
}

$('form').onsubmit = event => {
	event.preventDefault();
	const profile = { engine, tls: $('tls').checked };
	for (const key of ['host','port','database','user','name','authSource']) profile[key] = $(key).value;
	request('connect', { profile, save: $('save').checked });
};

function showHome(data) {
	$('work').hidden = true;
	$('home').hidden = false;
	$('form').reset();
	$('profiles').replaceChildren();
	$('saved').hidden = !data.profiles.length;
	for (const profile of data.profiles) {
		const row = node('div', '', $('profiles'));
		button(row, profile.name, () => request('connect', { id: profile.id }));
		node('small', labels[profile.engine], row);
		button(row, 'Forget', () => request('forget', { id: profile.id }));
	}
	lastPreview = undefined;
	drafts.clear();
	revisions.clear();
	replaced.clear();
	items = [];
	$('objects').replaceChildren();
	$('paint').replaceChildren();
	$('query').value = $('value').textContent = $('title').textContent = '';
	clearGrid();
	choose(engines.includes(data.engine) ? data.engine : engines[0]);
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
			const el = button(group, '', () => {
				if (busy) return;
				index = n;
				for (const other of nav.querySelectorAll('button')) other.setAttribute('aria-pressed', other === el);
				if (narrow.matches) $('layout').classList.add('fold');
				clearGrid();
				const code = ['Action', 'Trigger', 'Module'].includes(item.kind);
				if (engine === 'ozma') changeMode(code ? 'javascript' : item.kind === 'View' ? 'view' : 'funql');
				else changeMode(selectedMode);
				if (code && revisions.has(draftKey)) return;
				request(code ? 'source' : 'preview', { index });
			});
			el.title = item.name;
			el.setAttribute('aria-pressed', n === index);
			icon(el, ['Entity','Table','View'].includes(item.kind) ? 'table' : 'code', 'object');
			node('span', item.name, el);
		}
	}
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
	$('context').textContent = items[index] ? [items[index].schema, items[index].name].filter(Boolean).join('.') :
		mode === 'filter' ? 'Choose a collection' : 'Up to 250 rows';
}

function clearGrid(message = 'Choose an object or run a query.') {
	$('grid').replaceChildren();
	node('p', message, $('grid'));
	$('presentation').hidden = true;
	$('presentation').onclick = null;
	$('copy').hidden = true;
	$('copy').onclick = null;
	$('stats').textContent = '';
}

function results({ result, elapsed, preview, text }) {
	const { columns, rows, clipped, affected } = result;
	clearGrid(columns.length ? 'No rows' : 'Statement completed.');
	$('stats').textContent = [preview && 'Preview', columns.length ? rows.length + ' rows' : affected != null && affected + ' affected',
		clipped && 'Truncated', elapsed + ' ms'].filter(Boolean).join(' · ');
	if (preview && (!$('query').value.trim() || $('query').value === lastPreview)) {
		$('query').value = lastPreview = text;
		paint();
	}
	if (!columns.length || !rows.length) return;
	const grid = $('grid');
	grid.replaceChildren();
	const table = node('table', '', grid);
	const head = table.createTHead().insertRow();
	for (const label of ['#', ...columns]) node('th', label, head);
	const body = table.createTBody();
	rows.forEach((row, n) => {
		const tr = body.insertRow();
		node('td', n + 1, tr);
		row.forEach((value, i) => {
			const cell = node('td', value === null ? 'NULL' : value === '' ? '""' : value, tr);
			if (value === null) cell.className = 'null';
			cell.onclick = () => {
				$('column').textContent = columns[i];
				let full = value ?? 'NULL';
				if (/^[{[]/.test(full)) {
					try { full = JSON.stringify(JSON.parse(full), null, 2); } catch {}
				}
				$('value').textContent = full;
				$('detail').showModal();
			};
		});
	});
	if (engine === 'ozma') {
		const toggle = $('presentation');
		toggle.hidden = false;
		toggle.textContent = 'Form';
		toggle.onclick = () => {
			if (grid.firstChild === table) {
				const cards = document.createDocumentFragment();
				for (const row of rows) {
					const fields = node('dl', '', cards);
					columns.forEach((column, i) => {
						node('dt', column, fields);
						node('dd', row[i] ?? 'NULL', fields);
					});
				}
				grid.replaceChildren(cards);
				toggle.textContent = 'Table';
			} else {
				grid.replaceChildren(table);
				toggle.textContent = 'Form';
			}
		};
		if (result.form) toggle.onclick();
	}
	$('copy').hidden = false;
	$('copy').textContent = 'Copy JSON';
	$('copy').onclick = () => api.postMessage({ type: 'copy', text: JSON.stringify({ columns, rows }) });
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
	clearGrid('Review the editor selection before running it.');
	$('query').focus();
}

window.addEventListener('message', ({ data }) => {
	if (data.type === 'design') { document.body.dataset.isleDesign = data.design; return; }
	if (data.type === 'copied') { $('copy').textContent = 'Copied'; return; }
	setBusy(false);
	notice(data.error);
	if (data.type === 'error' && !$('work').hidden) clearGrid('Request failed.');
	if (data.type === 'home') showHome(data);
	if (data.type === 'catalog') {
		engine = data.engine;
		crm = data.crm;
		items = data.items;
		index = undefined;
		$('home').hidden = true;
		$('work').hidden = false;
		$('title').textContent = data.name;
		$('engine').textContent = labels[engine];
		if (data.initial) {
			selectedMode = undefined;
			$('layout').classList.remove('fold');
			$('search').value = '';
			$('mode').replaceChildren();
			const modes = engine === 'ozma' ? { funql: 'FunQL', sql: 'SQL · Read Only', javascript: 'JavaScript · Check', view: 'View Arguments' }
				: engine === 'mongodb' ? { filter: 'JSON Filter' } : { sql: 'SQL' };
			for (const [key,label] of Object.entries(modes)) node('option', label, $('mode')).value = key;
		}
		changeMode($('mode').value);
		renderTree();
		clearGrid();
		applyDraft(data.draft);
	}
	if (data.type === 'published') {
		revisions.set(draftKey, data.revision);
		if (items[index].kind === 'View') changeMode('view');
		clearGrid('Published ' + items[index].name + '.');
	}
	if (data.type === 'source') {
		index = data.index;
		changeMode(items[index].kind === 'View' ? 'funql' : 'javascript');
		replaceSource(data.text, data.revision);
		clearGrid('Source loaded. Changes stay local.');
	}
	if (data.type === 'draft') applyDraft(data.draft);
	if (data.type === 'result') results(data);
});

function run(mode) {
	const query = $('query');
	const text = query.value.slice(query.selectionStart, query.selectionEnd) || query.value;
	if (!text.trim()) return notice('Enter a query first.');
	if (busy) return;
	clearGrid('Working…');
	const argumentsText = items[index]?.kind === 'View' ? drafts.get(objectKey('view')) : undefined;
	request('query', { index, mode, text, argumentsText });
}
$('mode').onchange = () => changeMode($('mode').value);
$('search').oninput = renderTree;
$('toggle').onclick = () => $('layout').classList.toggle('fold');
$('disconnect').onclick = () => api.postMessage({ type: 'disconnect' });
$('refresh').onclick = () => request('catalog');
function sendDraft(type) {
	const argumentsText = items[index]?.kind === 'View'
		? selectedMode === 'view' ? $('query').value : drafts.get(objectKey('view'))
		: undefined;
	api.postMessage({ type, index, mode: selectedMode, text: $('query').value, revision: revisions.get(draftKey), argumentsText });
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
$('close').onclick = () => $('detail').close();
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
