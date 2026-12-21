'use strict';
// The page of the Storyboard editor: an outline, the canvas (canvas.js) and an inspector. Everything from the document is
// drawn with textContent; the extension sends outlines and inspector data, the page sends small messages back.
(function () {
	const vscode = acquireVsCodeApi();
	const ROW = 25;
	const state = { scenes: new Map(), order: [], meta: undefined, selected: undefined, inspect: undefined, expanded: new Set(), collapsed: new Set(), filter: '', error: undefined, tab: 'attributes' };
	const send = message => {
		if (message.type === 'setFrame') canvas?.showFrames();
		if (['addConstraint', 'setConstraint', 'removeConstraint', 'setVariation', 'removeVariation'].includes(message.type)) canvas?.showLayout();
		vscode.postMessage(message);
	};

	function h(tag, props, ...kids) {
		const node = document.createElement(tag);
		for (const [key, value] of Object.entries(props ?? {})) {
			if (value === undefined || value === false) continue;
			if (key === 'class') node.className = value;
			else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
			else if (key === 'text') node.textContent = value;
			else if (key === 'style') Object.assign(node.style, value);
			else if (value === true) node.setAttribute(key, '');
			else node.setAttribute(key, String(value));
		}
		for (const kid of kids.flat()) {
			if (kid === undefined || kid === null || kid === false) continue;
			node.append(typeof kid === 'string' ? document.createTextNode(kid) : kid);
		}
		return node;
	}

	const app = document.body.appendChild(h('div', { id: 'app' }));
	const toolbar = app.appendChild(h('div', { id: 'toolbar', role: 'toolbar', 'aria-label': 'Storyboard' }));
	const main = app.appendChild(h('div', { id: 'main' }));
	const outlinePane = main.appendChild(h('div', { id: 'outline' }));
	outlinePane.append(h('h2', { text: 'Document Outline' }));
	const filter = outlinePane.appendChild(h('input', { id: 'outline-filter', type: 'search', placeholder: 'Filter objects', 'aria-label': 'Filter the outline', oninput: event => { state.filter = event.target.value.toLowerCase(); rebuild(); } }));
	const tree = outlinePane.appendChild(h('div', { id: 'tree', role: 'tree', tabindex: '0', 'aria-label': 'Document Outline' }));
	const spacer = tree.appendChild(h('div', { class: 'spacer' }));
	const issuesPane = outlinePane.appendChild(h('div', { id: 'issues', role: 'region', 'aria-label': 'Issues', hidden: true }));
	const canvasPane = main.appendChild(h('div', { id: 'canvas-pane' }));
	const inspectorPane = main.appendChild(h('div', { id: 'inspector' }));
	const launchNote = app.insertBefore(h('div', { class: 'launch-note', hidden: true }), main);
	const title = toolbar.appendChild(h('span', { class: 'title', text: 'Loading…' }));
	const tools = toolbar.appendChild(h('div', { class: 'tools' }));
	toolbar.append(h('span', { class: 'spacer' }));
	if (document.body.dataset.mac === 'true') toolbar.append(h('button', { text: 'Validate', title: 'Compile with ibtool and list its errors and warnings', onclick: () => send({ type: 'validate' }) }));
	toolbar.append(h('button', { class: 'secondary', text: 'Open as Text', title: 'Reopen this file in the text editor', onclick: () => send({ type: 'openText' }) }));

	const layout = vscode.getState?.() ?? {};
	const compact = matchMedia('(max-width: 860px)');
	const narrow = matchMedia('(max-width: 599px)');
	function saveLayout() {
		vscode.setState?.(layout);
	}
	function sidebar(side, pane, label) {
		const left = side === 'outline';
		const button = h('button', { class: `pane-button ${side}`, title: label, 'aria-label': label, 'aria-controls': side });
		if (left) toolbar.prepend(button);
		else toolbar.append(button);
		const grip = h('div', { class: `grip ${side}`, role: 'separator', tabindex: '0', 'aria-orientation': 'vertical', 'aria-label': `Resize ${label}` });
		if (left) pane.after(grip);
		else pane.before(grip);
		let forced;
		const width = (value) => {
			layout[side] = Math.round(Math.max(left ? 162 : 274, Math.min(value, window.innerWidth * .44, left ? 420 : 530)));
			main.style.setProperty(`--${side}-width`, `${layout[side]}px`);
			grip.setAttribute('aria-valuenow', String(layout[side]));
		};
		if (layout[side]) width(layout[side]);
		const update = () => {
			const hidden = forced ?? (left ? compact.matches : narrow.matches);
			pane.hidden = hidden;
			grip.hidden = hidden;
			main.classList.toggle(`hide-${side}`, hidden);
			button.setAttribute('aria-pressed', String(!hidden));
		};
		button.onclick = () => {
			forced = !pane.hidden;
			if (!forced && compact.matches) {
				const other = toolbar.querySelector(`.pane-button.${left ? 'inspector' : 'outline'}`);
				if (other?.getAttribute('aria-pressed') === 'true') other.click();
			}
			update();
		};
		const reset = () => { forced = undefined; update(); };
		compact.addEventListener('change', reset);
		narrow.addEventListener('change', reset);
		let drag;
		grip.onpointerdown = grip.onmousedown = event => {
			if (drag || event.button !== 0) return;
			drag = { x: event.clientX, width: pane.clientWidth };
			if (event.pointerId !== undefined) grip.setPointerCapture(event.pointerId);
			window.addEventListener('pointermove', resize);
			window.addEventListener('pointerup', finish);
			window.addEventListener('pointercancel', finish);
			window.addEventListener('blur', finish);
			event.preventDefault();
		};
		function resize(event) {
			width(drag.width + (event.clientX - drag.x) * (left ? 1 : -1));
		}
		function finish() {
			if (!drag) return;
			drag = undefined;
			window.removeEventListener('pointermove', resize);
			window.removeEventListener('pointerup', finish);
			window.removeEventListener('pointercancel', finish);
			window.removeEventListener('blur', finish);
			saveLayout();
		}
		grip.onlostpointercapture = finish;
		grip.onkeydown = event => {
			if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
			width(pane.clientWidth + ((event.key === 'ArrowLeft') === left ? -12 : 12));
			saveLayout();
			event.preventDefault();
		};
		update();
		return button;
	}
	const outlineButton = sidebar('outline', outlinePane, 'Outline');
	const inspectorButton = sidebar('inspector', inspectorPane, 'Inspector');

	// Outline

	let rows = [];
	const ICONS = {
		scene: 'M2 2h12v12H2z M2 5h12 M5 5v9',
		controller: 'M4 2h8v12H4z M7 11.5h2',
		viewControllerPlaceholder: 'M8 2H2v12h12V8M7 9l7-7M10 2h4v4',
		clLocationButton: 'M2 8L14 2 8 14 7 9Z',
		pasteControl: 'M5 3H3v11h10V3h-2M5 2h6v3H5z M6 8h4M6 11h3',
		view: 'M2 3h12v10H2z',
		label: 'M3 5V3h10v2M8 3v10m-3 0h6',
		button: 'M5 4h6a4 4 0 0 1 0 8H5a4 4 0 0 1 0-8Z M6 8h4',
		text: 'M1.5 4h13v8h-13z M5 6v4 M8 8h4',
		stackView: 'M2 2h12v3H2z M2 8h12 M2 11h12v3H2z',
		list: 'M2 3h2m3 0h7M2 8h2m3 0h7M2 13h2m3 0h7',
		imageView: 'M2 2h12v12H2z M2 11l4-4 3 3 2-2 3 3 M11 5h.1',
		guide: 'M2 5V2h3M11 2h3v3M14 11v3h-3M5 14H2v-3',
		constraint: 'M2 3v10M14 3v10M4 8h8M6 6 4 8l2 2m4-4 2 2-2 2',
		link: 'M2 3v5h11m-4-4 4 4-4 4',
		menu: 'M2 3h12v10H2zM2 6h12M4 8.5h4M4 11h6',
		command: 'M5.5 5.5H4a2 2 0 1 1 2-2V12a2 2 0 1 1-2-2h8a2 2 0 1 1-2 2V3.5a2 2 0 1 1 2 2z',
		item: 'M3 5h10v6H3z M5 8h6',
		switch: 'M5 4h6a4 4 0 0 1 0 8H5a4 4 0 0 1 0-8Z M10.5 6.5a1.5 1.5 0 1 0 .1 0',
		slider: 'M1 8h4M10 8h5M5 8a2.5 2.5 0 1 0 5 0 2.5 2.5 0 1 0-5 0',
		progressView: 'M2 7h12v2H2z M2 8h6',
		pageControl: 'M3 8h.1M8 8h.1M13 8h.1 M6.5 8a1.5 1.5 0 1 0 3 0 1.5 1.5 0 1 0-3 0',
		stepper: 'M1 4h14v8H1zM8 4v8M3 8h3M10 8h3M11.5 6.5v3',
		scrollView: 'M2 2h12v12H2zM11 4v5M4 11h5',
		segmentedControl: 'M1 4h14v8H1zM6 4v8M10 4v8',
		searchBar: 'M2 7a5 5 0 1 0 10 0A5 5 0 1 0 2 7M11 11l3 3',
		datePicker: 'M2 4h12v10H2zM2 7h12M5 2v3M11 2v3M5 10h.1M8 10h.1',
		collectionView: 'M2 2h5v5H2zM9 2h5v5H9zM2 9h5v5H2zM9 9h5v5H9z',
		gesture: 'M5 13 2 8q1-1 2 0l2 2V3q1-2 2 0v4M8 6l5 1v4l-2 3H6Z',
		placeholder: 'M5 5a3 3 0 1 0 6 0 3 3 0 1 0-6 0M2 14a6 5 0 1 1 12 0',
	};
	function badge(row) {
		const tag = row.node?.tag;
		const kind = row.node?.kind ?? row.kind;
		const glyph = ICONS[tag] ?? (/[Gg]estureRecognizer$/.test(tag) ? ICONS.gesture : /^text/.test(tag) ? ICONS.text : /^(table|collection)/.test(tag) ? ICONS.list : ICONS[kind] ?? ICONS.view);
		const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
		icon.setAttribute('viewBox', '0 0 16 16');
		icon.setAttribute('class', `badge ${kind}`);
		icon.setAttribute('aria-hidden', 'true');
		const path = document.createElementNS(icon.namespaceURI, 'path');
		path.setAttribute('d', glyph);
		icon.append(path);
		return icon;
	}

	function isOpen(id, depth) {
		if (state.filter) return true;
		if (state.expanded.has(id)) return true;
		if (state.collapsed.has(id)) return false;
		return depth < 2;
	}

	function matches(node) {
		return node.name.toLowerCase().includes(state.filter) || node.cls.toLowerCase().includes(state.filter);
	}

	function flatten() {
		const out = [];
		const visit = (node, depth, setsize, pos) => {
			const kids = [];
			if (node.children.length) kids.push(...node.children.map(child => ({ child })));
			const group = node.constraints.length ? { id: `${node.id}:constraints`, label: `Constraints (${node.constraints.length})`, items: node.constraints } : undefined;
			const hasKids = kids.length > 0 || Boolean(group) || node.links.length > 0;
			const row = { id: node.id, depth, node, hasKids, setsize, pos, kind: 'node' };
			if (state.filter) {
				const start = out.length;
				out.push(row);
				kids.forEach((entry, index) => visit(entry.child, depth + 1, kids.length, index + 1));
				const keep = matches(node) || out.length > start + 1;
				if (!keep) out.length = start;
				return;
			}
			out.push(row);
			if (!hasKids || !isOpen(node.id, depth)) return;
			kids.forEach((entry, index) => visit(entry.child, depth + 1, kids.length, index + 1));
			for (const link of node.links) out.push({ id: link.id, depth: depth + 1, link, kind: 'link' });
			if (group && isOpen(group.id, depth + 1)) {
				out.push({ id: group.id, depth: depth + 1, group, kind: 'group', hasKids: true, open: true });
				for (const item of group.items) out.push({ id: item.id, depth: depth + 2, constraint: item, kind: 'constraint' });
			} else if (group) {
				out.push({ id: group.id, depth: depth + 1, group, kind: 'group', hasKids: true, open: false });
			}
		};
		for (const id of state.order) {
			const scene = state.scenes.get(id);
			if (!scene) continue;
			const row = { id: `scene:${scene.id}`, depth: 0, scene, hasKids: scene.objects.length > 0, kind: 'scene' };
			const start = out.length;
			out.push(row);
			if (state.filter || isOpen(row.id, 0)) {
				scene.objects.forEach((object, index) => visit(object, 1, scene.objects.length, index + 1));
				if (state.filter && out.length === start + 1 && !scene.title.toLowerCase().includes(state.filter)) out.length = start;
			}
		}
		return out;
	}

	const pool = [];
	function rebuild() {
		rows = flatten();
		spacer.style.height = `${rows.length * ROW}px`;
		paint();
	}

	function labelOf(row) {
		switch (row.kind) {
			case 'scene': return row.scene.title + (row.scene.initial || row.scene.initialMenu ? '  (Initial)' : '');
			case 'node': return row.node.name;
			case 'link': return row.link.label;
			case 'group': return row.group.label;
			default: return row.constraint.label;
		}
	}

	function selectableId(row) {
		return row.kind === 'scene' ? row.scene.menu ?? row.scene.objects.find(o => o.kind === 'controller')?.id ?? row.scene.objects[0]?.id : row.kind === 'node' ? row.node.id : undefined;
	}

	function isSelected(row) {
		if (row.kind === 'scene') return selectableId(row) === state.selected && !state.selectedRow;
		return row.id === state.selected;
	}

	function paint() {
		const top = Math.max(0, Math.floor(tree.scrollTop / ROW) - 2);
		const count = Math.ceil(tree.clientHeight / ROW) + 5;
		const visible = rows.slice(top, top + count);
		while (pool.length < visible.length) pool.push(tree.appendChild(h('div', { class: 'row', role: 'treeitem' })));
		pool.forEach((node, index) => {
			const row = visible[index];
			if (!row) {
				node.hidden = true;
				return;
			}
			node.hidden = false;
			node.style.top = `${(top + index) * ROW}px`;
			node.className = `row ${row.kind}${row.node?.excluded || row.constraint?.isActive === false ? ' excluded' : ''}${isSelected(row) ? ' selected' : ''}${row.link?.broken || row.constraint?.broken ? ' broken' : ''}`;
			node.dataset.index = String(top + index);
			node.setAttribute('aria-level', String(row.depth + 1));
			node.setAttribute('aria-selected', String(isSelected(row)));
			if (row.hasKids) node.setAttribute('aria-expanded', String(row.kind === 'group' ? row.open : isOpen(row.id, row.depth) || Boolean(state.filter)));
			else node.removeAttribute('aria-expanded');
			if (row.pos) {
				node.setAttribute('aria-posinset', String(row.pos));
				node.setAttribute('aria-setsize', String(row.setsize));
			}
			const open = row.hasKids && (row.kind === 'group' ? row.open : isOpen(row.id, row.depth));
			node.replaceChildren(
				h('span', { style: { display: 'inline-block', width: `${row.depth * 12}px` } }),
				h('span', { class: 'twisty', text: row.hasKids ? (open ? '▾' : '▸') : '' }),
				badge(row),
				h('span', { class: 'name', title: labelOf(row), text: labelOf(row) }),
			);
		});
		const current = tree.querySelector('.row.selected:not([hidden])');
		if (current) tree.setAttribute('aria-activedescendant', current.id || (current.id = `row-${current.dataset.index}`));
	}

	tree.addEventListener('scroll', paint);
	new ResizeObserver(paint).observe(tree);

	function toggle(row, open) {
		const id = row.id;
		if (open) {
			state.collapsed.delete(id);
			state.expanded.add(id);
		} else {
			state.expanded.delete(id);
			state.collapsed.add(id);
		}
		rebuild();
	}

	function revealConstraint(id) {
		state.tab = 'size';
		const selected = state.inspect?.size;
		if ([...(selected?.constraints ?? []), ...(selected?.referencing ?? [])].some(c => c.id === id)) choose(state.selected, id);
		else activate({ kind: 'constraint', id, constraint: {} });
	}

	function activate(row) {
		const id = selectableId(row) ?? (row.kind === 'constraint' ? row.constraint.owner : undefined);
		state.selectedRow = row.kind === 'scene' ? row.id : undefined;
		if (row.kind === 'node' || row.kind === 'scene') choose(id);
		else if (row.kind === 'constraint' || row.kind === 'link') {
			const owner = ownerOf(row.id);
			if (owner) {
				state.tab = row.kind === 'constraint' ? 'size' : 'connections';
				choose(owner, row.id);
			}
		} else if (row.kind === 'group') toggle(row, !row.open);
	}

	// The node whose constraints or links hold `id`, found by walking the outline.
	function ownerOf(id) {
		for (const scene of state.scenes.values()) {
			const stack = [...scene.objects];
			while (stack.length) {
				const node = stack.pop();
				if (node.constraints.some(c => c.id === id) || node.links.some(l => l.id === id)) return node.id;
				stack.push(...node.children);
			}
		}
		return undefined;
	}

	function choose(id, focus) {
		if (compact.matches && !outlinePane.hidden) outlineButton.click();
		if (focus && inspectorPane.hidden) inspectorButton.click();
		if (id && state.selected !== id && !focus && state.tab === 'identity' && !state.manualTab) state.tab = 'attributes';
		if (state.selected !== id && !state.addFocus) {
			state.linkTarget = undefined;
			state.second = undefined;
		}
		state.selected = id;
		state.focus = focus;
		state.inspect = !focus && state.inspect?.id === id ? state.inspect : undefined;
		send({ type: 'select', id, connection: state.tab === 'connections' ? focus : undefined, constraint: state.tab === 'size' ? focus : undefined });
		revealInTree(id);
		paint();
		renderInspector();
		const selection = sceneOfId(id);
		canvas?.select?.(id, selection?.scene.id, selection?.node.tag);
	}

	function revealInTree(id) {
		for (const scene of state.scenes.values()) {
			const path = [];
			const find = (node, trail) => {
				if (node.id === id) return trail;
				for (const child of node.children) {
					const found = find(child, [...trail, node.id]);
					if (found) return found;
				}
				return undefined;
			};
			for (const object of scene.objects) {
				const trail = find(object, [`scene:${scene.id}`]);
				if (trail) {
					for (const ancestor of trail) {
						state.collapsed.delete(ancestor);
						state.expanded.add(ancestor);
					}
					rebuild();
					const index = rows.findIndex(row => row.id === id);
					if (index !== -1) {
						if (index * ROW < tree.scrollTop || (index + 1) * ROW > tree.scrollTop + tree.clientHeight) tree.scrollTop = Math.max(0, index * ROW - tree.clientHeight / 2);
						paint();
					}
					return path;
				}
			}
		}
		return undefined;
	}

	tree.addEventListener('click', event => {
		const node = event.target.closest('.row');
		if (!node) return;
		const row = rows[Number(node.dataset.index)];
		if (!row) return;
		if (event.target.closest('.twisty') && row.hasKids) toggle(row, !(row.kind === 'group' ? row.open : isOpen(row.id, row.depth)));
		else activate(row);
		tree.focus();
	});
	tree.addEventListener('dblclick', event => {
		const node = event.target.closest('.row');
		const row = node && rows[Number(node.dataset.index)];
		if (row?.kind === 'node') send({ type: 'reveal', id: row.node.id });
	});
	tree.addEventListener('keydown', event => {
		const index = Math.max(0, rows.findIndex(row => isSelected(row)));
		const row = rows[index];
		let next;
		if (event.key === 'ArrowDown') next = rows[Math.min(rows.length - 1, index + 1)];
		else if (event.key === 'ArrowUp') next = rows[Math.max(0, index - 1)];
		else if (event.key === 'Home') next = rows[0];
		else if (event.key === 'End') next = rows.at(-1);
		else if (event.key === 'ArrowRight' && row?.hasKids) {
			const open = row.kind === 'group' ? row.open : isOpen(row.id, row.depth);
			if (!open) toggle(row, true);
			else next = rows[index + 1];
		} else if (event.key === 'ArrowLeft' && row) {
			const open = row.hasKids && (row.kind === 'group' ? row.open : isOpen(row.id, row.depth));
			if (open) toggle(row, false);
			else next = [...rows.slice(0, index)].reverse().find(candidate => candidate.depth < row.depth);
		} else if (event.key === 'Enter' && row?.kind === 'node') send({ type: 'reveal', id: row.node.id });
		else return;
		event.preventDefault();
		if (next) {
			activate(next);
			const at = rows.indexOf(next);
			if (at * ROW < tree.scrollTop) tree.scrollTop = at * ROW;
			else if ((at + 1) * ROW > tree.scrollTop + tree.clientHeight) tree.scrollTop = (at + 1) * ROW - tree.clientHeight;
			paint();
		}
	});

	// Inspector

	const TABS = [['identity', 'Identity'], ['attributes', 'Attributes'], ['size', 'Size'], ['traits', 'Traits'], ['connections', 'Connections']];
	let inspectorSignature = '';
	const fieldSetters = new Map();

	const editFor = (field, id) => ({ id, field: field.id, revision: field.revision,
		...(field.variation ? { type: 'setVariation', key: field.variation } : { type: 'setField' }) });

	function hex(color) {
		const part = value => Math.round(Math.max(0, Math.min(1, value)) * 255).toString(16).padStart(2, '0');
		return `#${part(color.r)}${part(color.g)}${part(color.b)}`;
	}

	function colorControl(field, id, onChange) {
		const systems = globalThis.StoryboardColors?.names ?? [];
		const kind = h('select', { 'aria-label': `${field.label} kind` }, ...[['default', 'Default'], ['system', 'System'], ['named', 'Named'], ['rgb', 'Custom'], ['gray', 'Gray']].map(([value, label]) => h('option', { value, text: label })));
		const name = h('select', { 'aria-label': `${field.label} system color` }, ...systems.map(item => h('option', { value: item, text: item.replace(/Color$/, '') })));
		const named = h('input', { type: 'text', 'aria-label': `${field.label} color name`, placeholder: 'Asset name', list: 'color-names' });
		const picker = h('input', { type: 'color', 'aria-label': `${field.label} color` });
		const alpha = h('input', { type: 'number', min: '0', max: '1', step: '0.05', class: 'n', 'aria-label': `${field.label} alpha`, style: { width: '4em' } });
		let exact;
		const commit = event => {
			let value;
			if (event?.target === alpha && exact?.kind === kind.value) {
				// The color input only retains eight bits per component. Alpha does not change the channels.
				value = { ...exact, a: Number(alpha.value || 1) };
			} else if (kind.value === 'system') value = { kind: 'system', name: name.value };
			else if (kind.value === 'named') {
				if (!named.value.trim()) { named.focus(); return; }
				value = { kind: 'named', name: named.value.trim() };
			} else if (kind.value === 'rgb') {
				const m = /^#(..)(..)(..)$/.exec(picker.value);
				value = { kind: 'rgb', r: parseInt(m[1], 16) / 255, g: parseInt(m[2], 16) / 255, b: parseInt(m[3], 16) / 255, a: Number(alpha.value || 1) };
			} else if (kind.value === 'gray') {
				const m = /^#(..)/.exec(picker.value);
				value = { kind: 'gray', w: parseInt(m[1], 16) / 255, a: Number(alpha.value || 1) };
			} else value = { kind: 'default' };
			exact = value;
			if (onChange) onChange(value);
			else send({ ...editFor(field, id), value });
		};
		const show = () => {
			name.hidden = kind.value !== 'system';
			named.hidden = kind.value !== 'named';
			picker.hidden = kind.value !== 'rgb' && kind.value !== 'gray';
			alpha.hidden = picker.hidden;
		};
		kind.onchange = () => { show(); if (kind.value === 'rgb' && !picker.value) picker.value = '#000000'; commit(); };
		name.onchange = commit;
		named.onchange = commit;
		picker.onchange = commit;
		alpha.onchange = commit;
		const set = value => {
			const v = value ?? { kind: 'default' };
			kind.value = v.kind;
			exact = v.kind === 'rgb' ? { kind: v.kind, r: v.r, g: v.g, b: v.b, a: v.a } : v.kind === 'gray' ? { kind: v.kind, w: v.w, a: v.a } : undefined;
			if (v.kind === 'named') named.value = v.name;
			if (v.kind === 'system') name.value = v.name;
			if (v.kind === 'rgb') { picker.value = hex(v); alpha.value = String(v.a); }
			if (v.kind === 'gray') { picker.value = hex({ r: v.w, g: v.w, b: v.w }); alpha.value = String(v.a); }
			show();
		};
		set(field.value);
		return { node: h('div', { class: 'value' }, kind, name, named, picker, alpha), set };
	}

	function fontControl(field, id) {
		const kind = h('select', { 'aria-label': `${field.label} kind` }, ...[['default', 'Default'], ['system', 'System'], ['boldSystem', 'System Bold'], ['italicSystem', 'System Italic'], ['style', 'Text Style'], ['custom', 'Custom']].map(([value, label]) => h('option', { value, text: label })));
		const size = h('input', { type: 'number', min: '1', max: '1000', step: '1', class: 'n', 'aria-label': `${field.label} size`, style: { width: '4.5em' } });
		const style = h('select', { 'aria-label': `${field.label} text style` }, ...['Title0', 'Title1', 'Title2', 'Title3', 'Headline', 'Subhead', 'Body', 'Callout', 'Footnote', 'Caption1', 'Caption2'].map(item => h('option', { value: `UICTFontTextStyle${item}`, text: item.replace('Title0', 'Large Title').replace(/(\D)(\d)$/, '$1 $2') })));
		const custom = h('input', { type: 'text', placeholder: 'Font name', 'aria-label': `${field.label} name`, maxlength: '100' });
		let weight;
		const commit = () => {
			let value = { kind: kind.value };
			if (kind.value === 'system' && weight) value.weight = weight;
			if (['system', 'boldSystem', 'italicSystem'].includes(kind.value)) value.size = Number(size.value || 17);
			if (kind.value === 'style') value.style = style.value;
			if (kind.value === 'custom') { value.name = custom.value; value.size = Number(size.value || 17); }
			send({ ...editFor(field, id), value });
		};
		const show = () => {
			size.hidden = !['system', 'boldSystem', 'italicSystem', 'custom'].includes(kind.value);
			style.hidden = kind.value !== 'style';
			custom.hidden = kind.value !== 'custom';
		};
		for (const control of [kind, size, style, custom]) control.onchange = () => {
			show();
			if (kind.value === 'custom' && !custom.value.trim()) custom.focus();
			else commit();
		};
		const set = value => {
			const v = value ?? { kind: 'default' };
			kind.value = v.kind;
			weight = v.weight;
			if (v.size !== undefined) size.value = String(v.size);
			if (v.style) style.value = v.style;
			if (v.name) custom.value = v.name;
			show();
		};
		set(field.value);
		return { node: h('div', { class: 'value' }, kind, size, style, custom), set };
	}

	function fieldControl(field, id) {
		const base = { id: `f-${field.id}`, 'aria-label': field.label, disabled: field.disabled, title: field.reason };
		switch (field.multiline ? 'text' : field.type) {
			case 'bool': {
				const input = h('input', { ...base, type: 'checkbox', onchange: () => send({ ...editFor(field, id), value: input.checked }) });
				return { node: h('div', { class: 'value' }, input), set: value => { input.checked = Boolean(value); }, focusable: input };
			}
			case 'enum': {
				const input = h('select', { ...base, onchange: () => send({ ...editFor(field, id), value: input.value }) }, !field.required && h('option', { value: '', text: field.optionalEmpty ? '' : '(Default)' }), ...field.values.map(value => h('option', { value, text: field.labels?.[value] ?? value.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/^./, c => c.toUpperCase()) })));
				return { node: h('div', { class: 'value' }, input), set: value => { input.value = value ?? ''; }, focusable: input };
			}
			case 'number':
			case 'int': {
				const input = h('input', { ...base, type: 'number', step: field.type === 'int' ? '1' : field.step ?? 'any', min: field.min, max: field.max, onchange: () => { if (input.value !== '') send({ ...editFor(field, id), value: Number(input.value) }); } });
				return { node: h('div', { class: 'value' }, input), set: value => { input.value = value === undefined ? '' : String(value); }, focusable: input };
			}
			case 'text': {
				let endings;
				const input = h('textarea', { ...base, rows: field.multiline ? 2 : 3, maxlength: 100000, onchange: () => {
					// HTML normalizes CR and CRLF, including XML character references, to LF.
					let i = 0;
					const value = endings ? input.value.replace(/\n/g, () => endings[i++] ?? endings[0]) : input.value;
					send({ ...editFor(field, id), value });
				} });
				const set = value => {
					input.value = value ?? '';
					endings = value?.includes('\r') ? value.match(/\r\n?|\n/g) : undefined;
				};
				return { node: h('div', { class: 'value' }, input), set, focusable: input };
			}
			case 'color': return colorControl(field, id);
			case 'font': return fontControl(field, id);
			case 'insets': {
				const margins = field.id === 'layoutMargins';
				const sides = ['top', 'leading', 'bottom', 'trailing'];
				const inputs = sides.map(() => h('input', { type: 'number', step: 'any', class: 'n', onchange: commit }));
				const labels = inputs.map(input => h('label', {}, h('span'), input));
				const mode = h('select', { onchange: () => { display(); commit(); } },
					h('option', { value: '', text: field.variation ? 'Inherit' : 'Default' }),
					margins ? [h('option', { value: 'directional', text: 'Language Directional' }), h('option', { value: 'fixed', text: 'Fixed' })] :
						h('option', { value: 'custom', text: 'Custom' }));
				function display() {
					const directional = margins ? mode.value === 'directional' : field.directional;
					const names = ['Top', directional ? 'Leading' : 'Left', 'Bottom', directional ? 'Trailing' : 'Right'];
					labels.forEach((label, i) => {
						label.hidden = !mode.value;
						label.firstChild.textContent = names[i];
						inputs[i].setAttribute('aria-label', field.label + ' ' + names[i]);
					});
				}
				function commit() {
					if (!mode.value) {
						if (field.variation) send({ type: 'removeVariation', key: field.variation, id, field: field.id, revision: field.revision });
						else send({ ...editFor(field, id), value: '' });
						return;
					}
					const value = Object.fromEntries(sides.map((side, i) => [side, Number(inputs[i].value || 0)]));
					if (margins) value.mode = mode.value;
					send({ ...editFor(field, id), value });
				}
				function set(value) {
					mode.value = !value ? '' : margins ? value.mode ?? 'directional' : 'custom';
					inputs.forEach((input, i) => { input.value = String(value?.[sides[i]] ?? 0); });
					display();
				}
				return { node: h('div', { class: 'value' }, mode, ...labels), set, focusable: mode };
			}
			default: {
				const input = h('input', { ...base, type: 'text', list: /image$/i.test(field.id) ? 'image-names' : undefined, maxlength: '10000', onchange: () => send({ ...editFor(field, id), value: input.value }) });
				return { node: h('div', { class: 'value' }, input), set: value => { input.value = value ?? ''; }, focusable: input };
			}
		}
	}

	function fieldRow(field, id) {
		field = { ...field, revision: state.inspect?.revision };
		const control = fieldControl(field, id);
		control.field = field;
		control.set(field.value);
		if (!field.variation) fieldSetters.set(field.id, control);
		const element = control.focusable ?? control.node.querySelector('select, input, textarea');
		if (field.addMenuCommand) {
			const label = `Add Command to ${field.label}`;
			control.node.append(h('button', { class: 'quiet add-command', text: '+', title: label, 'aria-label': label,
				onclick: () => send({ type: 'addMenuCommand', id, field: field.id, revision: field.revision }) }));
		}
		element.id = field.variation ? `variant-${id}-${field.id}` : `f-${field.id}`;
		if (field.appendOnly) {
			element.title = 'Increase the count here. To remove an item, select it in the outline and choose Delete.';
			control.node.append(h('button', { class: 'quiet', text: '+', title: `Add to ${field.label}`, 'aria-label': `Add to ${field.label}`,
				disabled: field.disabled || field.value >= field.max, onclick: () => send({ ...editFor(field, id), value: field.value + 1 }) }));
		}
		const row = h('div', { class: `field ${field.multiline ? 'text' : field.type}` }, h('label', { for: element.id, text: field.label }), control.node);
		if (field.reason) row.append(h('span', { class: 'hint', text: field.reason }));
		row.dataset.field = field.id;
		return row;
	}

	function frameEditor(data) {
		const frame = data.size.frame;
		if (!frame) return h('div', { class: 'hint', text: 'This object has no frame.' });
		const inputs = ['x', 'y', 'width', 'height'].map(name => {
			const input = h('input', { type: 'number', step: 'any', value: String(frame[name]), 'aria-label': name, onchange: () => { if (input.value !== '') send({ type: 'setFrame', id: data.id, revision: data.revision, [name]: Number(input.value) }); } });
			fieldSetters.set(`frame.${name}`, { set: value => { input.value = String(value); }, focusable: input });
			return h('label', {}, name === 'width' ? 'W' : name === 'height' ? 'H' : name.toUpperCase(), input);
		});
		return h('div', {}, h('div', { class: 'frame' }, ...inputs), h('div', { class: 'hint', text: data.size.fixedFrame ? 'Fixed frame with autoresizing.' : 'Auto Layout uses constraints at runtime. These values are the saved frame.' }));
	}

	const constraintEditor = globalThis.StoryboardConstraints({ h, send, state, choose });

	const constraintAdder = globalThis.StoryboardConstraintAdder({ h, state, send, sceneOfId, pair });

	function pair(id, other) {
		const source = sceneOfId(id);
		const target = other && sceneOfId(other);
		if (!source || id === other || source.node.reference) return;
		const across = target && source.scene !== target.scene;
		const controller = across && source.node.kind === 'controller';
		if (!controller && (source.node.kind !== 'view' || !source.node.frame)) return;
		const targetController = across && target.scene.objects.find(o => o.kind === 'controller');
		if (across && (!targetController || state.meta.launchScreen)) return;
		if (other && !across && (target?.node.kind !== 'view' || !target.node.frame)) return;
		state.tab = across ? 'connections' : 'size';
		state.manualTab = true;
		state.linkTarget = targetController?.id;
		state.second = across ? undefined : other;
		state.addFocus = across ? 'segue-kind' : 'constraint-new-kind';
		if (inspectorPane.hidden) inspectorButton.click();
		choose(id);
	}


	const connectionSections = globalThis.StoryboardConnections({ h, send, state, choose });
	const runtime = globalThis.StoryboardRuntime({ h, send, colorControl });

	const className = (key, axis) => key.includes(axis + 'Class=compact') ? 'compact' : key.includes(axis + 'Class=regular') ? 'regular' : 'any';
	const classLabel = key => ['width', 'height'].map(axis => {
		const value = className(key, axis);
		return `${value[0].toUpperCase() + value.slice(1)} ${axis[0].toUpperCase() + axis.slice(1)}`;
	}).join(' · ');

	function refreshTraits() {
		const key = state.previewKey || state.deviceKey;
		if (key && key !== state.activeKey) {
			state.activeKey = key;
			send({ type: 'traits', widthClass: className(key, 'width'), heightClass: className(key, 'height') });
		}
		if (state.tab === 'traits') renderInspector(true);
	}

	function traitSections(data) {
		if (!data.variationKeys?.length) return [h('div', { class: 'hint', text: 'This document does not use size classes.' })];
		const key = state.activeKey || 'default';
		const owners = [data, ...(data.size?.constraints ?? []), ...(data.size?.referencing ?? [])];
		const fields = owners.flatMap(owner => owner.variationFields ?? []);
		const count = key => fields.filter(f => f.overrides.some(o => o.key === key)).length;
		const picker = h('select', { 'aria-label': 'Size Class', onchange: () => {
			state.previewKey = picker.value;
			refreshTraits();
			inspectorPane.querySelector('[aria-label="Size Class"]')?.focus();
		} }, h('option', { value: '', text: 'Follow Device' }), ...['default', ...data.variationKeys].map(value => {
			const n = count(value);
			return h('option', { value, text: classLabel(value) + (n ? ` (${n})` : '') });
		}));
		picker.value = state.previewKey ?? '';
		const out = [h('div', { class: 'section traits' }, h('h3', { text: 'Size Class' }), picker,
			h('div', { class: 'hint', text: key === 'default' ? 'Base values are in Attributes and Size.' : classLabel(key) + ' · ' + (count(key) === 1 ? '1 override' : count(key) + ' overrides') }))];
		for (const owner of owners) {
			const rows = [];
			for (const field of owner.variationFields ?? []) {
				if (key === 'default' && field.id !== 'installed') continue;
				const exact = field.overrides.find(o => o.key === key);
				const inherited = key.includes('-') ? key.split('-').reverse().map(k => field.overrides.find(o => o.key === k)).find(Boolean) : null;
				const value = (exact ?? inherited)?.value ?? field.value;
				const row = fieldRow({ ...field, value, variation: key }, owner.id);
				if (exact) {
					row.classList.add('overridden');
					row.append(h('button', { class: 'quiet reset', text: 'Reset', title: 'Remove This Override', 'aria-label': `Reset ${field.label}`,
						onclick: () => send({ type: 'removeVariation', id: owner.id, revision: data.revision, key, field: field.id }) }));
				} else if (inherited) row.title = 'Inherited from ' + classLabel(inherited.key);
				rows.push(row);
			}
			if (rows.length) out.push(h('div', { class: 'section', 'data-id': owner.id }, h('h3', { text: owner === data ? data.cls : owner.label }), ...rows));
		}
		if (!fields.length) out.push(h('div', { class: 'hint', text: 'No size-dependent attributes for this object.' }));
		return out;
	}

	function appearancePicker(data) {
		const { bar } = data;
		const selects = {};
		function select(key, label, options) {
			const input = selects[key] = h('select', { id: `appearance-${key}`, onchange: () => {
				const { mode, part, state } = selects;
				send({ type: 'select', id: data.id, bar: { mode: mode.value, part: part.value, state: state.value } });
			} }, ...options.map(value => h('option', { value, text: value, selected: bar[key] === value })));
			return h('label', {}, h('span', { text: label }), input);
		}
		return h('div', { class: 'appearance-picker', role: 'group', 'aria-label': 'Bar Appearance' },
			select('mode', 'Appearance', bar.modes), select('part', data.tag === 'tabBar' ? 'Layout' : 'Item', bar.parts), select('state', 'State', bar.states));
	}

	function renderTab(data) {
		const out = [];
		if (state.tab === 'identity') {
			out.push(h('div', { class: 'section' }, h('h3', { text: 'Identity' }), ...data.identity.map(field => fieldRow(field, data.id))));
			const actions = [h('button', { text: 'Show in Text', onclick: () => send({ type: 'reveal', id: data.id }) })];
			if (data.initial !== undefined) {
				const fixed = state.meta.launchScreen && data.initial;
				actions.unshift(h('label', { title: fixed ? 'A launch screen needs an initial controller.' : undefined }, h('input', {
					type: 'checkbox', checked: data.initial, disabled: fixed, 'aria-label': 'Is Initial View Controller',
					onchange: event => send({ type: 'setInitial', id: data.id, initial: event.target.checked }),
				}), ' Is Initial View Controller'));
			}
			out.push(h('div', { class: 'section' }, h('div', { class: 'field' }, h('span'), h('div', { class: 'value' }, ...actions))));
			if (data.canHaveRuntime) out.push(runtime.identity(data));
		} else if (state.tab === 'attributes') {
			if (data.inspectables?.length) out.push(runtime.custom(data));
			if (data.table) {
				const { current, modes, reason } = data.table;
				const select = h('select', { id: 'f-dataMode', disabled: modes.length < 2, onchange: () => {
					const mode = select.value;
					select.value = current;
					if (mode !== current) send({ type: 'changeTableMode', id: data.id, mode });
				} }, ...modes.map(mode => h('option', { value: mode, selected: mode === current, text: mode === 'static' ? 'Static Cells' : 'Dynamic Prototypes' })));
				out.push(h('div', { class: 'section' }, h('h3', { text: 'Table Content' }),
					h('div', { class: 'field', 'data-field': 'dataMode' }, h('label', { for: select.id, text: 'Content' }), h('div', { class: 'value' }, select)),
					h('div', { class: 'hint', text: reason ?? (current === 'static' ? 'Add sections to the table and cells to a section.' : 'Add reusable cells from the Object Library.') })));
			}
			if (data.generic && !data.inspectables?.length) out.push(h('div', { class: 'hint', text: `${data.cls} has no editable attributes here. Edit it in the text editor.` }));
			let picker;
			for (const section of data.sections) {
				if (!picker && data.bar && section.bar) {
					picker = appearancePicker(data);
					out.push(picker);
				}
				out.push(h('div', { class: 'section' }, h('h3', { text: section.name }), ...section.fields.map(field => fieldRow(field, data.id))));
			}
		} else if (state.tab === 'traits') {
			out.push(...traitSections(data));
		} else if (state.tab === 'size') {
			if (!data.size) out.push(h('div', { class: 'hint', text: 'This object has no size.' }));
			else {
				if (data.size.frame) out.push(h('div', { class: 'section' }, h('h3', { text: 'Frame' }), frameEditor(data)));
				if (data.size.fields.length) out.push(h('div', { class: 'section' }, h('h3', { text: 'Layout' }), ...data.size.fields.map(field => fieldRow(field, data.id))));
				if (data.kind === 'view' && data.size.frame) out.push(h('div', { class: 'section' }, h('h3', { text: 'Add Constraint' }), constraintAdder(data)));
				out.push(h('div', { class: 'section' }, h('h3', { text: 'Constraints' }), data.size.constraints.length ? data.size.constraints.map(constraintEditor) : h('div', { class: 'hint', text: 'No constraints of its own.' })));
				if (data.size.referencing.length) out.push(h('div', { class: 'section' }, h('h3', { text: 'Referenced by' }), ...data.size.referencing.map(constraintEditor)));
			}
		} else {
			out.push(...connectionSections(data));
		}
		return out;
	}

	function signature(data) {
		return JSON.stringify([state.tab, data.id, data.table, data.bar, data.tag === 'menu' && data.revision, state.tab === 'traits' && [data.revision, data.variationFields], data.sections.map(s => s.fields.map(f => f.type === 'enum' ? [f.id, f.values, f.labels] : f.appendOnly ? [f.id, f.min, f.max] : f.multiline ? [f.id, 'multiline'] : f.id)), state.tab === 'size' && [data.size?.fields.map(f => [f.id, f.disabled, f.reason]), data.size?.guides], data.size?.constraints, data.size?.referencing, data.runtime, data.customClass, data.inspectables,
			(state.tab === 'identity' || state.tab === 'size' || data.inspectables?.length) && data.revision, state.tab === 'connections' && [data.revision, data.connections.selected], data.initial]);
	}

	// An unrelated save can arrive while typing. Rebase only if the original value
	// is unchanged and the field cannot point at a different segment or text run.
	function canKeepDraft(previous, field, revision) {
		return previous && field && previous.type === field.type && previous.multiline === field.multiline &&
			(previous.revision === revision || (!previous.indexed && !field.indexed &&
				JSON.stringify(previous.value) === JSON.stringify(field.value)));
	}

	function applyValues(data) {
		const all = [...data.identity, ...data.sections.flatMap(s => s.fields), ...(data.size?.fields ?? [])];
		for (const field of all) {
			const control = fieldSetters.get(field.id);
			if (!control) continue;
			const keep = control.node.contains(document.activeElement) && canKeepDraft(control.field, field, data.revision);
			Object.assign(control.field, { revision: data.revision, value: field.value, indexed: field.indexed });
			if (!keep) control.set(field.value);
		}
		for (const name of ['x', 'y', 'width', 'height']) {
			const control = fieldSetters.get(`frame.${name}`);
			if (control && data.size?.frame && control.focusable !== document.activeElement) control.set(data.size.frame[name]);
		}
	}

	const folded = new Set();
	let currentPanel, currentRevision;
	function renderInspector(force, reset) {
		canvas?.highlightConstraint();
		const data = state.inspect;
		if (!data || data.id !== state.selected) {
			inspectorSignature = '';
			fieldSetters.clear();
			inspectorPane.replaceChildren(h('div', { class: 'empty', text: state.selected ? 'Loading...' : 'Select an object in the outline or on the canvas.' }));
			return;
		}
		const sameRevision = currentRevision === data.revision;
		currentRevision = data.revision;
		const sig = signature(data);
		if (sig === inspectorSignature && !force && !state.focus && !state.addFocus) {
			const name = inspectorPane.querySelector('.head strong');
			if (name) name.title = name.textContent = data.name;
			applyValues(data);
			return;
		}
		inspectorSignature = sig;
		const focusedId = document.activeElement?.closest('[data-field]')?.dataset.field;
		const previous = fieldSetters.get(focusedId)?.field;
		fieldSetters.clear();
		const tabs = h('div', { role: 'tablist', 'aria-label': 'Inspector' }, ...TABS.map(([id, label]) => h('button', { role: 'tab', id: `tab-${id}`, 'aria-controls': 'inspector-panel', 'aria-selected': String(state.tab === id), tabindex: state.tab === id ? '0' : '-1', text: label, onclick: () => { state.manualTab = true; state.tab = id; renderInspector(); inspectorPane.querySelector(`#tab-${id}`)?.focus(); } })));
		tabs.addEventListener('keydown', event => {
			const index = TABS.findIndex(([id]) => id === state.tab);
			const next = event.key === 'Home' ? 0 : event.key === 'End' ? TABS.length - 1 : event.key === 'ArrowRight' ? (index + 1) % TABS.length : event.key === 'ArrowLeft' ? (index + TABS.length - 1) % TABS.length : -1;
			if (next === -1) return;
			state.manualTab = true;
			state.tab = TABS[next][0];
			event.preventDefault();
			renderInspector();
			inspectorPane.querySelector(`#tab-${state.tab}`)?.focus();
		});
		const scope = `${data.id}:${state.tab}`;
		const samePanel = scope === currentPanel;
		const filter = samePanel ? inspectorPane.querySelector('.property-search')?.value : '';
		const active = samePanel && inspectorPane.contains(document.activeElement) ? document.activeElement : undefined;
		const scroll = samePanel ? inspectorPane.querySelector('[role="tabpanel"]')?.scrollTop ?? 0 : 0;
		currentPanel = scope;
		const panel = h('div', { id: 'inspector-panel', role: 'tabpanel', 'aria-labelledby': `tab-${state.tab}` }, ...renderTab(data));
		for (const section of panel.querySelectorAll(':scope > .section')) {
			const heading = section.querySelector('h3');
			if (!heading) continue;
			const name = heading.textContent;
			const key = `${data.tag}:${state.tab}:${name}`;
			const toggle = h('button', { class: 'fold', text: name });
			const update = () => {
				section.classList.toggle('folded', folded.has(key));
				toggle.setAttribute('aria-expanded', String(!folded.has(key)));
			};
			toggle.onclick = () => {
				if (folded.has(key)) folded.delete(key);
				else folded.add(key);
				update();
			};
			heading.replaceChildren(toggle);
			update();
		}
		const search = h('input', { class: 'property-search', type: 'search', 'aria-label': 'Filter Properties', placeholder: 'Filter properties' });
		const noResults = h('p', { class: 'empty', text: 'No matching properties.', hidden: true });
		search.addEventListener('input', () => {
			const term = search.value.trim().toLowerCase();
			panel.classList.toggle('searching', Boolean(term));
			for (const section of panel.querySelectorAll('.section')) {
				const match = section.querySelector('h3')?.textContent.toLowerCase().includes(term);
				const fields = [...section.querySelectorAll('.field')];
				for (const field of fields) field.hidden = !match && ![field.dataset.field, field.querySelector('label')?.textContent].join(' ').toLowerCase().includes(term);
				section.hidden = !match && (fields.length ? fields.every(field => field.hidden) : !section.textContent.toLowerCase().includes(term));
			}
			noResults.hidden = !term || Boolean(panel.querySelector('.section:not([hidden])'));
		});
		panel.append(noResults);
		const head = h('div', { class: 'head' }, h('strong', { title: data.name, text: data.name }), h('span', { class: 'cls', text: data.cls }));
		inspectorPane.replaceChildren(head, tabs);
		if (state.tab === 'attributes' && (!data.generic || data.inspectables?.length)) inspectorPane.append(search);
		inspectorPane.append(panel);
		if (filter && search.isConnected) {
			search.value = filter;
			search.dispatchEvent(new Event('input'));
		}
		if (active && !state.focus && !state.addFocus) {
			const next = active.classList.contains('property-search') ? search : active.id && document.getElementById(active.id);
			if (next && next.tagName === active.tagName && (sameRevision || next === search || canKeepDraft(previous, fieldSetters.get(focusedId)?.field, data.revision))) {
				const rejected = reset === true || (reset && reset === focusedId);
				if ((!rejected || next === search) && next.matches('input, textarea') && next.type === active.type && !['checkbox', 'color'].includes(next.type)) {
					next.value = active.value;
					if (active.selectionStart !== null) next.setSelectionRange(active.selectionStart, active.selectionEnd);
				}
				next.focus({ preventScroll: true });
			}
		}
		panel.scrollTop = scroll;
		if (state.focus || state.addFocus) {
			const target = state.addFocus ? document.getElementById(state.addFocus) : panel.querySelector(`[data-id="${CSS.escape(state.focus)}"]`);
			target?.closest('.section.folded')?.querySelector('.fold')?.click();
			if (state.addFocus) target?.focus({ preventScroll: true });
			const region = state.addFocus ? target?.closest('.section') : target;
			region?.scrollIntoView({ block: region.offsetHeight > panel.clientHeight ? 'start' : 'nearest' });
			target?.classList.add('focused');
			state.focus = state.addFocus = undefined;
		}
		applyValues(data);
	}

	// Messages from the extension

	let canvas;
	function showError(message) {
		state.error = message;
		main.replaceChildren(h('div', { class: 'message error', role: 'alert' }, h('div', { text: `This file cannot be opened as a storyboard: ${message}` }), h('div', { text: 'The file was left as it is.' }), h('button', { class: 'secondary', text: 'Open as Text', onclick: () => send({ type: 'openText' }) })));
	}

	function setTitle() {
		const meta = state.meta;
		if (!meta) return;
		const kind = meta.launchScreen ? 'Launch Screen' : meta.kind === 'storyboard' ? 'Storyboard' : 'XIB';
		launchNote.hidden = !meta.launchScreen;
		if (meta.launchScreen) {
			launchNote.replaceChildren(h('span', { text: 'Launch screens support static content. Custom classes, actions, outlets and segues are unavailable.' }));
			for (const issue of meta.limitations ?? []) launchNote.append(h('button', { class: 'quiet', text: issue.message, onclick: () => choose(issue.id) }));
		}
		for (const key of ['image', 'color']) {
			const id = `${key}-names`;
			document.getElementById(id)?.remove();
			app.append(h('datalist', { id }, ...(meta.resources?.[key + 's'] ?? []).map(value => h('option', { value }))));
		}
		title.textContent = `${kind}${meta.platform === 'ios' ? '' : ` (${meta.platform})`}`;
	}

	window.addEventListener('message', event => {
		const message = event.data;
		if (!message || typeof message !== 'object') return;
		switch (message.type) {
			case 'init': {
				if (state.error) location.reload();
				state.scenes.clear();
				state.order = [];
				state.meta = message;
				state.activeKey = undefined;
				globalThis.StoryboardColors = { names: Object.keys(message.colors), table: message.colors };
				setTitle();
				main.classList.toggle('no-canvas', !message.supported);
				canvas?.init?.(state, { send, choose });
				break;
			}
			case 'assets':
				canvas?.setAssets(message);
				break;
			case 'scenes': {
				for (const scene of message.scenes) {
					state.scenes.set(scene.id, scene);
					if (!state.order.includes(scene.id)) state.order.push(scene.id);
				}
				rebuild();
				canvas?.update?.(message.scenes, []);
				break;
			}
			case 'patch': {
				state.meta = { ...state.meta, ...message };
				setTitle();
				for (const scene of message.scenes) state.scenes.set(scene.id, scene);
				for (const id of message.remove) state.scenes.delete(id);
				state.order = message.order ?? state.order.filter(id => state.scenes.has(id));
				for (const scene of message.scenes) if (!state.order.includes(scene.id)) state.order.push(scene.id);
				rebuild();
				canvas?.update?.(message.scenes, message.remove, state.meta);
				break;
			}
			case 'inspect':
				if (message.id === state.selected) {
					state.inspect = message.data ?? undefined;
					canvas?.refreshLibrary();
					if ((message.data?.generic || message.data?.tag === 'gestureRecognizer' && !message.data.identity.some(f => f.id === 'customClass' && f.value)) && state.tab === 'attributes' && !state.manualTab) state.tab = 'identity';
					if (!message.data) state.selected = undefined;
					renderInspector(Boolean(message.reset), message.reset);
				}
				break;
			case 'issues': {
				issuesPane.hidden = message.issues.length === 0;
				issuesPane.replaceChildren(h('div', { class: 'head', text: `Issues (${message.issues.length})` }), h('ul', { class: 'list' }, ...message.issues.map(issue => h('li', { class: issue.severity === 'error' ? 'broken' : '' }, h('button', { class: 'icon', text: issue.severity, disabled: !issue.objects.length, onclick: () => issue.objects.length && choose(issue.objects[0]) }), h('span', { class: 'text', title: issue.message, text: issue.message })))));
				setTitle();
				if (message.issues.length === 0) title.textContent += ' · Validated';
				break;
			}
			case 'focus':
				requestAnimationFrame(() => {
					if (message.constraint) revealConstraint(message.id);
					else choose(message.id);
				});
				break;
			case 'rendering':
				canvas?.rendering?.(message);
				break;
			case 'rendered':
				canvas?.rendered?.(message);
				break;
			case 'error':
				showError(message.message);
				break;
			default:
		}
	});

	// The controller of the scene an object is in, and the view a new object goes into (the object itself when it can hold views).
	function sceneOfId(id) {
		for (const scene of state.scenes.values()) {
			const stack = [...scene.objects];
			while (stack.length) {
				const node = stack.pop();
				if (node.id === id) return { scene, node };
				stack.push(...node.children);
			}
		}
		return undefined;
	}
	const api = {
		state, tools, send, badge, h, choose: id => choose(id),
		chooseMenuField: (id, field) => {
			if (inspectorPane.hidden) inspectorButton.click();
			const search = inspectorPane.querySelector('.property-search');
			if (search) search.value = '';
			state.tab = 'attributes';
			state.addFocus = 'f-' + field;
			choose(id);
		},
		deviceTraits: key => {
			if (key !== state.deviceKey) state.previewKey = undefined;
			state.deviceKey = key;
			refreshTraits();
		},
		sceneOf: id => sceneOfId(id)?.scene,
		controllerOf: id => sceneOfId(id)?.scene.objects.find(o => o.kind === 'controller')?.id,
		revealConstraint,
		pair, secondary: id => state.selected ? pair(state.selected, id) : choose(id),
	};
	canvas = globalThis.StoryboardCanvas?.create(canvasPane, api);
	if (!canvas) canvasPane.append(h('div', { class: 'message', text: 'The canvas is not available.' }));
	renderInspector();
	send({ type: 'ready' });
})();
