'use strict';
// Lay out a bounded neighborhood. Object centers are relative to the selection,
// which stays at (0, 0) even when an ancestor occupies several branches.
function graphCanvas(viewport, output, select, inspect, changed) {
	const { el, svg, glyph, icon, address, description } = graphUI;
	const dx = 202, dy = 144;
	const world = el('div', 'world');
	const overview = svg('svg', { class: 'overview', 'aria-hidden': true, hidden: '' });
	const visible = svg('rect', { class: 'visible-rect' });
	viewport.append(world, overview);
	const clamp = (n, min, max) => Math.max(min, Math.min(n, max));
	let bounds, width, height, frame, tween, selectedId, fitted = true;
	let camera = { x: 0, y: 0, k: 1 };
	const reduce = matchMedia('(prefers-reduced-motion: reduce)');
	const center = () => ({ x: width / 2, y: height / 2 - 14 });

	function paint() {
		frame = 0;
		const { x, y, k } = camera;
		world.style.transform = 'translate(' + x + 'px,' + y + 'px) scale(' + k + ')';
		output.textContent = Math.round(k * 100) + '%';
		const outside = !fitted && bounds && width >= 540 && height >= 330 &&
			(x + bounds.left * k < -1 || y + bounds.top * k < -1 || x + bounds.right * k > width + 1 || y + bounds.bottom * k > height + 1);
		overview.toggleAttribute('hidden', !outside && !moving);
		if (outside || moving) {
			visible.setAttribute('x', -x / k);
			visible.setAttribute('y', -y / k);
			visible.setAttribute('width', width / k);
			visible.setAttribute('height', height / k);
		}
		changed();
	}

	let moving = false;
	function jump(e) {
		const point = new DOMPoint(e.clientX, e.clientY).matrixTransform(overview.getScreenCTM().inverse());
		fitted = false;
		move({ x: center().x - camera.k * clamp(point.x, bounds.left, bounds.right),
			y: center().y - camera.k * clamp(point.y, bounds.top, bounds.bottom), k: camera.k });
	}
	overview.addEventListener('pointerdown', e => {
		e.stopPropagation();
		moving = true;
		overview.setPointerCapture(e.pointerId);
		jump(e);
	});
	overview.addEventListener('pointermove', e => { if (overview.hasPointerCapture(e.pointerId)) jump(e); });
	overview.addEventListener('lostpointercapture', () => { moving = false; paint(); });
	overview.addEventListener('dblclick', e => e.stopPropagation());

	function mapNodes(nodes, edges) {
		const { left, right, top, bottom } = bounds;
		overview.setAttribute('viewBox', [left, top, right - left, bottom - top].join(' '));
		const path = edges.map(edge => {
			const a = nodes.get(edge.from), b = nodes.get(edge.to);
			return 'M' + a.x + ' ' + a.y + 'L' + b.x + ' ' + b.y;
		}).join('');
		const dots = [...nodes.values()].map(n => svg('circle', { cx: n.x, cy: n.y, r: n.column ? 18 : 30, class: n.column ? '' : 'current' }));
		overview.replaceChildren(svg('title', {}, 'Drag to Navigate'), svg('path', { d: path }), ...dots, visible);
	}
	function move(next, animate = false) {
		cancelAnimationFrame(tween);
		// WKWebView suspends animation frames while a tab is being restored.
		if (document.hidden) {
			cancelAnimationFrame(frame);
			camera = next;
			paint();
			return;
		}
		if (!animate || reduce.matches) {
			camera = next;
			if (!frame) frame = requestAnimationFrame(paint);
			return;
		}
		const start = performance.now(), prev = camera;
		const tick = now => {
			const p = 1 - Math.pow(1 - clamp((now - start) / 170, 0, 1), 3);
			for (const key of ['x', 'y', 'k']) camera[key] = prev[key] + p * (next[key] - prev[key]);
			paint();
			if (p < 1) tween = requestAnimationFrame(tick);
		};
		camera = { ...prev };
		tween = requestAnimationFrame(tick);
	}

	function fit(animate = true) {
		if (!bounds || !width || !height) return;
		const { left, top, right, bottom } = bounds;
		const k = clamp(Math.min((width - 26) / (right - left), (height - 78) / (bottom - top)), .08, 1.14);
		fitted = true;
		move({ x: center().x - (left + right) * k / 2, y: center().y - (top + bottom) * k / 2, k }, animate);
	}
	function focus() {
		fitted = false;
		move({ ...center(), k: camera.k }, true);
	}
	function pan(x, y) {
		fitted = false;
		move({ x: camera.x + x, y: camera.y + y, k: camera.k });
	}
	function zoom(scale, to = center(), from = to, animate = false) {
		fitted = false;
		const k = clamp(camera.k * scale, .08, 4);
		const ratio = k / camera.k;
		move({ x: to.x - (from.x - camera.x) * ratio, y: to.y - (from.y - camera.y) * ratio, k }, animate);
	}
	function resize() {
		const old = center();
		width = viewport.clientWidth;
		height = viewport.clientHeight;
		if (fitted) fit(false);
		else pan(center().x - old.x, center().y - old.y);
	}
	resize();
	new ResizeObserver(resize).observe(viewport);

	// Pinch about the moving midpoint, including its translation (d3-zoom's touchmoved).
	const pointers = new Map();
	let dragged = false, origin, gesture;
	const relative = e => {
		const rect = viewport.getBoundingClientRect();
		return { x: e.clientX - rect.left, y: e.clientY - rect.top };
	};
	function pair() {
		const [a, b] = pointers.values();
		return b ? { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, d: Math.hypot(a.x - b.x, a.y - b.y) } : a;
	}
	viewport.addEventListener('pointerdown', e => {
		if (e.button !== 0 && e.button !== 1 || pointers.size >= 2) return;
		if (!pointers.size) {
			dragged = false;
			origin = relative(e);
		} else dragged = true;
		pointers.set(e.pointerId, relative(e));
		e.target.setPointerCapture(e.pointerId);
		if (!e.target.closest('button')) viewport.focus({ preventScroll: true });
	});
	viewport.addEventListener('pointermove', e => {
		if (!pointers.has(e.pointerId)) return;
		const prev = pair();
		pointers.set(e.pointerId, relative(e));
		const next = pair();
		if (!dragged && Math.hypot(next.x - origin.x, next.y - origin.y) < 4) return;
		const last = dragged ? prev : origin;
		dragged = true;
		viewport.classList.add('dragging');
		if (next.d && prev.d) zoom(next.d / prev.d, next, prev);
		else pan(next.x - last.x, next.y - last.y);
	});
	function end(e) {
		if (!pointers.delete(e.pointerId)) return;
		if (!pointers.size) viewport.classList.remove('dragging');
	}
	for (const event of ['pointerup', 'pointercancel', 'lostpointercapture']) viewport.addEventListener(event, end);
	viewport.addEventListener('click', e => {
		if (dragged && e.detail) { e.preventDefault(); e.stopPropagation(); }
	}, true);
	viewport.addEventListener('dblclick', e => { if (!e.target.closest('button') && !dragged) fit(); });
	viewport.addEventListener('wheel', e => {
		e.preventDefault();
		if (gesture || pointers.size > 1) return;
		const factor = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? height : 1;
		const y = e.deltaY * factor;
		if (e.ctrlKey || e.metaKey) zoom(Math.exp(-clamp(y, -50, 50) * .009), relative(e));
		else if (e.shiftKey && !e.deltaX) pan(-y, 0);
		else pan(-e.deltaX * factor, -y);
	}, { passive: false });
	// WKWebView sends gesture events for trackpad pinch instead of control-wheel.
	for (const name of ['gesturestart', 'gesturechange', 'gestureend']) viewport.addEventListener(name, e => {
		e.preventDefault();
		if (name === 'gestureend') { gesture = undefined; return; }
		const point = Number.isFinite(e.clientX) && Number.isFinite(e.clientY) ? relative(e) : center();
		if (gesture && pointers.size < 2 && e.scale > 0) zoom(e.scale / gesture.scale, point, gesture.point);
		gesture = { scale: e.scale || 1, point };
	}, { passive: false });

	function layout(scene) {
		const columns = new Map(), nodes = new Map();
		for (const item of scene.nodes) {
			const list = columns.get(item.column) ?? [];
			const node = { ...item, x: item.column * dx, y: 0 };
			list.push(node);
			columns.set(item.column, list);
			nodes.set(item.id, node);
		}
		for (const [column, list] of columns) {
			if (column >= -1) {
				const busiest = list.reduce((best, item) => {
					const count = scene.edges.filter(edge => edge.from === item.id && edge.to === scene.id ||
						edge.from === scene.id && edge.to === item.id).length;
					return count > best.count ? { item, count } : best;
				}, { count: 1 });
				const middle = Math.floor(list.length / 2);
				if (busiest.item) {
					list.splice(list.indexOf(busiest.item), 1);
					list.splice(middle, 0, busiest.item);
				}
				list.forEach((node, i) => { node.y = (i - (busiest.item ? middle : (list.length - 1) / 2)) * dy; });
			} else {
				for (const node of list) {
					const next = scene.edges.filter(edge => edge.from === node.id).map(edge => nodes.get(edge.to).y);
					node.y = (Math.min(...next) + Math.max(...next)) / 2;
				}
				list.sort((a, b) => a.y - b.y);
				for (let i = 1; i < list.length; i++) list[i].y = Math.max(list[i].y, list[i - 1].y + dy);
			}
		}
		return nodes;
	}

	function render(scene, saved) {
		if (!width || !height) resize();
		const nodes = layout(scene);
		const wires = svg('svg', { class: 'wires', 'aria-hidden': true });
		const labels = document.createDocumentFragment(), objects = document.createDocumentFragment();
		bounds = { left: Infinity, right: -Infinity, top: Infinity, bottom: -Infinity };
		function include(x, y, w, h) {
			bounds.left = Math.min(bounds.left, x - w);
			bounds.right = Math.max(bounds.right, x + w);
			bounds.top = Math.min(bounds.top, y - h);
			bounds.bottom = Math.max(bounds.bottom, y + h);
		}
		for (const item of nodes.values()) {
			const selected = item.id === scene.id;
			const image = el('span', 'node-icon', glyph(item.kind));
			if (item.cycle) image.append(el('span', 'loop', icon('cycle')));
			const title = el('span', 'node-title', item.type);
			const button = el('button', 'object-node', image, title, el('span', 'node-id', address(item)));
			button.title = description(item);
			button.dataset.id = item.id;
			button.setAttribute('aria-label', button.title);
			button.setAttribute('aria-current', selected);
			button.style.left = item.x + 'px';
			button.style.top = item.y + 'px';
			button.onclick = () => selected ? inspect() : select(item.id);
			objects.append(button);
			include(item.x, item.y + 21, 94, 62);
		}

		const parallel = new Map();
		for (const edge of scene.edges) {
			const key = Math.min(edge.from, edge.to) + '/' + Math.max(edge.from, edge.to);
			const list = parallel.get(key) ?? [];
			list.push(edge);
			parallel.set(key, list);
		}
		let upper = bounds.top;
		for (const family of parallel.values()) family.forEach((edge, i) => {
			const a = nodes.get(edge.from), b = nodes.get(edge.to);
			const lane = (i - (family.length - 1) / 2) * 24;
			const strength = edge.strength || 'reference';
			const delta = Math.sign(b.x - a.x);
			const offset = clamp(lane, -20, 20);
			let d, x, y, direction = delta, tx, ty, vertical = false;
			if (a === b) {
				x = a.x + lane;
				y = a.y - 63 - i * 22;
				tx = a.x + 24; ty = a.y - 17;
				direction = -1;
				d = 'M' + (a.x - 24) + ' ' + ty + ' C' + (a.x - 76) + ' ' + ty + ' ' + (a.x - 63) + ' ' + y + ' ' + a.x + ' ' + y +
					' S' + (a.x + 76) + ' ' + ty + ' ' + tx + ' ' + ty;
			} else if (Math.abs(a.column - b.column) > 1) {
				// Close a loop above the other columns instead of drawing
				// through their icons. Rise and descend between columns.
				x = (a.x + b.x) / 2;
				y = upper -= 36;
				const clear = item => ![...nodes.values()].some(node => node.column === item.column && node.y < item.y);
				const up = clear(a), r = 10 * delta, ay = a.y + offset;
				vertical = clear(b);
				const p = up ? a.x : a.x + delta * dx / 2, q = vertical ? b.x : b.x - delta * dx / 2;
				tx = vertical ? b.x : b.x - delta * 32;
				ty = vertical ? b.y - 32 : b.y + offset;
				d = up ? 'M' + p + ' ' + (a.y - 32) :
					'M' + (a.x + delta * 31) + ' ' + ay + ' H' + (p - r) + ' Q' + p + ' ' + ay + ' ' + p + ' ' + (ay - 10);
				d += ' V' + (y + 10) + ' Q' + p + ' ' + y + ' ' + (p + r) + ' ' + y + ' H' + (q - r) +
					' Q' + q + ' ' + y + ' ' + q + ' ' + (y + 10);
				d += vertical ? ' V' + ty : ' V' + (ty - 10) + ' Q' + q + ' ' + ty + ' ' + (q + r) + ' ' + ty + ' H' + tx;
				include(x, y, 3, 3);
			} else if (!delta) {
				direction = a.column < 0 ? 1 : -1;
				x = a.x - direction * (100 + i * 18);
				y = (a.y + b.y) / 2;
				include(x, y, 3, 3);
				tx = b.x - direction * 32; ty = b.y + offset;
				d = 'M' + (a.x - direction * 31) + ' ' + (a.y + offset) + ' H' + x + ' V' + ty + ' H' + tx;
			} else {
				const ax = a.x + 31 * delta, ay = a.y + offset;
				tx = b.x - 32 * delta; ty = b.y + offset;
				const start = a.column !== 0 && (b.column === 0 || scene.edges.filter(e => e.from === a.id).length === 1);
				const mid = ax + (tx - ax) * (start ? .72 : .28) + lane * .55;
				const sign = Math.sign(ty - ay);
				const r = Math.min(10, Math.abs(ty - ay) / 2);
				d = 'M' + ax + ' ' + ay + ' H' + (mid - delta * r) + ' Q' + mid + ' ' + ay + ' ' + mid + ' ' + (ay + sign * r) +
					' V' + (ty - sign * r) + ' Q' + mid + ' ' + ty + ' ' + (mid + delta * r) + ' ' + ty + ' H' + tx;
				x = ay === ty ? (ax + tx) / 2 : start ? (ax + mid) / 2 : (mid + tx) / 2;
				y = (start ? a.y : b.y) + lane - (family.length === 1 ? 12 : 0);
			}
			const arrow = vertical ? 'M' + (tx - 5) + ' ' + (ty - 6) + ' l5 6 l5 -6' :
				'M' + (tx - direction * 6) + ' ' + (ty - 5) + ' L' + tx + ' ' + ty + ' l' + (-direction * 6) + ' 5';
			const wire = svg('g', { class: strength }, svg('path', { d }), svg('path', { class: 'tip', d: arrow }));
			wires.append(wire);
			const extra = edge.count > 1 ? (edge.label ? ' +' + (edge.count - 1) : '×' + edge.count) : '';
			const line = edge.label || (strength === 'weak' || strength === 'unowned' ? strength : '');
			if (line || extra) {
				const label = el('button', 'edge-label ' + strength, el('span', '', line), extra);
				label.title = a.type + ' → ' + b.type + ' · ' + strength + (edge.label ? ' · ' + edge.label : '') + extra;
				label.style.left = x + 'px';
				label.style.top = y + 'px';
				label.onmouseenter = () => wire.classList.add('highlight');
				label.onmouseleave = () => wire.classList.remove('highlight');
				label.onclick = () => {
					if (edge.to === scene.id) inspect('incoming', edge.position);
					else if (edge.from === scene.id) inspect('outgoing', edge.position);
					else select(edge.to);
				};
				labels.append(label);
				include(x, y, 54, 14);
			}
		});
		const hadFocus = world.contains(document.activeElement);
		world.replaceChildren(wires, objects, labels);
		mapNodes(nodes, scene.edges);
		if (hadFocus) viewport.focus({ preventScroll: true });
		if (saved && [saved.x, saved.y, saved.k].every(Number.isFinite) && saved.k >= .08 && saved.k <= 4) {
			fitted = false;
			move({ x: center().x + saved.x, y: center().y + saved.y, k: saved.k });
		} else if (fitted) fit(false);
		else if (scene.id !== selectedId) focus();
		else paint();
		selectedId = scene.id;
	}
	const state = () => fitted ? undefined : { x: camera.x - center().x, y: camera.y - center().y, k: camera.k };
	return { render, fit, focus, pan, state, scale: factor => zoom(factor, center(), center(), true), reset: () => zoom(1 / camera.k, center(), center(), true) };
}
