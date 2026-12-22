'use strict';

const api = acquireVsCodeApi();
const $ = id => document.getElementById(id);
const logic = gridLogic;
let about = {}, result, text = '', failure, structure, view = 'data', busy = true, sort, order, inspecting = false, cell;

function node(tag, content, parent) {
	const el = document.createElement(tag);
	el.textContent = content;
	parent.append(el);
	return el;
}

const post = (type, extra) => api.postMessage({ type, ...extra });

function message(first, detail, action) {
	const box = $('message');
	box.replaceChildren();
	if (!first) return;
	node('p', first, box);
	if (detail) node('p', detail, box).className = 'error';
	if (action) {
		const button = node('button', action[0], box);
		button.type = 'button';
		button.className = 'secondary';
		button.onclick = action[1];
	}
}

const grid = createGrid($('grid'), {
	onSort(next) { sort = next; arrange(); },
	onSelect(next) { cell = next; inspector(); },
	onOpen() { inspecting = true; inspector(); grid.reveal(); },
	onCopy: copied => post('copy', { text: copied }),
});

function arrange() {
	order = grid.arrange({ sort, filter: $('filter').value });
	message(order.length ? '' : 'No loaded row matches the filter. Change or clear it.');
	update();
}

function inspector() {
	const open = inspecting && !!result?.rows.length;
	$('inspector').hidden = !open;
	$('inspect').setAttribute('aria-pressed', inspecting);
	if (!open) return;
	$('column').textContent = cell ? cell.column : 'No cell selected';
	$('columnType').textContent = cell ? [cell.type, 'row ' + cell.row].filter(Boolean).join(' · ') : '';
	$('value').textContent = cell ? logic.pretty(cell.value) : 'Select a cell to see its full value.';
	$('value').className = cell?.value === null ? 'null' : '';
	$('copyValue').hidden = !cell;
}

function status() {
	if (busy) return 'Working…';
	if (!result) return '';
	const { columns, rows, clipped, affected, elapsed } = result, shown = order?.length ?? rows.length;
	const count = columns.length ? (shown < rows.length ? shown + ' of ' + rows.length : rows.length) + (rows.length === 1 ? ' row' : ' rows')
		: affected != null && affected + ' affected';
	return [count, clipped && 'First rows only', sort && 'Sorted locally', elapsed + ' ms'].filter(Boolean).join(' · ');
}

function update() {
	const data = view === 'data', rows = data && !!result?.rows.length;
	$('tabs').hidden = !about.structure;
	for (const [id, name] of [['tabData', 'data'], ['tabStructure', 'structure']]) {
		$(id).setAttribute('aria-selected', view === name);
		$(id).tabIndex = view === name ? 0 : -1;
	}
	$('dataPane').hidden = !data;
	$('structurePane').hidden = data;
	$('stats').hidden = !data;
	$('stats').textContent = status();
	$('stats').title = sort || $('filter').value ? 'Sorting and filtering cover the loaded rows only.' : '';
	$('filter').hidden = $('inspect').hidden = $('copy').hidden = !rows;
	$('newQuery').hidden = !about.query;
	$('ask').hidden = !about.askable || !(data ? result || failure : structure?.columns);
	$('refresh').textContent = about.object ? 'Refresh' : 'Run Again';
	$('refresh').disabled = busy;
	inspector();
}

function clear() {
	result = failure = sort = order = cell = undefined;
	$('filter').value = '';
	grid.clear();
}

function drawStructure() {
	const pane = $('structurePane');
	pane.replaceChildren();
	if (!structure) return node('p', 'Loading structure…', pane);
	if (structure.error) return node('p', structure.error + ' Choose Refresh to try again.', pane);
	const table = node('table', '', pane);
	table.setAttribute('aria-label', 'Columns of ' + about.object);
	const head = table.createTHead().insertRow();
	for (const label of ['Column', 'Type', 'Nullable', 'Key', 'References']) node('th', label, head).scope = 'col';
	const body = table.createTBody();
	for (const { name, type, nullable, key, references } of structure.columns) {
		const row = body.insertRow();
		node('td', name, row);
		node('td', type ?? '', row);
		node('td', nullable === undefined ? '' : nullable ? 'Yes' : 'No', row).className = 'muted';
		node('td', key ? 'Primary' : '', row);
		const target = node('td', '', row);
		if (!references) continue;
		const link = node('button', references, target);
		link.type = 'button';
		link.className = 'link';
		link.onclick = () => post('reference', { name: references.slice(0, references.lastIndexOf('.')) });
	}
}

function show(name) {
	view = name;
	if (name === 'structure' && !structure?.columns) {
		structure = undefined;
		post('describe');
		drawStructure();
	}
	update();
}

function ask() {
	post('ask', { text: logic.askDraft({ kind: view === 'structure' ? 'structure' : failure ? 'error' : 'result', object: about.object ?? '', query: text, hint: failure }) });
}

function receive(data) {
	if (data.type === 'design') document.body.dataset.isleDesign = data.design;
	else if (data.type === 'open') {
		about = data;
		$('title').textContent = data.object ?? data.title;
	} else if (data.type === 'structure') {
		structure = data;
		drawStructure();
	} else if (data.type === 'loading') {
		// The old rows stay until the new ones come.
		busy = true;
	} else if (data.type === 'cancelled') {
		busy = false;
		clear();
		message('Nothing was run.');
	} else if (data.type === 'offline') {
		busy = false;
		if (!result) message('The database is not connected.', undefined, ['Connect', () => post('run')]);
	} else if (data.type === 'error') {
		busy = false;
		clear();
		failure = data.hint || 'The request failed.';
		message('The request failed.', data.error);
	} else if (data.type === 'result') {
		busy = false;
		clear();
		({ result, text } = data);
		result.rows ??= [];
		result.columns ??= [];
		$('production').hidden = !data.production;
		if (result.columns.length) grid.show(result);
		message(!result.columns.length ? 'Statement completed.' : result.rows.length ? '' : 'There are no rows.');
	}
	update();
}

window.addEventListener('message', ({ data }) => receive(data));
$('filter').oninput = arrange;
$('ask').onclick = ask;
$('newQuery').onclick = () => post('query');
$('copy').onclick = () => post('copy', { text: logic.toCsv(result.columns, (order ?? result.rows.map((_, i) => i)).map(i => result.rows[i])) });
$('inspect').onclick = () => { inspecting = !inspecting; inspector(); };
$('closeInspector').onclick = () => { inspecting = false; inspector(); };
$('copyValue').onclick = () => post('copy', { text: cell.value ?? '' });
$('refresh').onclick = () => {
	if (view === 'data') return post('run');
	structure = undefined;
	show('structure');
};
$('tabData').onclick = () => show('data');
$('tabStructure').onclick = () => show('structure');
$('tabs').onkeydown = event => {
	if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
	show(view === 'data' ? 'structure' : 'data');
	$(view === 'data' ? 'tabData' : 'tabStructure').focus();
};
update();
post('ready');
