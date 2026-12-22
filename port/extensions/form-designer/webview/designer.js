'use strict';
// The page: toolbar, palette, outline, canvas and inspector. It keeps only what is on the screen; the form is the host's.
(() => {
	const vscode = acquireVsCodeApi();
	const { build, icon, el } = window.FormDraw;
	const send = message => vscode.postMessage(message);
	const state = { zoom: 1, tab: 'properties', snap: true, closed: [], ...(vscode.getState() ?? {}) };
	const save = () => vscode.setState(state);
	const mac = document.body.dataset.mac === 'true';
	const GRID = 8, NEAR = 5;

	let data, view, palette = [], known = new Set(), selected = [], armed, clipboard = [], message;
	const pages = new Map(), folded = new Set(state.closed);

	const app = el('div'), toolbar = el('div'), main = el('div');
	app.id = 'app'; toolbar.id = 'toolbar'; main.id = 'main';
	const left = el('div', 'pane left'), center = el('div', 'center'), right = el('div', 'pane right');
	const banner = el('div', 'banner'), scroller = el('div', 'scroller'), space = el('div', 'space'), stage = el('div', 'stage'), overlay = el('div', 'overlay'), tray = el('div', 'tray');
	banner.hidden = tray.hidden = true;
	banner.setAttribute('role', 'alert');
	scroller.tabIndex = 0;
	scroller.setAttribute('role', 'application');
	scroller.setAttribute('aria-label', 'Form');
	space.append(stage, overlay);
	scroller.append(space);
	center.append(banner, scroller, tray);
	main.append(left, center, right);
	app.append(toolbar, main);
	document.body.append(app);
	const inspector = window.FormInspector.create({ pane: right, send, state, save });

	// Toolbar.
	const button = (text, title, run, cls) => { const node = el('button', cls ?? 'tool', text); node.title = title; node.setAttribute('aria-label', title); node.addEventListener('click', run); return node; };
	const glyph = (path, title, run) => {
		const node = button('', title, run);
		const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg'), shape = document.createElementNS('http://www.w3.org/2000/svg', 'path');
		svg.setAttribute('viewBox', '0 0 16 16'); svg.setAttribute('aria-hidden', 'true'); shape.setAttribute('d', path); svg.append(shape); node.append(svg);
		return node;
	};
	const kindLabel = el('span', 'kind'), titleLabel = el('span', 'title');
	const aligns = [
		glyph('M2.500 2v12M5 4.500h8M5 9.500h5', 'Align Left', () => align('left')), glyph('M8 2v12M4 4.500h8M5.500 9.500h5', 'Align Centers', () => align('center')), glyph('M13.500 2v12M3 4.500h8M6 9.500h5', 'Align Right', () => align('right')),
		glyph('M2 2.500h12M4.500 5v8M9.500 5v5', 'Align Top', () => align('top')), glyph('M2 8h12M4.500 4v8M9.500 5.500v5', 'Align Middles', () => align('middle')), glyph('M2 13.500h12M4.500 3v8M9.500 6v5', 'Align Bottom', () => align('bottom')),
		glyph('M2 4h12v3H2zM2 9h12v3H2z', 'Make Same Width', () => align('width')), glyph('M4 2h3v12H4zM9 2h3v12H9z', 'Make Same Height', () => align('height')),
		glyph('M2 3v10M14 3v10M6.500 5h3v6h-3z', 'Space Evenly Across', () => align('across')), glyph('M3 2h10M3 14h10M5 6.500h6v3H5z', 'Space Evenly Down', () => align('down')),
	];
	const alignBox = el('div', 'tools');
	alignBox.setAttribute('role', 'group');
	alignBox.setAttribute('aria-label', 'Align');
	alignBox.append(...aligns);
	const snapButton = button('Snap', 'Snap to Grid and Edges', () => { state.snap = !state.snap; save(); drawToolbar(); });
	const zoomLabel = button('100%', 'Actual Size', () => setZoom(1), 'tool zoom');
	toolbar.append(kindLabel, titleLabel, alignBox, el('span', 'spacer'), snapButton, button('−', 'Zoom Out', () => setZoom(state.zoom / 1.25)), zoomLabel, button('+', 'Zoom In', () => setZoom(state.zoom * 1.25)), button('Fit', 'Zoom to Fit', fit), button('View Code', 'View Code', () => send({ type: 'openCode' })));
	function drawToolbar() {
		kindLabel.textContent = data?.label ?? '';
		titleLabel.textContent = data ? data.className || view.byId.get(data.root).name : '';
		const free = freeSelection();
		aligns.forEach((node, index) => { node.disabled = free.length < (index < 8 ? 2 : 3); });
		snapButton.setAttribute('aria-pressed', String(state.snap));
		zoomLabel.textContent = `${Math.round(state.zoom * 100)}%`;
	}

	// Palette and outline.
	const paletteHead = el('div', 'pane-head'), paletteList = el('div', 'palette'), outline = el('div', 'outline');
	const filter = el('input');
	filter.type = 'search'; filter.placeholder = 'Filter components'; filter.setAttribute('aria-label', 'Filter Components');
	filter.addEventListener('input', drawPalette);
	paletteHead.append(el('h3', '', 'Palette'), filter);
	outline.setAttribute('role', 'tree');
	outline.setAttribute('aria-label', 'Components');
	left.append(paletteHead, paletteList, el('h3', 'outline-title', 'Components'), outline);
	function drawPalette() {
		const wanted = filter.value.trim().toLowerCase();
		paletteList.replaceChildren();
		const groups = new Map();
		for (const item of palette) if (!wanted || item.name.toLowerCase().includes(wanted)) { if (!groups.has(item.group)) groups.set(item.group, []); groups.get(item.group).push(item); }
		for (const [name, items] of groups) {
			const key = `palette:${name}`, group = el('details');
			group.open = Boolean(wanted) || !folded.has(key);
			group.addEventListener('toggle', () => { if (filter.value.trim()) return; if (group.open) folded.delete(key); else folded.add(key); state.closed = [...folded]; save(); });
			const grid = el('div', 'palette-items');
			for (const item of items) {
				const node = el('button', `palette-item${armed === item ? ' armed' : ''}`);
				node.append(icon(item.look), el('span', '', item.name));
				node.title = `${item.cls}\nClick, then draw it on the form. Double-click to add it to the selected container.`;
				node.dataset.cls = item.cls;
				node.addEventListener('pointerdown', event => startPalette(event, item));
				node.addEventListener('dblclick', () => { arm(undefined); addDefault(item); });
				node.addEventListener('keydown', event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); addDefault(item); } });
				grid.append(node);
			}
			group.append(el('summary', '', name), grid);
			paletteList.append(group);
		}
		if (!groups.size) paletteList.append(el('p', 'empty', 'No component has this name.'));
	}
	function arm(item) {
		armed = item;
		scroller.classList.toggle('placing', Boolean(item));
		for (const node of paletteList.querySelectorAll('.palette-item')) node.classList.toggle('armed', Boolean(item) && node.dataset.cls === item.cls);
	}
	function addDefault(item) {
		if (!data) return;
		let at = view.byId.get(selected[0]) ?? view.byId.get(data.root);
		if (item.look !== 'component') while (at && !at.container) at = view.byId.get(at.parent);
		at ??= view.byId.get(data.root);
		if (at.tabs) at = view.byId.get(view.active(at)) ?? at;
		send({ type: 'add', parent: at.id, cls: item.cls, ...(at.layout || item.look === 'component' ? {} : { rect: { x: 16, y: 16 } }) });
	}

	function drawOutline() {
		const focused = outline.contains(document.activeElement);
		outline.replaceChildren();
		const visit = (node, depth) => {
			const open = !folded.has(`tree:${node.id}`), row = el('div', 'tree-row');
			row.setAttribute('role', 'treeitem');
			row.setAttribute('aria-level', String(depth + 1));
			row.setAttribute('aria-selected', String(selected.includes(node.id)));
			if (node.children.length) row.setAttribute('aria-expanded', String(open));
			row.tabIndex = selected[0] === node.id || !selected.length && !depth ? 0 : -1;
			row.dataset.id = node.id;
			row.style.paddingInlineStart = `${4 + depth * 12}px`;
			const fold = el('span', 'twist', node.children.length ? open ? '▾' : '▸' : '');
			fold.addEventListener('click', event => { event.stopPropagation(); toggle(node.id); });
			row.append(fold, icon(node.look), el('span', 'tree-name', node.name || node.title || (depth ? node.cls : data.className) || node.cls), el('span', 'tree-class', node.cls));
			row.addEventListener('click', event => { reveal(node.id); select(node.id, event.shiftKey || event.metaKey || event.ctrlKey); });
			row.addEventListener('dblclick', () => { if (node.event) send({ type: 'openEvent', id: node.id, event: node.event }); });
			outline.append(row);
			if (open) for (const id of node.children) visit(view.byId.get(id), depth + 1);
		};
		visit(view.byId.get(data.root), 0);
		const current = outline.querySelector('[aria-selected="true"]');
		current?.scrollIntoView({ block: 'nearest' });
		if (focused) (current ?? outline.firstChild)?.focus();
	}
	function toggle(id, open = folded.has(`tree:${id}`)) { if (open) folded.delete(`tree:${id}`); else folded.add(`tree:${id}`); state.closed = [...folded]; save(); drawOutline(); }
	outline.addEventListener('keydown', event => {
		const rows = [...outline.children], at = rows.indexOf(document.activeElement);
		if (at === -1) return;
		const node = view.byId.get(rows[at].dataset.id);
		if (event.key === 'ArrowDown' || event.key === 'ArrowUp') { const next = rows[at + (event.key === 'ArrowDown' ? 1 : -1)]; if (next) { reveal(next.dataset.id); select(next.dataset.id, event.shiftKey); } }
		else if (event.key === 'ArrowRight' && node.children.length) toggle(node.id, true);
		else if (event.key === 'ArrowLeft') { if (node.children.length && !folded.has(`tree:${node.id}`)) toggle(node.id, false); else if (node.parent) select(node.parent); }
		else if (!common(event)) return;
		event.preventDefault();
	});
	/** Shows the pages of tab controls that hold a component. */
	function reveal(id) {
		let changed = false;
		for (let node = view.byId.get(id); node; node = view.byId.get(node.parent)) if (node.page && view.active(view.byId.get(node.parent)) !== node.id) { pages.set(node.parent, node.id); changed = true; }
		if (changed) drawCanvas();
	}
	function drawTray() {
		const items = data.nodes.filter(node => !node.visual && node.look === 'component' && (view.byId.get(node.parent)?.visual ?? true) && !['menubar', 'toolbar', 'statusbar', 'grid', 'tree'].includes(view.byId.get(node.parent)?.look));
		tray.hidden = !items.length;
		tray.replaceChildren();
		for (const node of items) {
			const chip = el('button', 'chip');
			chip.append(icon('component'), el('span', '', node.name || node.cls));
			chip.title = node.cls;
			chip.setAttribute('aria-pressed', String(selected.includes(node.id)));
			chip.addEventListener('click', event => select(node.id, event.shiftKey || event.metaKey || event.ctrlKey));
			chip.addEventListener('dblclick', () => { if (node.event) send({ type: 'openEvent', id: node.id, event: node.event }); });
			chip.addEventListener('keydown', event => { if (common(event)) event.preventDefault(); });
			tray.append(chip);
		}
	}

	// Canvas.
	function drawCanvas() {
		const drawn = build(data, pages);
		view = { ...drawn, className: data.className, known: cls => known.has(cls) };
		stage.replaceChildren(drawn.frame);
		layoutStage();
		measure();
	}
	function layoutStage() {
		stage.style.transform = `scale(${state.zoom})`;
		const frame = stage.firstChild;
		if (!frame) return;
		space.style.width = `${frame.offsetWidth * state.zoom + 80}px`;
		space.style.height = `${frame.offsetHeight * state.zoom + 80}px`;
		drawOverlay();
	}
	/** The sizes that only a layout knows, for the components docked inside. */
	function measure() {
		const sizes = {};
		for (const node of data.nodes) if (node.measure) { const box = view.elements.get(node.id); if (box?.offsetWidth) sizes[node.id] = { w: box.offsetWidth, h: box.offsetHeight }; }
		if (Object.keys(sizes).length) send({ type: 'measure', sizes });
	}
	function setZoom(value) { state.zoom = Math.min(4, Math.max(.2, value)); save(); layoutStage(); drawToolbar(); }
	function fit() { const frame = stage.firstChild; if (frame) setZoom(Math.min(2, (scroller.clientWidth - 80) / frame.offsetWidth, (scroller.clientHeight - 80) / frame.offsetHeight)); }
	scroller.addEventListener('wheel', event => { if (event.ctrlKey || event.metaKey) { event.preventDefault(); setZoom(state.zoom * Math.exp(-event.deltaY / 200)); } }, { passive: false });

	/** A component's rectangle on the overlay. */
	function boxOf(id) {
		const box = view?.elements.get(id);
		if (!box || !box.offsetWidth || box.closest('.fd-behind')) return undefined;
		const rect = box.getBoundingClientRect(), base = space.getBoundingClientRect();
		return { x: rect.left - base.left, y: rect.top - base.top, w: rect.width, h: rect.height };
	}
	const mark = (cls, rect) => { const node = el('div', cls); Object.assign(node.style, { left: `${rect.x}px`, top: `${rect.y}px`, width: `${rect.w}px`, height: `${rect.h}px` }); overlay.append(node); return node; };
	const HANDLES = [['nw', 0, 0], ['n', .5, 0], ['ne', 1, 0], ['e', 1, .5], ['se', 1, 1], ['s', .5, 1], ['sw', 0, 1], ['w', 0, .5]];
	function drawOverlay() {
		overlay.replaceChildren();
		if (!data) return;
		for (const id of selected) {
			const rect = boxOf(id), node = view.byId.get(id);
			if (!rect || !node) continue;
			const outlineBox = mark(`selection${id === selected[0] ? ' first' : ''}`, rect);
			if (selected.length !== 1) continue;
			const tag = el('span', `tag${rect.y < 22 ? ' inside' : ''}`, `${node.name || node.cls}${node.standIn ? ` · ${node.cls}` : ''}`);
			if (id !== data.root) outlineBox.append(tag);
			if (!node.sizable) continue;
			const parent = view.byId.get(node.parent);
			for (const [name, x, y] of HANDLES) {
				if ((node.id === data.root || parent?.layout) && !['e', 's', 'se'].includes(name)) continue;
				if (node.dock && !dockHandles(node.dock).includes(name)) continue;
				const handle = el('i', `handle h-${name}`);
				handle.style.left = `${x * 100}%`; handle.style.top = `${y * 100}%`;
				handle.addEventListener('pointerdown', event => startResize(event, id, name));
				outlineBox.append(handle);
			}
		}
	}
	/** A docked component changes only on its free side. */
	const dockHandles = side => /top$/i.test(side) ? ['s'] : /bottom$/i.test(side) ? ['n'] : /left$/i.test(side) ? ['e'] : /right$/i.test(side) ? ['w'] : ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'].filter(() => !/client|fill|contents/i.test(side));

	function select(id, add) {
		selected = add ? selected.includes(id) ? selected.filter(item => item !== id) : [id, ...selected] : id === undefined ? [] : [id];
		selectionChanged();
		send({ type: 'select', ids: selected });
	}
	function selectionChanged() { drawOverlay(); drawOutline(); drawTray(); drawToolbar(); }

	const at = event => { const base = view.elements.get(data.root).getBoundingClientRect(); return { x: (event.clientX - base.left) / state.zoom, y: (event.clientY - base.top) / state.zoom }; };
	const isFree = node => node && node.movable && !node.dock && !view.byId.get(node.parent)?.layout;
	/** The selected components that can move together: free ones of one parent. */
	function freeSelection() {
		if (!data) return [];
		const nodes = selected.map(id => view.byId.get(id)).filter(isFree);
		return nodes.length === selected.length && nodes.every(node => node.parent === nodes[0].parent) ? nodes : [];
	}

	/** The container under the pointer, without the dragged ones, and the place there. */
	function dropAt(event, skip = []) {
		const inside = node => { for (let up = node; up; up = view.byId.get(up.parent)) if (skip.includes(up.id)) return true; return false; };
		const hit = document.elementsFromPoint(event.clientX, event.clientY).map(node => node.closest?.('.fd[data-id]')).find(node => node && !inside(view.byId.get(node.dataset.id)));
		let node = hit && view.byId.get(hit.dataset.id);
		while (node && !node.container) node = view.byId.get(node.parent);
		if (node?.tabs) node = view.byId.get(view.active(node)) ?? node;
		if (!node) return undefined;
		const box = view.elements.get(node.id), rect = box.getBoundingClientRect();
		const x = (event.clientX - rect.left) / state.zoom, y = (event.clientY - rect.top) / state.zoom;
		const kids = node.children.map(id => view.byId.get(id)).filter(kid => kid?.visual && !skip.includes(kid.id));
		if (!node.layout) return { node, rect: { x, y } };
		const inner = box.querySelector(':scope > .fd-kids'), { type } = node.layout;
		if (type === 'grid') {
			const styles = getComputedStyle(inner), pads = { x: parseFloat(styles.paddingLeft), y: parseFloat(styles.paddingTop) };
			const cell = (text, gap, from, value) => { let edge = from; const list = text.split(' ').map(parseFloat); for (let i = 0; i < list.length; i++) { edge += list[i] + gap; if (value < edge) return i; } return node.layout.cols || node.layout.rows ? list.length - 1 : list.length; };
			const col = cell(styles.gridTemplateColumns, parseFloat(styles.columnGap) || 0, pads.x, x), row = cell(styles.gridTemplateRows, parseFloat(styles.rowGap) || 0, pads.y, y);
			return { node, rect: { row, col } };
		}
		if (type === 'border') { const [u, v] = [x / (rect.width / state.zoom), y / (rect.height / state.zoom)]; return { node, rect: { slot: v < .2 ? 'top' : v > .8 ? 'bottom' : u < .22 ? 'left' : u > .78 ? 'right' : 'center' } }; }
		if (type !== 'box' && type !== 'flow') return { node, rect: {} };
		const down = node.layout.dir === 'v';
		const next = kids.find(kid => { const r = view.elements.get(kid.id).getBoundingClientRect(); return type === 'flow' && !down ? event.clientY < r.bottom && event.clientX < r.left + r.width / 2 || event.clientY < r.top : down ? event.clientY < r.top + r.height / 2 : event.clientX < r.left + r.width / 2; });
		return { node, rect: next ? { before: next.id } : {} };
	}
	function showDrop(target) {
		overlay.querySelectorAll('.drop, .insert').forEach(node => node.remove());
		if (!target) return;
		const rect = boxOf(target.node.id);
		if (rect) mark('drop', rect);
		const { layout } = target.node;
		if (!layout) return;
		const before = target.rect.before && boxOf(target.rect.before);
		if (before) mark('insert', layout.dir === 'v' ? { x: before.x, y: before.y - 3, w: before.w, h: 2 } : { x: before.x - 3, y: before.y, w: 2, h: before.h });
	}

	/** Moves or sizes stick to the edges of the neighbours, then to the grid. */
	function snap(rect, others, edges) {
		overlay.querySelectorAll('.guide').forEach(node => node.remove());
		if (!state.snap) return { dx: 0, dy: 0 };
		const near = NEAR / state.zoom;
		const axis = (from, size, key, length, use) => {
			const own = [use.start && from, use.middle && from + size / 2, use.end && from + size].filter(value => value !== false && value !== undefined);
			let best;
			for (const other of others) for (const line of [other[key], other[key] + other[length] / 2, other[key] + other[length]]) for (const value of own) { const gap = line - value; if (Math.abs(gap) <= near && (!best || Math.abs(gap) < Math.abs(best.gap))) best = { gap, line }; }
			if (best) return best;
			const value = use.start ? from : from + size;
			return { gap: Math.round(value / GRID) * GRID - value };
		};
		const across = axis(rect.x, rect.w, 'x', 'w', edges.x), down = axis(rect.y, rect.h, 'y', 'h', edges.y);
		return { dx: edges.x.start || edges.x.end ? across.gap : 0, dy: edges.y.start || edges.y.end ? down.gap : 0, x: across.line, y: down.line };
	}
	function guides(found, parentId) {
		const box = boxOf(parentId);
		if (!box) return;
		if (found.x !== undefined) mark('guide', { x: box.x + found.x * state.zoom, y: box.y, w: 1, h: box.h });
		if (found.y !== undefined) mark('guide', { x: box.x, y: box.y + found.y * state.zoom, w: box.w, h: 1 });
	}
	/** Runs a drag until the pointer is up; Escape gives it up. */
	function drag(event, move, done) {
		const start = { x: event.clientX, y: event.clientY };
		let moved = false;
		const onMove = next => { if (!moved && Math.hypot(next.clientX - start.x, next.clientY - start.y) < 3) return; moved = true; move(next, (next.clientX - start.x) / state.zoom, (next.clientY - start.y) / state.zoom); };
		const stop = (next, cancelled) => {
			window.removeEventListener('pointermove', onMove); window.removeEventListener('pointerup', onUp); window.removeEventListener('pointercancel', onCancel); window.removeEventListener('keydown', onKey, true);
			dragging = undefined;
			overlay.querySelectorAll('.guide, .drop, .insert, .band').forEach(node => node.remove());
			done(next, moved && !cancelled, cancelled);
		};
		const onUp = next => stop(next, false), onCancel = next => stop(next, true), onKey = next => { if (next.key === 'Escape') { next.stopPropagation(); stop(event, true); } };
		window.addEventListener('pointermove', onMove); window.addEventListener('pointerup', onUp); window.addEventListener('pointercancel', onCancel); window.addEventListener('keydown', onKey, true);
		dragging = () => stop(event, true);
	}
	let dragging;

	scroller.addEventListener('pointerdown', event => {
		if (event.button !== 0 || !data || event.target.closest('.handle')) return;
		scroller.focus({ preventScroll: true });
		const tab = event.target.closest('.fd-tab');
		if (tab && !armed) { pages.set(tab.dataset.tabs, tab.dataset.page); drawCanvas(); select(tab.dataset.page); return; }
		if (armed) return place(event, armed);
		const box = event.target.closest('.fd[data-id]');
		const id = box?.dataset.id;
		const more = event.shiftKey || event.metaKey || event.ctrlKey;
		if (!id) { if (!more) select(undefined); return; }
		const node = view.byId.get(id);
		if (more) return select(id, true);
		if (!selected.includes(id)) select(id);
		if (id === data.root || !node.movable) return band(event, id);
		startMove(event);
	});
	scroller.addEventListener('dblclick', event => {
		const node = view?.byId.get(event.target.closest('.fd[data-id]')?.dataset.id);
		if (node?.event) send({ type: 'openEvent', id: node.id, event: node.event });
	});

	function band(event, id) {
		const from = event;
		drag(event, next => {
			overlay.querySelectorAll('.band').forEach(node => node.remove());
			const base = space.getBoundingClientRect();
			mark('band', { x: Math.min(from.clientX, next.clientX) - base.left, y: Math.min(from.clientY, next.clientY) - base.top, w: Math.abs(next.clientX - from.clientX), h: Math.abs(next.clientY - from.clientY) });
		}, (next, moved) => {
			if (!moved) return select(id);
			const [x1, x2] = [from.clientX, next.clientX].sort((a, b) => a - b), [y1, y2] = [from.clientY, next.clientY].sort((a, b) => a - b);
			const found = view.byId.get(id).children.filter(kid => { const rect = view.elements.get(kid)?.getBoundingClientRect(); return rect && rect.width && rect.left < x2 && rect.right > x1 && rect.top < y2 && rect.bottom > y1; });
			selected = found.length ? found : [id];
			selectionChanged();
			send({ type: 'select', ids: selected });
		});
	}

	function startMove(event) {
		const nodes = freeSelection();
		const single = selected.length === 1 ? view.byId.get(selected[0]) : undefined;
		if (!nodes.length && !single) return;
		const moving = nodes.length ? nodes : [single], ids = moving.map(node => node.id), parentId = moving[0].parent;
		const bounds = nodes.length ? union(nodes.map(node => node.frame)) : undefined;
		const others = nodes.length ? view.byId.get(parentId).children.filter(id => !ids.includes(id)).map(id => view.byId.get(id)).filter(node => node?.visual).map(node => node.frame) : [];
		let shift = { x: 0, y: 0 }, target;
		drag(event, (next, dx, dy) => {
			target = dropAt(next, ids);
			const stays = target?.node.id === parentId && nodes.length;
			shift = { x: dx, y: dy };
			if (stays) {
				const found = next.altKey ? { dx: 0, dy: 0 } : snap({ ...bounds, x: bounds.x + dx, y: bounds.y + dy }, others, { x: { start: true, middle: true, end: true }, y: { start: true, middle: true, end: true } });
				shift = { x: dx + found.dx, y: dy + found.dy };
				guides(found, parentId);
			}
			for (const id of ids) { const box = view.elements.get(id); box.style.transform = `translate(${shift.x}px, ${shift.y}px)`; box.classList.add('dragging'); }
			for (const node of overlay.querySelectorAll('.selection')) node.hidden = true;
			showDrop(stays ? undefined : target);
		}, (next, moved) => {
			for (const id of ids) { const box = view.elements.get(id); box.classList.remove('dragging'); if (!moved) box.style.transform = ''; }
			if (!moved) return drawOverlay();
			const back = () => { for (const id of ids) view.elements.get(id).style.transform = ''; drawOverlay(); };
			if (!target) return back();
			if (target.node.id === parentId && nodes.length) {
				if (!shift.x && !shift.y) return back();
				return send({ type: 'setFrames', frames: Object.fromEntries(nodes.map(node => [node.id, { x: round(node.frame.x + shift.x), y: round(node.frame.y + shift.y) }])) });
			}
			back();
			const base = view.elements.get(target.node.id).getBoundingClientRect();
			for (const node of moving) {
				const own = view.elements.get(node.id).getBoundingClientRect();
				const free = { x: Math.max(0, grid((own.left - base.left) / state.zoom + shift.x)), y: Math.max(0, grid((own.top - base.top) / state.zoom + shift.y)) };
				send({ type: 'move', id: node.id, parent: target.node.id, rect: target.node.layout ? target.rect : free });
			}
		});
	}
	const round = value => Math.round(value), grid = value => state.snap ? Math.round(value / GRID) * GRID : Math.round(value);
	const union = rects => { const x = Math.min(...rects.map(r => r.x)), y = Math.min(...rects.map(r => r.y)); return { x, y, w: Math.max(...rects.map(r => r.x + r.w)) - x, h: Math.max(...rects.map(r => r.y + r.h)) - y }; };

	function startResize(event, id, side) {
		event.stopPropagation();
		event.preventDefault();
		const node = view.byId.get(id), box = view.elements.get(id), parent = view.byId.get(node.parent);
		const inLayout = Boolean(parent?.layout);
		const from = inLayout ? { x: 0, y: 0, w: box.offsetWidth, h: box.offsetHeight } : node.frame;
		const others = parent && !inLayout ? parent.children.filter(other => other !== id).map(other => view.byId.get(other)).filter(other => other?.visual).map(other => other.frame) : [];
		const e = side.includes('e'), w = side.includes('w'), s = side.includes('s'), n = side.includes('n');
		let rect = from;
		const old = { left: box.style.left, top: box.style.top, width: box.style.width, height: box.style.height };
		drag(event, (next, dx, dy) => {
			rect = { x: from.x + (w ? dx : 0), y: from.y + (n ? dy : 0), w: from.w + (e ? dx : w ? -dx : 0), h: from.h + (s ? dy : n ? -dy : 0) };
			const found = next.altKey ? { dx: 0, dy: 0 } : snap(rect, others, { x: { start: w, end: e }, y: { start: n, end: s } });
			if (w) { rect.x += found.dx; rect.w -= found.dx; } else if (e) rect.w += found.dx;
			if (n) { rect.y += found.dy; rect.h -= found.dy; } else if (s) rect.h += found.dy;
			if (rect.w < 1) rect.w = 1;
			if (rect.h < 1) rect.h = 1;
			if (parent && !inLayout) { box.style.left = `${rect.x}px`; box.style.top = `${rect.y}px`; }
			if (e || w) box.style.width = `${rect.w}px`;
			if (n || s) box.style.height = `${rect.h}px`;
			drawOverlay();
			if (parent) guides(found, parent.id);
			const shown = boxOf(id);
			if (shown) mark('band size', { x: shown.x + shown.w + 6, y: shown.y + shown.h + 6, w: 0, h: 0 }).textContent = `${round(rect.w)} × ${round(rect.h)}`;
			overlay.querySelectorAll('.size').forEach((item, index, list) => { if (index < list.length - 1) item.remove(); });
		}, (_next, moved) => {
			if (!moved) { Object.assign(box.style, old); return drawOverlay(); }
			const frame = {};
			if (w) frame.x = round(rect.x);
			if (n) frame.y = round(rect.y);
			if (e || w) frame.w = round(rect.w);
			if (n || s) frame.h = round(rect.h);
			send({ type: 'setFrames', frames: { [id]: frame } });
		});
	}

	function place(event, item) {
		const target = dropAt(event);
		if (!target) return arm(undefined);
		const start = event, free = !target.node.layout && item.look !== 'component';
		let size;
		drag(event, next => {
			if (!free) return;
			overlay.querySelectorAll('.band').forEach(node => node.remove());
			const base = space.getBoundingClientRect();
			mark('band', { x: Math.min(start.clientX, next.clientX) - base.left, y: Math.min(start.clientY, next.clientY) - base.top, w: Math.abs(next.clientX - start.clientX), h: Math.abs(next.clientY - start.clientY) });
			size = { x: Math.min(0, next.clientX - start.clientX) / state.zoom, y: Math.min(0, next.clientY - start.clientY) / state.zoom, w: Math.abs(next.clientX - start.clientX) / state.zoom, h: Math.abs(next.clientY - start.clientY) / state.zoom };
		}, (_next, moved, cancelled) => { arm(undefined); if (!cancelled) drop(target, item, moved ? size : undefined); });
	}
	function drop(target, item, size) {
		const rect = target.node.layout ? target.rect : { x: Math.max(0, grid(target.rect.x + (size?.x ?? 0))), y: Math.max(0, grid(target.rect.y + (size?.y ?? 0))), ...(size && size.w > 4 && size.h > 4 ? { w: Math.max(GRID, grid(size.w)), h: Math.max(GRID, grid(size.h)) } : {}) };
		send({ type: 'add', parent: target.node.id, cls: item.cls, ...(item.look === 'component' ? {} : { rect }) });
		scroller.focus({ preventScroll: true });
	}
	function startPalette(event, item) {
		if (event.button !== 0 || !data) return;
		let ghost, target;
		drag(event, next => {
			ghost ??= document.body.appendChild(Object.assign(el('div', 'ghost', item.name)));
			ghost.style.left = `${next.clientX + 10}px`; ghost.style.top = `${next.clientY + 10}px`;
			target = dropAt(next);
			showDrop(target);
		}, (_next, moved, cancelled) => { ghost?.remove(); if (cancelled) return; if (!moved) return arm(armed === item ? undefined : item); arm(undefined); if (target) drop(target, item); });
	}

	function align(kind) {
		const nodes = freeSelection();
		if (nodes.length < 2) return;
		const first = nodes[0].frame, frames = {};
		if (kind === 'across' || kind === 'down') {
			const [key, length] = kind === 'across' ? ['x', 'w'] : ['y', 'h'];
			const list = [...nodes].sort((a, b) => a.frame[key] - b.frame[key]);
			const gap = (list.at(-1).frame[key] - list[0].frame[key] - list.slice(0, -1).reduce((sum, node) => sum + node.frame[length], 0)) / (list.length - 1);
			let edge = list[0].frame[key];
			for (const node of list) { frames[node.id] = { [key]: round(edge) }; edge += node.frame[length] + gap; }
		} else for (const { id, frame } of nodes.slice(1)) {
			frames[id] = { left: { x: first.x }, center: { x: round(first.x + (first.w - frame.w) / 2) }, right: { x: first.x + first.w - frame.w }, top: { y: first.y }, middle: { y: round(first.y + (first.h - frame.h) / 2) }, bottom: { y: first.y + first.h - frame.h }, width: { w: first.w }, height: { h: first.h } }[kind];
		}
		send({ type: 'setFrames', frames });
	}

	// Keys.
	let nudge, timer;
	function push(dx, dy) {
		const nodes = freeSelection();
		if (!nodes.length) return;
		nudge ??= { x: 0, y: 0 };
		nudge.x += dx; nudge.y += dy;
		for (const node of nodes) view.elements.get(node.id).style.transform = `translate(${nudge.x}px, ${nudge.y}px)`;
		drawOverlay();
		clearTimeout(timer);
		timer = setTimeout(flush, 250);
	}
	function flush() {
		clearTimeout(timer);
		const by = nudge;
		nudge = undefined;
		if (by && (by.x || by.y)) send({ type: 'setFrames', frames: Object.fromEntries(freeSelection().map(node => [node.id, { x: node.frame.x + by.x, y: node.frame.y + by.y }])) });
	}
	/** The keys that work on the canvas, in the outline and in the tray. */
	function common(event) {
		if (!data) return false;
		const command = mac ? event.metaKey : event.ctrlKey;
		const key = event.key.toLowerCase();
		if (event.key === 'Delete' || event.key === 'Backspace') { const ids = selected.filter(id => view.byId.get(id)?.removable); if (ids.length) send({ type: 'remove', ids }); return true; }
		if (command && key === 'd') { if (selected.length) send({ type: 'copy', ids: selected }); return true; }
		if (command && key === 'c') { clipboard = [...selected]; return true; }
		if (command && key === 'v') {
			const ids = clipboard.filter(id => view.byId.has(id));
			let to = view.byId.get(selected[0]);
			while (to && (!to.container || ids.includes(to.id))) to = view.byId.get(to.parent);
			if (ids.length) send({ type: 'copy', ids, ...(to ? { parent: to.id } : {}) });
			return true;
		}
		if (event.key === 'Enter') { const node = view.byId.get(selected[0]); if (node?.event) send({ type: 'openEvent', id: node.id, event: node.event }); return true; }
		return false;
	}
	scroller.addEventListener('keydown', event => {
		if (!data) return;
		const step = event.shiftKey ? GRID : 1, arrows = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] };
		const command = mac ? event.metaKey : event.ctrlKey;
		if (arrows[event.key] && !command) push(...arrows[event.key]);
		else if (event.key === 'Escape') { if (armed) arm(undefined); else { const parent = view.byId.get(selected[0])?.parent; if (parent) select(parent); } }
		else if (command && event.key.toLowerCase() === 'a') { const parent = view.byId.get(view.byId.get(selected[0])?.parent ?? data.root); selected = parent.children.filter(id => view.byId.get(id).visual); selectionChanged(); send({ type: 'select', ids: selected }); }
		else if (!common(event)) return;
		event.preventDefault();
	});
	scroller.addEventListener('blur', flush);

	window.addEventListener('message', ({ data: next }) => {
		if (next.type === 'error') {
			banner.hidden = false;
			message = next.message;
			banner.replaceChildren(el('span', '', data ? `The form cannot be read: ${message}` : message), button('Open as Text', 'Open as Text', () => send({ type: 'openText' }), 'secondary'));
			app.classList.toggle('broken', true);
			return;
		}
		if (next.type === 'inspect') { if (view) inspector.show(next.data, view); return; }
		if (next.type !== 'form') return;
		dragging?.();
		nudge = undefined;
		banner.hidden = true;
		app.classList.remove('broken');
		const first = !data;
		data = next;
		selected = next.selected ?? [];
		if (next.palette) { palette = next.palette; known = new Set(palette.flatMap(item => [item.cls, item.name])); inspector.looks(next.looks); drawPalette(); }
		drawCanvas();
		if (selected[0]) reveal(selected[0]);
		selectionChanged();
		if (first) { if (stage.firstChild.offsetWidth * state.zoom > scroller.clientWidth - 40) fit(); if (!selected.length) select(data.root); }
	});
	new ResizeObserver(() => { if (view) drawOverlay(); }).observe(scroller);
	send({ type: 'ready' });
})();
