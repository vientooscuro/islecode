// The graph view: entities as boxes, relationships as lines with their cardinality, inheritance as a hollow arrow.
// Dragging a box saves its position in the model's <elements> section, as Xcode does.
(function () {
	const { svg, h, state, send } = CD;
	const HEAD = 26;
	const LINE = 15;
	const PAD = 8;
	const MAX_ROWS = 12;
	const MIN_W = 128;
	const DETAIL_SCALE = 0.45;

	const view = { root: undefined, svg: undefined, viewport: undefined, lines: undefined, boxes: undefined, scale: 1, x: 40, y: 40, rects: new Map(), nodes: new Map(), focus: undefined, fitted: false, detail: true, saved: new Set() };
	let pending;
	let nudge;

	function cardinality(relationship) {
		const a = relationship.attrs;
		const optional = a.optional === 'YES';
		if (a.toMany !== 'YES') return optional ? '0..1' : '1';
		const min = a.minCount ?? (optional ? '0' : '1');
		return `${min}..${a.maxCount && a.maxCount !== '0' ? a.maxCount : '*'}`;
	}

	/** Boxes by name: the file's position where it has one, a grid slot where it has none. */
	function layout() {
		const elements = state.meta?.elements ?? {};
		const names = state.order;
		const rects = new Map();
		const unplaced = [];
		for (const name of names) {
			const entity = CD.entity(name);
			if (!entity) continue;
			const rows = Math.min(entity.attributes.length + entity.relationships.length, MAX_ROWS) + (entity.attributes.length + entity.relationships.length > MAX_ROWS ? 1 : 0);
			const longest = Math.max(name.length, ...entity.attributes.slice(0, MAX_ROWS).map(item => item.name.length + (item.attrs.attributeType ?? '').length + 3), ...entity.relationships.slice(0, MAX_ROWS).map(item => item.name.length + (item.attrs.destinationEntity ?? '').length + 8));
			const width = Math.max(MIN_W, Math.min(320, 24 + longest * 7));
			const height = HEAD + PAD + rows * LINE;
			const element = elements[name];
			if (element && Number.isFinite(element.x) && Number.isFinite(element.y)) rects.set(name, { x: element.x, y: element.y, w: width, h: height, placed: true });
			else {
				rects.set(name, { x: 0, y: 0, w: width, h: height, placed: false });
				unplaced.push(name);
			}
		}
		if (unplaced.length) {
			const placed = [...rects.values()].filter(rect => rect.placed);
			const left = placed.length ? Math.min(...placed.map(rect => rect.x)) : 0;
			const top = placed.length ? Math.max(...placed.map(rect => rect.y + rect.h)) + 60 : 0;
			const columns = Math.max(1, Math.ceil(Math.sqrt(unplaced.length)));
			const cellW = Math.max(...unplaced.map(name => rects.get(name).w)) + 60;
			const cellH = Math.max(...unplaced.map(name => rects.get(name).h)) + 50;
			unplaced.forEach((name, index) => {
				const rect = rects.get(name);
				rect.x = left + (index % columns) * cellW;
				rect.y = top + Math.floor(index / columns) * cellH;
			});
		}
		view.rects = rects;
	}

	function edgePoint(rect, toward) {
		const cx = rect.x + rect.w / 2;
		const cy = rect.y + rect.h / 2;
		const dx = toward.x - cx;
		const dy = toward.y - cy;
		if (dx === 0 && dy === 0) return { x: cx, y: cy };
		const scale = Math.min(dx !== 0 ? rect.w / 2 / Math.abs(dx) : Infinity, dy !== 0 ? rect.h / 2 / Math.abs(dy) : Infinity);
		return { x: cx + dx * scale, y: cy + dy * scale };
	}

	const center = rect => ({ x: rect.x + rect.w / 2, y: rect.y + rect.h / 2 });

	function relationLines() {
		const out = [];
		const seen = new Set();
		for (const name of state.order) {
			const entity = CD.entity(name);
			if (!entity) continue;
			for (const relationship of entity.relationships) {
				const destination = relationship.attrs.destinationEntity;
				if (!destination || !view.rects.has(destination)) continue;
				const key = `${name}.${relationship.name}`;
				if (seen.has(key)) continue;
				seen.add(key);
				const inverseName = relationship.attrs.inverseName;
				const inverse = inverseName ? CD.entity(destination)?.relationships.find(item => item.name === inverseName) : undefined;
				if (inverse) seen.add(`${destination}.${inverse.name}`);
				out.push({ from: name, to: destination, label: cardinality(relationship), backLabel: inverse ? cardinality(inverse) : undefined, title: `${key}${inverse ? ` / ${destination}.${inverse.name}` : ''}` });
			}
		}
		return out;
	}

	function drawLines() {
		view.lines.replaceChildren();
		const parts = [];
		const detail = view.scale >= DETAIL_SCALE;
		const lines = relationLines();
		// Several relationships between one pair of entities run side by side, not on top of each other.
		const groups = new Map();
		for (const line of lines) {
			const key = [line.from, line.to].sort().join('\u0000');
			groups.set(key, [...(groups.get(key) ?? []), line]);
		}
		for (const group of groups.values()) {
			group.forEach((line, index) => {
				const a = view.rects.get(line.from);
				const b = view.rects.get(line.to);
				if (line.from === line.to) {
					const x = a.x + a.w;
					const y = a.y + a.h / 2 + index * 30;
					view.lines.append(svg('path', { class: 'rel', d: `M ${x} ${y - 12} h 28 v 24 h -28`, fill: 'none' }, svg('title', { text: line.title })));
					if (detail) view.lines.append(svg('text', { class: 'card', x: x + 4, y: y - 14, text: line.label }), ...(line.backLabel ? [svg('text', { class: 'card', x: x + 4, y: y + 22, text: line.backLabel })] : []));
					return;
				}
				const shift = (index - (group.length - 1) / 2) * 16;
				const ca = center(a);
				const cb = center(b);
				const length = Math.hypot(cb.x - ca.x, cb.y - ca.y) || 1;
				const nx = -(cb.y - ca.y) / length;
				const ny = (cb.x - ca.x) / length;
				const sa = { x: ca.x + nx * shift, y: ca.y + ny * shift };
				const sb = { x: cb.x + nx * shift, y: cb.y + ny * shift };
				const p = edgePoint(a, sb);
				const q = edgePoint(b, sa);
				parts.push(svg('line', { class: 'rel', x1: p.x, y1: p.y, x2: q.x, y2: q.y }, svg('title', { text: line.title })));
				if (detail) {
					parts.push(label(q, p, line.label), ...(line.backLabel ? [label(p, q, line.backLabel)] : []));
					if (view.scale >= 0.9) parts.push(svg('text', { class: 'card name', x: (p.x + q.x) / 2, y: (p.y + q.y) / 2 - 3, 'text-anchor': 'middle', text: line.title.split(' / ')[0].split('.')[1] }));
				}
			});
		}
		for (const name of state.order) {
			const parent = CD.entity(name)?.attrs.parentEntity;
			if (!parent || !view.rects.has(parent)) continue;
			const a = view.rects.get(name);
			const b = view.rects.get(parent);
			const p = edgePoint(a, center(b));
			const q = edgePoint(b, center(a));
			const angle = Math.atan2(q.y - p.y, q.x - p.x);
			const size = 10;
			const left = { x: q.x - size * Math.cos(angle - 0.4), y: q.y - size * Math.sin(angle - 0.4) };
			const right = { x: q.x - size * Math.cos(angle + 0.4), y: q.y - size * Math.sin(angle + 0.4) };
			parts.push(svg('line', { class: 'inherit', x1: p.x, y1: p.y, x2: q.x, y2: q.y }), svg('path', { class: 'tri', d: `M ${q.x} ${q.y} L ${left.x} ${left.y} L ${right.x} ${right.y} Z` }));
		}
		view.lines.append(...parts);
	}

	function label(at, away, text) {
		const dx = away.x - at.x;
		const dy = away.y - at.y;
		const length = Math.hypot(dx, dy) || 1;
		return svg('text', { class: 'card', x: at.x + (dx / length) * 16 + (dy / length) * 8, y: at.y + (dy / length) * 16 - (dx / length) * 8, 'text-anchor': 'middle', text });
	}

	function moveNode(name) {
		const rect = view.rects.get(name);
		view.nodes.get(name)?.setAttribute('transform', `translate(${rect.x} ${rect.y})`);
	}

	function drawBoxes() {
		view.boxes.replaceChildren();
		view.nodes = new Map();
		const filter = view.filterText?.toLowerCase();
		for (const name of state.order) {
			const entity = CD.entity(name);
			const rect = view.rects.get(name);
			if (!entity || !rect) continue;
			const issues = CD.issuesOf(name);
			const dim = filter && !name.toLowerCase().includes(filter);
			const node = svg('g', { class: `box${state.selected?.id === name && state.selected.type === 'entity' ? ' selected' : ''}${dim ? ' dim' : ''}${entity.attrs.isAbstract === 'YES' ? ' abstract' : ''}`, transform: `translate(${rect.x} ${rect.y})`, tabindex: view.focus === name || (!view.focus && name === state.order[0]) ? 0 : -1, role: 'button', 'data-entity': name, 'aria-label': `Entity ${name}, ${entity.attributes.length} attributes, ${entity.relationships.length} relationships${entity.attrs.parentEntity ? `, inherits ${entity.attrs.parentEntity}` : ''}. Enter opens it in the table.` });
			node.append(svg('rect', { class: 'frame', width: rect.w, height: rect.h, rx: 4 }), svg('rect', { class: 'head', width: rect.w, height: HEAD, rx: 4 }), svg('text', { class: 'name', x: rect.w / 2, y: 17, 'text-anchor': 'middle', text: name, ...(view.detail ? {} : { 'font-size': Math.min(10 / view.scale, (rect.w - 8) / (name.length * 0.62)) }) }));
			if (issues.length) node.append(svg('circle', { class: issues.some(item => item.severity === 'error') ? 'dot error' : 'dot warning', cx: rect.w - 8, cy: 8, r: 4 }));
			if (view.detail) {
				const rows = [...entity.attributes.map(item => [item.name, item.attrs.attributeType ?? '', 'attr']), ...entity.relationships.map(item => [item.name, `${item.attrs.destinationEntity ?? '?'}`, 'rel'])];
				rows.slice(0, MAX_ROWS).forEach(([text, type, kind], index) => {
					const y = HEAD + PAD + index * LINE + 10;
					node.append(svg('text', { class: `row ${kind}`, x: 8, y, text }), svg('text', { class: 'type', x: rect.w - 8, y, 'text-anchor': 'end', text: type }));
				});
				if (rows.length > MAX_ROWS) node.append(svg('text', { class: 'row more', x: 8, y: HEAD + PAD + MAX_ROWS * LINE + 10, text: `${rows.length - MAX_ROWS} more` }));
			}
			node.addEventListener('focus', () => { view.focus = name; });
			node.addEventListener('keydown', event => keyOnBox(event, name));
			node.addEventListener('dblclick', () => CD.openEntity(name));
			node.addEventListener('click', () => { state.selected = { type: 'entity', id: name }; CD.persist?.(); view.boxes.querySelector('.selected')?.classList.remove('selected'); node.classList.add('selected'); });
			node.addEventListener('pointerdown', event => dragBox(event, name, node));
			view.boxes.append(node);
			view.nodes.set(name, node);
		}
	}

	function apply() {
		view.viewport.setAttribute('transform', `translate(${view.x} ${view.y}) scale(${view.scale})`);
		const detail = view.scale >= DETAIL_SCALE;
		if (detail !== view.detail) {
			view.detail = detail;
			drawBoxes();
			drawLines();
		}
		view.zoomText.textContent = `${Math.round(view.scale * 100)}%`;
	}

	function zoomAt(factor, px, py) {
		const next = Math.min(3, Math.max(0.05, view.scale * factor));
		const ratio = next / view.scale;
		view.x = px - (px - view.x) * ratio;
		view.y = py - (py - view.y) * ratio;
		view.scale = next;
		apply();
		CD.persist?.();
	}

	function fit(options = {}) {
		if (!view.rects.size) return;
		const rects = [...view.rects.values()];
		const minX = Math.min(...rects.map(rect => rect.x));
		const minY = Math.min(...rects.map(rect => rect.y));
		const maxX = Math.max(...rects.map(rect => rect.x + rect.w));
		const maxY = Math.max(...rects.map(rect => rect.y + rect.h));
		const bounds = view.svg.getBoundingClientRect();
		const width = Math.max(bounds.width, 200);
		const height = Math.max(bounds.height, 200);
		const fitScale = Math.min(1.2, Math.max(0.05, Math.min((width - 60) / (maxX - minX || 1), (height - 60) / (maxY - minY || 1))));
		// A big model opens at a size that reads, from its top left corner; the Fit button shows all of it.
		const first = !options.all && rects.length > 30 && fitScale < DETAIL_SCALE;
		view.scale = first ? DETAIL_SCALE : fitScale;
		view.x = first ? 30 - minX * view.scale : (width - (maxX - minX) * view.scale) / 2 - minX * view.scale;
		view.y = first ? 30 - minY * view.scale : (height - (maxY - minY) * view.scale) / 2 - minY * view.scale;
		view.detail = view.scale >= DETAIL_SCALE;
		drawBoxes();
		apply();
		CD.persist?.();
	}

	function dragBox(event, name, node) {
		if (event.button !== 0) return;
		event.stopPropagation();
		const rect = view.rects.get(name);
		const start = { x: event.clientX, y: event.clientY, rx: rect.x, ry: rect.y };
		let moved = false;
		node.setPointerCapture(event.pointerId);
		const move = ev => {
			const dx = (ev.clientX - start.x) / view.scale;
			const dy = (ev.clientY - start.y) / view.scale;
			if (!moved && Math.hypot(dx, dy) * view.scale < 3) return;
			moved = true;
			rect.x = Math.round(start.rx + dx);
			rect.y = Math.round(start.ry + dy);
			rect.placed = true;
			moveNode(name);
			drawLines();
		};
		const up = () => {
			node.removeEventListener('pointermove', move);
			node.removeEventListener('pointerup', up);
			node.removeEventListener('pointercancel', up);
			if (moved) send({ type: 'move', items: [{ name, x: rect.x, y: rect.y, width: rect.w, height: rect.h }] });
		};
		node.addEventListener('pointermove', move);
		node.addEventListener('pointerup', up);
		node.addEventListener('pointercancel', up);
	}

	function pan(event) {
		if (event.button !== 0 || event.target !== view.svg) return;
		const start = { x: event.clientX, y: event.clientY, vx: view.x, vy: view.y };
		view.svg.setPointerCapture(event.pointerId);
		const move = ev => {
			view.x = start.vx + ev.clientX - start.x;
			view.y = start.vy + ev.clientY - start.y;
			apply();
		};
		const up = () => {
			view.svg.removeEventListener('pointermove', move);
			view.svg.removeEventListener('pointerup', up);
			CD.persist?.();
		};
		view.svg.addEventListener('pointermove', move);
		view.svg.addEventListener('pointerup', up);
	}

	/** The box nearest in the direction of the arrow, by the angle and the distance of the centres. */
	function neighbour(name, dx, dy) {
		const from = center(view.rects.get(name));
		let best;
		let bestScore = Infinity;
		for (const [other, rect] of view.rects) {
			if (other === name) continue;
			const c = center(rect);
			const vx = c.x - from.x;
			const vy = c.y - from.y;
			const along = vx * dx + vy * dy;
			if (along <= 0) continue;
			const across = Math.abs(vx * dy - vy * dx);
			const score = along + across * 2;
			if (score < bestScore) {
				bestScore = score;
				best = other;
			}
		}
		return best;
	}

	function focusBox(name) {
		const node = view.nodes.get(name);
		if (!node) return;
		view.boxes.querySelectorAll('[tabindex="0"]').forEach(other => other.setAttribute('tabindex', '-1'));
		node.setAttribute('tabindex', '0');
		node.focus();
		const rect = view.rects.get(name);
		const bounds = view.svg.getBoundingClientRect();
		if (view.scale < DETAIL_SCALE) {
			view.scale = 1;
			view.x = bounds.width / 2 - (rect.x + rect.w / 2);
			view.y = bounds.height / 2 - (rect.y + rect.h / 2);
			view.detail = true;
			drawBoxes();
			drawLines();
			apply();
			view.nodes.get(name)?.focus();
			return;
		}
		const sx = rect.x * view.scale + view.x;
		const sy = rect.y * view.scale + view.y;
		if (sx < 20 || sy < 20 || sx + rect.w * view.scale > bounds.width - 20 || sy + rect.h * view.scale > bounds.height - 20) {
			view.x = bounds.width / 2 - (rect.x + rect.w / 2) * view.scale;
			view.y = bounds.height / 2 - (rect.y + rect.h / 2) * view.scale;
			apply();
		}
	}

	const ARROWS = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };

	function keyOnBox(event, name) {
		if (event.key in ARROWS) {
			event.preventDefault();
			const [dx, dy] = ARROWS[event.key];
			if (event.altKey || event.shiftKey) {
				const rect = view.rects.get(name);
				rect.x += dx * (event.shiftKey ? 40 : 10);
				rect.y += dy * (event.shiftKey ? 40 : 10);
				rect.placed = true;
				moveNode(name);
				drawLines();
				clearTimeout(nudge);
				nudge = setTimeout(() => send({ type: 'move', items: [{ name, x: rect.x, y: rect.y, width: rect.w, height: rect.h }] }), 400);
				return;
			}
			const next = neighbour(name, dx, dy);
			if (next) focusBox(next);
		} else if (event.key === 'Enter' || event.key === ' ') {
			event.preventDefault();
			CD.openEntity(name);
		}
	}

	function keyOnSvg(event) {
		if (event.target !== view.svg && !view.root.contains(event.target)) return;
		const bounds = view.svg.getBoundingClientRect();
		if (event.key === '+' || event.key === '=') zoomAt(1.2, bounds.width / 2, bounds.height / 2);
		else if (event.key === '-' || event.key === '_') zoomAt(1 / 1.2, bounds.width / 2, bounds.height / 2);
		else if (event.key === '0') fit({ all: true });
	}

	CD.graph = {
		build(container) {
			view.svg = svg('svg', { class: 'graph', role: 'application', 'aria-label': 'Entity graph. Arrow keys move between entities, Enter opens one, Shift or Alt with an arrow moves it, plus and minus zoom, zero fits.', tabindex: -1 });
			view.lines = svg('g', { class: 'lines' });
			view.boxes = svg('g', { class: 'boxes' });
			view.viewport = svg('g', { class: 'viewport' }, view.lines, view.boxes);
			view.svg.append(view.viewport);
			view.svg.addEventListener('wheel', event => {
				event.preventDefault();
				const bounds = view.svg.getBoundingClientRect();
				if (event.ctrlKey || event.metaKey) zoomAt(Math.exp(-event.deltaY * 0.01), event.clientX - bounds.left, event.clientY - bounds.top);
				else {
					view.x -= event.deltaX;
					view.y -= event.deltaY;
					apply();
				}
			}, { passive: false });
			view.svg.addEventListener('pointerdown', pan);
			view.svg.addEventListener('keydown', keyOnSvg);
			view.zoomText = h('span', { class: 'zoom-text', 'aria-live': 'polite' });
			const search = h('input', { type: 'search', class: 'filter', 'aria-label': 'Find entity in graph', placeholder: 'Find Entity' });
			search.addEventListener('input', () => { view.filterText = search.value; drawBoxes(); });
			search.addEventListener('keydown', event => {
				if (event.key === 'Enter') {
					const match = state.order.find(name => name.toLowerCase().includes(search.value.toLowerCase()));
					if (match) focusBox(match);
				}
			});
			const bounds = () => view.svg.getBoundingClientRect();
			const tools = h('div', { class: 'graph-tools', role: 'toolbar', 'aria-label': 'Graph tools' },
				search,
				h('button', { class: 'secondary', 'aria-label': 'Zoom Out', title: 'Zoom Out', text: '\u2212', onclick: () => zoomAt(1 / 1.25, bounds().width / 2, bounds().height / 2) }),
				view.zoomText,
				h('button', { class: 'secondary', 'aria-label': 'Zoom In', title: 'Zoom In', text: '+', onclick: () => zoomAt(1.25, bounds().width / 2, bounds().height / 2) }),
				h('button', { class: 'secondary', text: 'Fit', title: 'Show the whole model', onclick: () => fit({ all: true }) }),
				h('button', { class: 'secondary', text: 'Save Layout', title: 'Write the position of every entity that has none yet', onclick: () => {
					const items = [...view.rects].filter(([, rect]) => !rect.placed).map(([name, rect]) => ({ name, x: rect.x, y: rect.y, width: rect.w, height: rect.h }));
					if (items.length) send({ type: 'move', items });
				} }));
			view.root = h('div', { class: 'graph-view' }, tools, view.svg);
			container.append(view.root);
			new ResizeObserver(() => { if (!view.root.hidden && !view.fitted && view.rects.size) { view.fitted = true; fit(); } }).observe(view.svg);
		},
		update() {
			if (!view.root || !CD.loaded()) return;
			layout();
			view.detail = view.scale >= DETAIL_SCALE;
			drawBoxes();
			drawLines();
			apply();
			if (!view.fitted && !view.root.hidden && view.rects.size && view.svg.getBoundingClientRect().width > 0) {
				view.fitted = true;
				fit();
			}
		},
		show(on) {
			view.root.hidden = !on;
			if (on) CD.graph.update();
		},
		restore(saved) {
			if (saved && Number.isFinite(saved.scale)) {
				view.scale = saved.scale;
				view.x = saved.x;
				view.y = saved.y;
				view.fitted = true;
			}
		},
		viewState: () => ({ scale: view.scale, x: view.x, y: view.y }),
		fit,
	};
	void pending;
})();
