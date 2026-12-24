'use strict';
// The Manage Schemes sheet. The host owns the files; a row goes back as its index in the last list.
const host = acquireVsCodeApi();
const app = document.getElementById('app');
const paths = { add: 'M10 4v12M4 10h12', remove: 'M4 10h12', copy: 'M7 7h9v9H7zM4 13V4h9' };

function el(tag, cls, text) {
	const element = document.createElement(tag);
	if (cls) element.className = cls;
	if (text !== undefined) element.textContent = text;
	return element;
}
function button(text, cls, click) {
	const b = el('button', cls, text);
	b.type = 'button';
	b.onclick = click;
	return b;
}
function iconButton(name, label, click) {
	const b = button('', 'quiet icon', click);
	b.title = label;
	b.setAttribute('aria-label', label);
	const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
	svg.setAttribute('viewBox', '0 0 20 20');
	svg.setAttribute('aria-hidden', 'true');
	const path = document.createElementNS(svg.namespaceURI, 'path');
	path.setAttribute('d', paths[name]);
	svg.append(path);
	b.append(svg);
	return b;
}
function check(text, checked, change) {
	const label = el('label', text ? 'check' : '');
	const box = el('input');
	box.type = 'checkbox';
	box.checked = checked;
	box.onchange = () => change(box.checked);
	label.append(box, text);
	return { label, box };
}

let rows = [], targets = [], selected;
const send = (type, message) => host.postMessage({ type, ...message });
const act = type => { if (rows[selected] && !rows[selected].fixed) send(type, { row: selected }); };

const auto = check('Autocreate schemes', true, value => send('autocreate', { value }));
const header = el('header');
const now = button('Autocreate Schemes Now', 'secondary', () => send('autocreateNow'));
header.append(auto.label, now);

const table = el('table'), body = el('tbody'), head = el('tr'), thead = el('thead');
for (const name of ['Show', 'Scheme', 'Container', 'Shared']) head.append(el('th', '', name));
thead.append(head);
table.append(thead, body);
table.setAttribute('role', 'grid');
table.setAttribute('aria-label', 'Schemes');
body.tabIndex = 0;
const none = el('p', 'empty muted', 'No schemes');
const main = el('main');
main.append(table, none);

const add = iconButton('add', 'New Scheme', () => compose());
const remove = iconButton('remove', 'Delete Scheme', () => act('delete'));
const copy = iconButton('copy', 'Duplicate Scheme', () => act('duplicate'));
const filter = el('input');
filter.type = 'text';
filter.placeholder = 'Filter';
filter.setAttribute('aria-label', 'Filter Schemes');
filter.oninput = draw;
const status = el('span', 'status muted');
status.setAttribute('role', 'status');
const edit = button('Edit…', 'secondary', () => act('edit'));
const footer = el('footer');
footer.append(add, remove, copy, filter, status, edit, button('Close', '', () => send('close')));

const dialog = el('dialog');
app.append(header, main, footer, dialog);

const visible = () => {
	const query = filter.value.trim().toLowerCase();
	return rows.map((row, index) => index).filter(index => (rows[index].name + ' ' + rows[index].container).toLowerCase().includes(query));
};
function select(index) {
	selected = index;
	for (const tr of body.children) tr.setAttribute('aria-selected', String(Number(tr.dataset.row) === index));
	const row = rows[index];
	const usable = !!row && !row.fixed;
	for (const control of [remove, copy, edit]) control.disabled = !usable;
	body.querySelector('[aria-selected=true]')?.scrollIntoView({ block: 'nearest' });
}
function draw() {
	const shown = visible();
	body.replaceChildren(...shown.map(index => {
		const row = rows[index];
		const tr = el('tr', row.shown ? '' : 'off');
		tr.dataset.row = index;
		const show = check('', row.shown, value => send('show', { row: index, value }));
		show.box.setAttribute('aria-label', 'Show ' + row.name);
		const shared = check('', row.shared, value => send('share', { row: index, value }));
		shared.box.setAttribute('aria-label', 'Share ' + row.name);
		show.box.disabled = shared.box.disabled = row.fixed;
		const cells = [el('td'), el('td', '', row.name), el('td', '', row.container), el('td')];
		cells[0].append(show.box);
		cells[3].append(shared.box);
		tr.append(...cells);
		tr.onclick = () => select(index);
		tr.ondblclick = event => { if (event.target.tagName !== 'INPUT') act('edit'); };
		return tr;
	}));
	none.hidden = shown.length > 0;
	select(shown.includes(selected) ? selected : undefined);
}
body.onkeydown = event => {
	const shown = visible();
	const step = { ArrowDown: 1, ArrowUp: -1 }[event.key];
	if (step && shown.length) {
		event.preventDefault();
		const at = shown.indexOf(selected);
		select(shown[at < 0 ? 0 : Math.min(shown.length - 1, Math.max(0, at + step))]);
	} else if (event.target === body && event.key === 'Enter') {
		act('edit');
	} else if (event.target === body && (event.key === 'Delete' || event.key === 'Backspace')) {
		act('delete');
	}
};

function compose() {
	const form = el('form');
	const target = el('select');
	const projects = new Set(targets.map(item => item.project));
	targets.forEach((item, index) => target.add(new Option(projects.size > 1 ? `${item.name} (${item.project})` : item.name, index)));
	const name = el('input');
	name.type = 'text';
	name.value = targets[0]?.name ?? '';
	let typed = false;
	name.oninput = () => { typed = true; };
	target.onchange = () => { if (!typed) name.value = targets[target.value].name; };
	const shared = check('Shared', true, () => {});
	const field = (label, control) => {
		const row = el('label', 'field');
		row.append(el('span', '', label), control);
		return row;
	};
	const create = el('button', '', 'Create');
	create.disabled = !targets.length;
	const buttons = el('div', 'buttons');
	buttons.append(button('Cancel', 'secondary', () => dialog.close()), create);
	form.append(el('h2', '', 'New Scheme'), field('Target', target), field('Name', name), shared.label, buttons);
	form.onsubmit = event => {
		event.preventDefault();
		send('create', { target: Number(target.value), name: name.value, shared: shared.box.checked });
		dialog.close();
	};
	dialog.replaceChildren(form);
	dialog.showModal();
	name.select();
}

window.addEventListener('message', ({ data }) => {
	if (data?.type === 'load') {
		({ rows, targets } = data);
		auto.box.checked = data.autocreate;
		now.disabled = !targets.length;
		status.className = 'status muted';
		status.textContent = '';
		const index = rows.findIndex(row => row.name === data.select);
		if (index >= 0) selected = index;
		draw();
		if (data.compose) compose();
	} else if (data?.type === 'error') {
		status.className = 'status error';
		status.textContent = status.title = data.text;
	}
});
send('ready');
