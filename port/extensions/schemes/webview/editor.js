'use strict';
const host = acquireVsCodeApi();
const app = document.getElementById('app');
const paths = {
	choice: 'M6 8l4-4 4 4M6 12l4 4 4-4',
	tools: 'M3 4l4-2 5 5-2 2 1 1 2-2 2 2-4 4-2-2-6 7-2-2 6-7-1-1 2-2-2-2z',
	play: 'M5 2l13 8-13 8z',
	beaker: 'M7 2h6M8 2v6L3 16q-1 2 2 2h10q3 0 2-2l-5-8V2M6 12h8',
	pulse: 'M1 10h4l3-7 4 14 3-7h4',
	inspect: 'M13 13l5 5M15 9a6 6 0 1 1-12 0 6 6 0 1 1 12 0M6 9l2 2 4-4',
	archive: 'M2 3h16v4H2zM4 7v10h12V7M8 10h4',
	add: 'M10 4v12M4 10h12',
	remove: 'M5 5l10 10M15 5L5 15',
};
function icon(name) {
	const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
	svg.setAttribute('viewBox', '0 0 20 20');
	svg.setAttribute('aria-hidden', 'true');
	const path = document.createElementNS(svg.namespaceURI, 'path');
	path.setAttribute('d', paths[name] || paths.play);
	svg.append(path);
	return svg;
}
function el(tag, cls, text) {
	const element = document.createElement(tag);
	if (cls) element.className = cls;
	if (text !== undefined) element.textContent = text;
	return element;
}
function button(text, cls, click) {
	const b = el('button', cls, text);
	b.onclick = click;
	return b;
}
function input(name, value, change, checkbox = false) {
	const control = el('input');
	control.setAttribute('aria-label', name);
	if (checkbox) {
		control.type = 'checkbox';
		control.checked = value;
	} else {
		control.value = value;
		control.placeholder = name;
		control.spellcheck = false;
	}
	control.oninput = () => {
		change(checkbox ? control.checked : control.value);
		status();
	};
	return control;
}
const rail = el('nav'), header = el('header'), content = el('main'), footer = el('footer');
const notice = el('span', 'muted');
notice.setAttribute('role', 'status');
const save = button('Save', '', () => {
	app.inert = true;
	notice.textContent = 'Saving…';
	host.postMessage({ type: 'save', values: values() });
});
const cancel = button('Revert', 'secondary', () => {
	actions = JSON.parse(baseline);
	render();
});
const close = button('Close', 'secondary', () => act('close'));
footer.append(notice, cancel, close, save);
// A sheet, as Xcode's: each change is saved at once, and the last one before the button acts.
let sheet, timer;
const share = el('input');
share.type = 'checkbox';
share.onchange = () => act('share', { value: share.checked });
function act(type, message) {
	if (sheet) flush();
	host.postMessage({ type, ...message });
}
function flush() {
	clearTimeout(timer);
	timer = undefined;
	if (!actions || baseline === JSON.stringify(actions) || !complete()) return;
	host.postMessage({ type: 'save', values: values() });
}
// A row without its name is still being typed.
const complete = () => actions.every(action => action.fields.every(field => field.type !== 'environment' || field.value.every(row => row.key)));
function useSheet(next) {
	if (!sheet) {
		document.body.classList.add('sheet');
		const label = el('label', 'check');
		label.append(share, 'Shared');
		close.className = '';
		footer.replaceChildren(button('Duplicate Scheme', 'secondary', () => act('duplicate')), button('Manage Schemes…', 'secondary', () => act('manage')), label, notice, close);
	}
	sheet = next;
	share.checked = sheet.shared;
}
addEventListener('blur', () => { if (sheet) flush(); });
app.append(rail, header, content, footer);

let actions, baseline, active, tab, title, subtitle;
const values = () => actions.map(action => action.fields.map(field => field.value));
const summary = action => {
	const config = action.fields.find(field => field.key === 'buildConfiguration');
	const targets = action.fields.find(field => field.key === 'targets');
	const n = targets?.value.length;
	return config?.value ?? (targets ? n + (n === 1 ? ' target' : ' targets') : action.detail);
};
function status(message) {
	const dirty = baseline !== JSON.stringify(actions);
	if (sheet && dirty) {
		clearTimeout(timer);
		timer = setTimeout(flush, 350);
	}
	save.disabled = !dirty;
	cancel.hidden = !dirty;
	close.hidden = dirty && !sheet;
	notice.className = 'muted';
	notice.textContent = message || (dirty && !sheet ? 'Unsaved changes' : '');
	actions.forEach((action, i) => {
		const row = rail.children[i];
		row.lastChild.lastChild.textContent = summary(action) || '';
	});
}

function table(field) {
	const box = el('section', 'table');
	const env = field.type === 'environment';
	const label = env ? 'Variable' : 'Argument';
	const rows = el('div', 'rows');
	function draw() {
		rows.replaceChildren();
		if (!field.value.length) rows.append(el('p', 'empty muted', env ? 'No environment variables' : 'No arguments'));
		field.value.forEach((entry, index) => {
			const row = el('div', 'row');
			if (!field.fixed) row.append(input('Enable ' + label + ' ' + (index + 1), entry.enabled, value => entry.enabled = value, true));
			if (env) row.append(input('Name', entry.key, value => entry.key = value), input('Value', entry.value, value => entry.value = value));
			else row.append(input(label, entry.argument, value => entry.argument = value));
			const remove = button('', 'quiet', () => {
				field.value.splice(index, 1);
				draw();
				status();
				(rows.children[index]?.querySelector('input') || add).focus();
			});
			remove.setAttribute('aria-label', 'Remove ' + label + ' ' + (index + 1));
			remove.append(icon('remove'));
			row.append(remove);
			rows.append(row);
		});
	}
	const add = button('Add ' + label, 'quiet', () => {
		field.value.push(env ? { key: '', value: '', enabled: true } : { argument: '', enabled: true });
		draw();
		status();
		rows.lastChild.querySelector('input:not([type=checkbox])').focus();
	});
	add.prepend(icon('add'));
	const bar = el('div', 'bar');
	bar.append(el('h2', '', field.label), add);
	box.append(bar, rows);
	draw();
	return box;
}
function control(field) {
	if (field.type === 'arguments' || field.type === 'environment') return table(field);
	if (field.type === 'checklist') {
		const box = el('section', 'table');
		box.append(el('h2', '', field.label));
		for (const { label, value } of field.options) {
			const row = el('label', 'check');
			row.append(input(label, field.value.includes(value), on => {
				field.value = on ? [...field.value, value] : field.value.filter(v => v !== value);
			}, true), label);
			box.append(row);
		}
		return box;
	}
	if (field.type === 'radio') {
		const box = el('div', 'field radio');
		box.setAttribute('role', 'radiogroup');
		box.setAttribute('aria-label', field.label);
		const choices = el('div');
		for (const { label, value } of field.options) {
			const row = el('label', 'check');
			const radio = el('input');
			radio.type = 'radio';
			radio.name = field.key;
			radio.checked = field.value === value;
			radio.onchange = () => { field.value = value; status(); };
			row.append(radio, label);
			choices.append(row);
		}
		box.append(el('span', '', field.label), choices);
		return box;
	}
	const label = el('label', field.type === 'boolean' ? 'check' : 'field');
	if (field.type === 'boolean') {
		label.append(input(field.label, field.value, value => field.value = value, true), field.label);
	} else {
		label.append(el('span', '', field.label));
		if (field.type === 'select') {
			const select = el('select');
			for (const item of field.options) select.add(new Option(item.label, item.value));
			select.value = field.value;
			select.onchange = () => { field.value = select.value; status(); };
			const choice = el('span', 'choice');
			choice.append(select, icon('choice'));
			label.append(choice);
		} else {
			const text = input(field.label, field.value, value => field.value = value);
			text.placeholder = field.hint || '';
			label.append(text);
		}
	}
	return label;
}
function render(message) {
	const action = actions.find(item => item.id === active) ?? actions.find(item => item.id === 'run')
		?? actions.find(item => item.icon !== 'add') ?? actions.at(-1);
	active = action.id;
	rail.replaceChildren();
	for (const item of actions) {
		const b = button('', 'action', () => {
			active = item.id;
			tab = undefined;
			render();
			rail.querySelector('[aria-current=true]').focus();
		});
		b.title = item.label;
		b.setAttribute('aria-current', String(item === action));
		const text = el('span');
		text.append(el('strong', '', item.label), el('small'));
		b.append(icon(item.icon), text);
		rail.append(b);
	}
	const tabs = el('div');
	tabs.setAttribute('role', 'tablist');
	const names = ['Info', 'Arguments', 'Options', 'Diagnostics'].filter(name => action.fields.some(field => field.tab === name));
	if (!names.includes(tab)) tab = names[0];
	for (const name of names) {
		const b = button(name, '', () => {
			tab = name;
			render();
			header.querySelector('[aria-selected=true]').focus();
		});
		b.setAttribute('role', 'tab');
		b.setAttribute('aria-selected', String(name === tab));
		b.tabIndex = name === tab ? 0 : -1;
		b.onkeydown = event => {
			const delta = { ArrowLeft: -1, ArrowRight: 1 }[event.key];
			if (delta) tabs.children[(names.indexOf(name) + delta + names.length) % names.length].click();
		};
		tabs.append(b);
	}
	header.replaceChildren(el('h1', '', title), el('span', 'muted', subtitle));
	if (names.length > 1) header.append(tabs);
	const form = el('div', 'form');
	form.setAttribute('role', 'tabpanel');
	form.append(el('h2', 'section', action.label));
	for (const field of action.fields) if (field.tab === tab) form.append(control(field));
	content.replaceChildren(form);
	content.scrollTop = 0;
	status(message);
}
window.addEventListener('message', ({ data }) => {
	if (data?.type === 'load') {
		app.inert = false;
		if (title !== data.title) {
			active = data.initial;
			tab = undefined;
		}
		({ actions, title, subtitle } = data);
		if (data.sheet) useSheet(data.sheet);
		const saved = !!baseline;
		baseline = JSON.stringify(actions);
		render(saved ? 'Saved' : '');
	} else if (data?.type === 'select' && actions) {
		active = data.active;
		tab = undefined;
		render();
	} else if (data?.type === 'saved') {
		const saved = JSON.parse(baseline);
		saved.forEach((action, i) => action.fields.forEach((field, j) => { field.value = data.values[i][j]; }));
		baseline = JSON.stringify(saved);
		status();
	} else if (data?.type === 'shared') {
		share.checked = data.value;
	} else if (data?.type === 'error') {
		app.inert = false;
		if (sheet) share.checked = data.shared;
		if (data.savedActions) {
			baseline = JSON.stringify(data.savedActions);
			actions = data.savedActions.map(item => item.id.startsWith('tasks') ? actions.find(a => a.id === item.id) : item);
			render();
		}
		notice.className = 'error';
		notice.textContent = data.text;
	}
});
window.addEventListener('keydown', event => {
	if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
		event.preventDefault();
		if (sheet) flush();
		else if (!app.inert) save.click();
	}
});
host.postMessage({ type: 'ready' });
