'use strict';
// The properties and the events of the selection. Every change goes to the host as one message; the answer draws it again.
(() => {
	const { el, icon } = window.FormDraw;
	const label = name => name.replace(/^fx:/, '');
	const option = (value, text, selected) => { const item = el('option', '', text); item.value = value; item.selected = selected; return item; };

	function create({ pane, send, state, save }) {
		let data, looks = [], view;
		const search = el('input');
		search.type = 'search';
		search.placeholder = 'Filter properties';
		search.setAttribute('aria-label', 'Filter Properties');
		search.id = 'property-filter';
		search.addEventListener('input', () => draw());
		const head = el('div', 'inspect-head'), tabs = el('div', 'tabs'), body = el('div', 'inspect-body');
		tabs.setAttribute('role', 'tablist');
		body.setAttribute('role', 'tabpanel');
		for (const [name, text] of [['properties', 'Properties'], ['events', 'Events']]) {
			const tab = el('button', '', text);
			tab.setAttribute('role', 'tab');
			tab.dataset.tab = name;
			tab.addEventListener('click', () => { state.tab = name; save(); draw(); });
			tab.addEventListener('keydown', event => { if (/^Arrow(Left|Right)$/.test(event.key)) { state.tab = name === 'events' ? 'properties' : 'events'; save(); draw(); tabs.querySelector('[aria-selected="true"]').focus(); } });
			tabs.append(tab);
		}
		pane.append(head, tabs, search, body);

		const set = (field, value) => send({ type: 'setField', ids: data.ids, field: field.name, ...(value === undefined ? {} : { value }) });
		function text(value, id, commit, { many, placeholder, kind } = {}) {
			const input = el(many ? 'textarea' : 'input');
			input.id = id;
			if (kind) input.type = kind;
			if (many) input.rows = Math.min(6, Math.max(2, String(value ?? '').split('\n').length));
			input.value = value ?? '';
			if (placeholder !== undefined) input.placeholder = placeholder;
			input.spellcheck = false;
			input.addEventListener('change', () => commit(input.value));
			input.addEventListener('keydown', event => { if (event.key === 'Escape') { input.value = value ?? ''; input.blur(); } if (event.key === 'Enter' && !many) commit(input.value, true); });
			return input;
		}
		const number = (value, id, commit, step) => { const input = text(value, id, raw => { if (raw.trim() === '') return commit(undefined); if (Number.isFinite(Number(raw))) commit(Number(raw)); }, { kind: 'number' }); input.step = step ?? 'any'; return input; };
		function choice(id, values, value, commit, empty) {
			const select = el('select');
			select.id = id;
			if (empty !== undefined) select.append(option('', empty, value === undefined));
			// A value outside the list, as a cursor of the program's own, stays and shows.
			for (const item of value !== undefined && !values.includes(value) ? [value, ...values] : values) select.append(option(item, String(item).replace(/^(?:Qt::|\w+::)/, '') || 'None', item === value));
			select.addEventListener('change', () => commit(select.value === '' && empty !== undefined ? undefined : select.value));
			return select;
		}

		function control(field) {
			const id = `p-${field.name}`, value = field.value ?? field.fallback;
			const mixed = field.mixed ? 'Mixed' : undefined;
			switch (field.type) {
				case 'bool': {
					const input = el('input');
					input.type = 'checkbox';
					input.id = id;
					input.checked = value === true;
					input.indeterminate = Boolean(field.mixed);
					input.addEventListener('change', () => set(field, input.checked));
					return input;
				}
				case 'int': case 'num': { const input = number(field.value, id, next => set(field, field.type === 'int' && next !== undefined ? Math.round(next) : next), field.type === 'int' ? 1 : undefined); input.placeholder = mixed ?? (field.fallback === undefined ? '' : String(field.fallback)); return input; }
				case 'enum': return choice(id, field.options, value, next => set(field, next), field.mixed ? 'Mixed' : value === undefined ? 'Default' : undefined);
				case 'ref': return choice(id, field.options ?? [], field.value, next => set(field, next), field.mixed ? 'Mixed' : 'None');
				case 'set': {
					const box = el('div', 'set-box');
					box.setAttribute('role', 'group');
					box.setAttribute('aria-label', label(field.name));
					const now = new Set(value ?? []);
					for (const item of field.options) {
						const row = el('label', 'check'), input = el('input');
						input.type = 'checkbox';
						input.id = `${id}-${item}`;
						input.checked = now.has(item);
						input.addEventListener('change', () => { if (input.checked) now.add(item); else now.delete(item); set(field, field.options.filter(other => now.has(other))); });
						row.append(input, el('span', '', item.replace(/^.*::/, '')));
						box.append(row);
					}
					return box;
				}
				case 'color': {
					const box = el('div', 'color-box'), input = el('input');
					input.type = 'color';
					input.id = id;
					input.value = /^#[0-9a-f]{6}$/i.test(field.css ?? '') ? field.css : '#ffffff';
					input.setAttribute('aria-label', `${label(field.name)} Color`);
					input.addEventListener('change', () => set(field, input.value));
					const named = data.colors.map(([name]) => name);
					box.append(input, named.length || field.value ? choice(`${id}-name`, named, field.value, next => set(field, next), mixed ?? 'Default') : el('span', 'muted', 'Default'));
					return box;
				}
				case 'font': {
					const font = field.value ?? {}, box = el('div', 'font-box');
					const put = next => set(field, { family: font.family ?? '', size: font.size || 9, bold: Boolean(font.bold), italic: Boolean(font.italic), underline: Boolean(font.underline), ...next });
					const family = text(font.family, id, next => put({ family: next }), { placeholder: mixed ?? 'Default font' });
					family.setAttribute('aria-label', 'Font Family');
					const size = number(font.size, `${id}-size`, next => { if (next > 0) put({ size: next }); });
					size.setAttribute('aria-label', 'Font Size');
					box.append(family, size);
					for (const [key, mark, name] of [['bold', 'B', 'Bold'], ['italic', 'I', 'Italic'], ['underline', 'U', 'Underline']]) {
						const button = el('button', `style-${key}`, mark);
						button.id = `${id}-${key}`;
						button.title = name;
						button.setAttribute('aria-label', name);
						button.setAttribute('aria-pressed', String(Boolean(font[key])));
						button.addEventListener('click', () => put({ [key]: !font[key] }));
						box.append(button);
					}
					return box;
				}
				case 'strings': return text((field.value ?? []).join('\n'), id, next => { const list = next.split(/\r?\n/); while (list.length && list.at(-1) === '') list.pop(); set(field, list.length ? list : undefined); }, { many: true, placeholder: mixed ?? 'One item per line' });
				case 'text': return text(field.value, id, next => set(field, next), { many: true, placeholder: mixed });
				default: return text(field.value, id, next => { if (next !== (field.value ?? '')) set(field, next); }, { placeholder: mixed });
			}
		}
		function row(name, control, id, reset) {
			const line = el('div', 'prop'), title = el('label', '', label(name));
			title.htmlFor = id;
			title.title = name;
			line.append(title, control);
			if (reset) { const button = el('button', 'quiet reset', '↺'); button.title = 'Reset to Default'; button.setAttribute('aria-label', `Reset ${label(name)}`); button.addEventListener('click', reset); line.append(button); }
			return line;
		}

		function drawHead() {
			head.replaceChildren();
			if (!data) return;
			const node = view.byId.get(data.ids[0]);
			const title = el('div', 'inspect-title');
			title.append(icon(data.single ? node?.look : 'component'));
			if (data.single && data.canRename) { const input = text(data.name, 'component-name', next => { if (next && next !== data.name) send({ type: 'rename', id: data.ids[0], name: next }); }, { placeholder: 'No name' }); input.setAttribute('aria-label', 'Name'); title.append(input); }
			else title.append(el('strong', '', data.name || view.className));
			head.append(title);
			if (data.cls) head.append(el('div', 'muted class-name', data.cls));
			if (data.single && node && (node.standIn || node.look === 'unknown' || !view.known(node.cls)) && node.visual && !data.isRoot) {
				const chosen = node.standIn === 'chosen';
				const pick = choice('draw-as', looks, chosen ? node.look : undefined, next => send({ type: 'setStandIn', cls: node.cls, ...(next ? { look: next } : {}) }), node.look === 'unknown' ? 'Not chosen' : `Automatic (${node.look})`);
				head.append(row('Draw As', pick, 'draw-as'), el('p', 'hint', `${node.cls} is a component of another vendor. Only the canvas shows it as another control; the form keeps the real one.`));
			}
		}
		function properties() {
			const wanted = search.value.trim().toLowerCase(), fits = name => !wanted || name.toLowerCase().includes(wanted);
			if (data.title !== undefined && fits('Page Title')) body.append(row('Page Title', text(data.title, 'page-title', next => send({ type: 'setTitle', id: data.ids[0], title: next })), 'page-title'));
			if (data.frame && !wanted) {
				const node = view.byId.get(data.ids[0]);
				const box = el('div', 'frame-box');
				for (const [key, name] of [['x', 'X'], ['y', 'Y'], ['w', 'W'], ['h', 'H']]) {
					const cell = el('label', '', name), input = number(Math.round(data.frame[key] * 100) / 100, `frame-${key}`, next => { if (next !== undefined) send({ type: 'setFrames', frames: { [data.ids[0]]: { [key]: next } } }); });
					input.disabled = !(key === 'x' || key === 'y' ? node?.movable && !view.byId.get(node.parent)?.layout : node?.sizable);
					cell.append(input);
					box.append(cell);
				}
				body.append(box);
			}
			let shown = 0;
			for (const field of data.fields) {
				if (!fits(field.name)) continue;
				shown++;
				const line = row(field.name, control(field), `p-${field.name}`, field.value !== undefined && field.type !== 'bool' ? () => set(field, undefined) : undefined);
				if (field.value !== undefined) line.classList.add('is-set');
				if (['text', 'strings', 'set', 'font'].includes(field.type)) line.classList.add('wide');
				body.append(line);
			}
			if (!shown && wanted) body.append(el('p', 'empty', 'No property has this name.'));
			const others = data.others.filter(item => fits(item.name));
			if (others.length) {
				const more = el('details'), list = el('dl');
				more.append(el('summary', '', `Other Properties in the File (${others.length})`), list);
				for (const item of others) list.append(el('dt', '', item.name), el('dd', '', item.value));
				body.append(more);
			}
		}
		function events() {
			const wanted = search.value.trim().toLowerCase();
			if (!data.single) return void body.append(el('p', 'empty', 'Select one component to see its events.'));
			const list = data.events.filter(event => !wanted || event.name.toLowerCase().includes(wanted));
			if (!list.length) return void body.append(el('p', 'empty', 'This component has no events here.'));
			for (const event of [...list.filter(item => item.handler), ...list.filter(item => !item.handler)]) {
				const id = `e-${event.name}`, box = el('div', 'event-box');
				const input = text(event.handler, id, (next, enter) => { if (next.trim() === '' && event.handler) send({ type: 'clearEvent', id: data.ids[0], event: event.name }); else if (next.trim() && (enter || next !== event.handler)) send({ type: 'openEvent', id: data.ids[0], event: event.name, handler: next.trim() }); }, { placeholder: 'No handler' });
				if (event.auto) input.readOnly = true;
				const open = el('button', event.handler ? 'secondary' : 'quiet', event.handler ? 'Open' : 'Add');
				open.setAttribute('aria-label', `${event.handler ? 'Open' : 'Add'} ${event.name} Handler`);
				open.addEventListener('click', () => send({ type: 'openEvent', id: data.ids[0], event: event.name, ...(input.value.trim() ? { handler: input.value.trim() } : {}) }));
				box.append(input, open);
				const line = row(event.name, box, id);
				if (event.handler) line.classList.add('is-set');
				body.append(line);
			}
		}
		function draw() {
			const focus = pane.contains(document.activeElement) ? document.activeElement.id : undefined;
			const top = body.scrollTop;
			for (const tab of tabs.children) { const on = tab.dataset.tab === state.tab; tab.setAttribute('aria-selected', String(on)); tab.tabIndex = on ? 0 : -1; }
			body.setAttribute('aria-label', state.tab === 'events' ? 'Events' : 'Properties');
			drawHead();
			body.replaceChildren();
			tabs.hidden = search.hidden = !data;
			if (!data) body.append(el('p', 'empty', 'Select a component on the form to see its properties.'));
			else if (state.tab === 'events') events(); else properties();
			body.scrollTop = top;
			if (focus) document.getElementById(focus)?.focus();
		}
		return {
			show(next, current) { data = next; view = current; draw(); },
			looks(list) { looks = list; },
		};
	}
	window.FormInspector = { create };
})();
