'use strict';

// Read only the two on-screen frames. Use the active size class from the outline, including its layout guide insets.
globalThis.StoryboardGuides = function guides(svg) {
	let last, layer;
	const clamp = (n, min, max) => Math.max(min, Math.min(max, n));
	function describe(scene, id) {
		const entries = new Map();
		const pending = scene.objects.map(node => ({ node }));
		let equation;
		while (pending.length) {
			const entry = pending.pop();
			const { node } = entry;
			entries.set(node.id, entry);
			for (const child of node.children) pending.push({ node: child, parent: node });
			equation ??= node.constraints.find(c => c.id === id);
		}
		return equation && { equation, first: entries.get(equation.first), second: entries.get(equation.second) };
	}

	function endpoint(entry, attr, box, zoom, origin) {
		if (!entry) return;
		const { node, parent } = entry;
		const owner = node.kind === 'guide' ? parent : node;
		const element = owner?.kind === 'controller' ? box.screen : owner && box.screen.querySelector(`.cv-v[data-id="${CSS.escape(owner.id)}"]`);
		if (!element) return;
		const rect = element.getBoundingClientRect();
		let x = (rect.left - origin.left) / zoom, y = (rect.top - origin.top) / zoom;
		let w = rect.width / zoom, h = rect.height / zoom;
		const { top = 0, bottom = 0, left = 0, right = 0 } = box.insets;
		if (node.kind === 'guide') {
			const root = owner === box.body || box.body?.children.includes(owner);
			if (node.guide === 'topLayoutGuide') h = top;
			else if (node.guide === 'bottomLayoutGuide') { y += h - bottom; h = bottom; }
			else if (node.guide === 'keyboard' && root) {
				const height = box.insets.keyboard ?? bottom;
				y += h - height;
				h = height;
			} else if (node.guide === 'contentLayoutGuide') {
				[w, h] = box.guideSizes?.get(node.id) ?? [w, h];
			} else if (node.guide === 'safeArea') {
				if (root) {
					x += left; y += top;
					w -= left + right; h -= top + bottom;
				}
			} else if (node.guide !== 'frameLayoutGuide') return;
		}
		const horizontal = /^(?:left|right|leading|trailing|centerX|width)/.test(attr);
		const dimension = attr === 'width' || attr === 'height';
		const value = globalThis.StoryboardLayout.measure(node, { x, y, w, h }, attr);
		if (!Number.isFinite(value)) return;
		return { x, y, w, h, value, horizontal, dimension, start: horizontal ? y : x, end: horizontal ? y + h : x + w };
	}

	return function highlight(box, state, zoom) {
		const size = state.tab === 'size' && state.inspect?.size;
		if (last?.size === size && last?.box === box && last?.zoom === zoom && (!layer || layer.isConnected)) return;
		layer?.remove();
		layer = undefined;
		last = undefined;
		if (!box?.built || !size) return;
		const active = size.constraints.find(c => c.fields) ?? size.referencing.find(c => c.fields);
		if (!active) { last = { box, size, zoom }; return; }
		const match = describe(box.scene, active.id);
		if (!match) return;
		const c = match.equation;
		const origin = box.screen.getBoundingClientRect();
		const a = endpoint(match.first, c.firstAttribute, box, zoom, origin);
		const b = endpoint(match.second, c.secondAttribute, box, zoom, origin);
		if (!a || (c.second && !b)) return;
		const inactive = c.isActive === false;
		const conflict = box.issues.some(issue => issue.id === c.id && issue.reason === 'conflict');
		const { w, h } = box.rect;
		const unit = clamp(1 / zoom, .65, 2.5);
		const color = conflict ? '#d13239' : inactive ? '#727785' : '#0879eb';
		const drawing = svg('svg', { class: 'cv-equation', 'data-id': c.id, 'data-first': c.first, 'data-second': c.second ?? '',
			'data-inactive': inactive, width: w, height: h, 'aria-hidden': 'true' });
		const line = (x1, y1, x2, y2, hint = false) => drawing.append(svg('line', {
			x1, y1, x2, y2, stroke: color, 'stroke-width': unit * (hint ? 1 : 1.7),
			'stroke-dasharray': hint || inactive ? `${unit * 4} ${unit * 2.5}` : 'none', opacity: hint ? .72 : 1,
		}));
		const mark = (x, y) => drawing.append(svg('circle', { cx: x, cy: y, r: unit * 2.7, fill: color, stroke: 'white', 'stroke-width': unit }));
		function dimension(item) {
			const offset = unit * 10;
			if (item.horizontal) {
				const y = item.y > offset + 3 ? item.y - offset : item.y + item.h + offset;
				line(item.x, y, item.x + item.w, y);
				mark(item.x, y); mark(item.x + item.w, y);
				return [item.x + item.w / 2, y];
			}
			const x = item.x > offset + 3 ? item.x - offset : item.x + item.w + offset;
			line(x, item.y, x, item.y + item.h);
			mark(x, item.y); mark(x, item.y + item.h);
			return [x, item.y + item.h / 2];
		}
		let cx, cy;
		if (a.dimension) {
			[cx, cy] = dimension(a);
			if (b) dimension(b);
		} else if (b) {
			const overlap = Math.max(a.start, b.start);
			const end = Math.min(a.end, b.end);
			const center = (overlap + end) / 2;
			const point = (pos, cross) => a.horizontal ? [pos, cross] : [cross, pos];
			const same = Math.abs(a.value - b.value) < .01;
			const start = same ? Math.min(a.start, b.start) : center;
			const stop = same ? Math.max(a.end, b.end) : center;
			for (const item of [a, b]) line(...point(item.value, Math.min(item.start, center)), ...point(item.value, Math.max(item.end, center)), true);
			const from = point(a.value, start), to = point(b.value, stop);
			line(...from, ...to);
			mark(...from); mark(...to);
			[cx, cy] = point((a.value + b.value) / 2, same ? clamp(a.start - 15 * unit, start, stop) : center);
		} else return;
		const relation = c.relation === 'lessThanOrEqual' ? '≤ ' : c.relation === 'greaterThanOrEqual' ? '≥ ' : '';
		const factor = c.multiplier && Number(c.multiplier) !== 1;
		const amount = Number((c.constant ?? 0).toFixed(2));
		const label = relation + (factor ? `${c.multiplier}${amount ? (amount > 0 ? ' +' : ' ') + amount : ''}` : String(amount));
		const width = (Math.min(label.length, 20) * 6.6 + 14) * unit;
		const height = 18 * unit;
		const x = clamp(cx + (a.horizontal ? 0 : 14 * unit + width / 2), width / 2 + 2, w - width / 2 - 2);
		const y = clamp(cy - (a.horizontal ? 15 * unit : 0), height / 2 + 2, h - height / 2 - 2);
		drawing.append(svg('rect', { x: x - width / 2, y: y - height / 2, width, height, rx: unit * 5, fill: color, stroke: '#fff9', 'stroke-width': unit }));
		const text = svg('text', { x, y: y + unit * 3.8, 'text-anchor': 'middle', fill: 'white', 'font-size': 11 * unit, 'font-weight': 600 });
		text.textContent = label.length > 20 ? label.slice(0, 19) + '…' : label;
		drawing.append(text);
		layer = box.screen.appendChild(drawing);
		last = { box, size, zoom };
	};
};
