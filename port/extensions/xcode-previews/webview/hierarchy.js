'use strict';
// The view hierarchy editor: an outline, an exploded 3D view and a property list over one model. Selecting in one
// selects in the others. All text goes through textContent; images are the files the kit wrote, by checked names.
(function () {
	const vscode = acquireVsCodeApi();
	const app = document.getElementById('app');
	const $ = (tag, props, ...children) => {
		const node = document.createElement(tag);
		Object.assign(node, props);
		node.append(...children);
		return node;
	};
	const ROW = 24;

	const search = $('input', { type: 'search', placeholder: 'Filter by class, id or text', ariaLabel: 'Filter views' });
	const hiddenBox = $('input', { type: 'checkbox' });
	const clippedBox = $('input', { type: 'checkbox' });
	const tree = $('div', { id: 'tree', role: 'tree', tabIndex: 0, ariaLabel: 'View hierarchy' });
	const heading = $('h2', { textContent: 'Hierarchy' });
	const left = $('section', {}, heading, $('div', { className: 'bar' }, search), tree);

	const spacing = $('input', { type: 'range', min: 0, max: 120, value: 24, ariaLabel: 'Layer spacing' });
	const rotateReset = $('button', { className: 'secondary', textContent: 'Reset View', title: 'Restore 3D angle and spacing' });
	const flat = $('button', { className: 'secondary', textContent: '2D' });
	const smaller = $('button', { className: 'quiet', textContent: '−', ariaLabel: 'Zoom out' });
	const larger = $('button', { className: 'quiet', textContent: '+', ariaLabel: 'Zoom in' });
	const scaleText = $('span', { className: 'scale' });
	const fit = $('button', { className: 'secondary', textContent: 'Fit', title: 'Fit visible layers without changing the angle (0)' });
	const zoomBar = $('div', { className: 'zoom' }, smaller, scaleText, larger, fit);
	const world = $('div', { id: 'world' });
	const view = $('div', { id: 'view', tabIndex: 0, ariaLabel: 'Exploded view. Drag or use arrows to rotate. Scroll or use plus and minus to zoom. Zero fits.' }, world);
	const center = $('section', {}, $('div', { className: 'heading' }, $('h2', { textContent: 'Exploded View' }), zoomBar),
		$('div', { className: 'bar' }, $('label', {}, 'Spacing', spacing), $('label', {}, hiddenBox, 'Show Hidden'), $('label', {}, clippedBox, 'Show Clipped'), flat, rotateReset), view);

	const props = $('div', { id: 'props' });
	const right = $('section', {}, $('h2', { textContent: 'Properties' }), props);
	app.append(left, center, right);

	let model;
	let imageBase = '';
	let selected = -1;
	let expanded = new Set();
	let rows = [];
	let rotation = { x: 12, y: -28 };
	let zoom = 1;

	// NSStringFromClass can encode a SwiftUI class and its generic arguments. Read just
	// the outer length-prefixed identifier, leaving unfamiliar encodings untouched.
	function displayClass(raw) {
		const parts = /^_Tt(G?)C(7SwiftUI|11SwiftUICore)(?:P33_[0-9A-Fa-f]{32})?([1-9]\d{0,2})([A-Za-z_]\w*)$/.exec(raw);
		if (!parts) return raw;
		const [, generic, module, count, tail] = parts;
		const length = Number(count);
		if (generic ? length >= tail.length : length !== tail.length) return raw;
		return (module === '11SwiftUICore' ? 'SwiftUICore.' : 'SwiftUI.') + tail.slice(0, length);
	}

	let classes = [];
	const label = node => classes[node.id] + (node.accessibilityId ? ` #${node.accessibilityId}` : '') + (node.kind === 'view' ? '' : ` (${node.kind})`);
	const tooltip = node => [label(node), node.accessibilityLabel, classes[node.id] !== node.class && node.class].filter(Boolean).join('\n');
	const fmt = box => box.map(value => Math.round(value * 10) / 10).join(', ');

	function children(id) {
		return childIndex.get(id) ?? [];
	}
	let childIndex = new Map();

	function matches(node, query) {
		return node.class.toLowerCase().includes(query) || classes[node.id].toLowerCase().includes(query) || (node.accessibilityId ?? '').toLowerCase().includes(query) || (node.accessibilityLabel ?? '').toLowerCase().includes(query) || node.properties.some(item => item.value.toLowerCase().includes(query));
	}

	function buildRows() {
		const query = search.value.trim().toLowerCase();
		rows = [];
		const visible = new Set();
		if (query) {
			for (const node of model.nodes) {
				if (matches(node, query)) {
					for (let at = node.id; at !== -1 && !visible.has(at); at = model.nodes[at].parent) visible.add(at);
				}
			}
		}
		const walk = (id) => {
			if (query && !visible.has(id)) return;
			const kids = children(id);
			rows.push(id);
			if (query ? kids.some(kid => visible.has(kid)) : expanded.has(id)) kids.forEach(walk);
		};
		model.roots.forEach(walk);
		const spacer = $('div', { className: 'spacer' });
		spacer.style.height = `${rows.length * ROW}px`;
		tree.replaceChildren(spacer);
		drawRows();
	}

	function drawRows() {
		const spacer = tree.firstChild;
		const first = Math.max(Math.floor(tree.scrollTop / ROW) - 5, 0);
		const last = Math.min(Math.ceil((tree.scrollTop + tree.clientHeight) / ROW) + 5, rows.length);
		const nodes = [];
		tree.removeAttribute('aria-activedescendant');
		for (let index = first; index < last; index++) {
			const node = model.nodes[rows[index]];
			const kids = children(node.id);
			const row = $('div', { id: 'view-' + node.id, className: `row${node.id === selected ? ' selected' : ''}${node.hidden ? ' dim' : ''}`, role: 'treeitem', ariaLevel: node.depth + 1, ariaSelected: node.id === selected });
			if (node.id === selected) tree.setAttribute('aria-activedescendant', row.id);
			row.style.top = `${index * ROW}px`;
			row.style.paddingLeft = `min(32%, ${node.depth * 11 + 3}px)`;
			const open = model.nodes[rows[index + 1]]?.parent === node.id;
			if (kids.length) row.ariaExpanded = open;
			const twisty = $('span', { className: 'twisty', textContent: kids.length ? (open ? '\u25BE' : '\u25B8') : '' });
			twisty.addEventListener('click', event => {
				if (!kids.length) return;
				event.stopPropagation();
				expanded.has(node.id) ? expanded.delete(node.id) : expanded.add(node.id);
				buildRows();
			});
			const size = `${Math.round(node.frame[2])}\u00D7${Math.round(node.frame[3])}`;
			const name = classes[node.id].replace(/^SwiftUI(?:Core)?\./, '');
			const accessible = node.kind === 'accessibility' && node.accessibilityLabel;
			const detail = accessible ? name : node.accessibilityId ? '#' + node.accessibilityId : node.kind === 'view' ? size : node.kind;
			row.title = tooltip(node) + '\n' + size;
			row.append(twisty, $('span', { className: 'name', textContent: accessible || name }), $('span', { className: 'meta', textContent: detail }));
			if (node.conflict) row.append($('span', { className: 'flag', textContent: 'conflict', title: 'Conflicting required constraints' }));
			if (node.ambiguous) row.append($('span', { className: 'flag', textContent: 'ambiguous', title: 'Ambiguous layout' }));
			row.addEventListener('click', () => select(node.id, 'tree'));
			nodes.push(row);
		}
		spacer.replaceChildren(...nodes);
	}
	tree.addEventListener('scroll', () => model && drawRows());
	new ResizeObserver(() => model && drawRows()).observe(tree);
	search.addEventListener('input', () => model && buildRows());
	tree.addEventListener('keydown', event => {
		const at = rows.indexOf(selected);
		const go = index => {
			if (rows[index] !== undefined) {
				event.preventDefault();
				scrollToRow(index);
				select(rows[index], 'tree');
			}
		};
		if (event.key === 'ArrowDown') go(at + 1);
		else if (event.key === 'ArrowUp') go(Math.max(at - 1, 0));
		else if (event.key === 'ArrowRight' && selected >= 0) {
			expanded.add(selected);
			buildRows();
		} else if (event.key === 'ArrowLeft' && selected >= 0) {
			expanded.delete(selected);
			buildRows();
		}
	});

	function scrollToRow(index) {
		if (index * ROW < tree.scrollTop) tree.scrollTop = index * ROW;
		else if ((index + 1) * ROW > tree.scrollTop + tree.clientHeight) tree.scrollTop = (index + 1) * ROW - tree.clientHeight;
	}

	function select(id, from) {
		selected = id;
		if (from !== 'tree') {
			if (!rows.includes(id)) search.value = '';
			for (let at = model.nodes[id].parent; at !== -1; at = model.nodes[at].parent) expanded.add(at);
			buildRows();
			scrollToRow(rows.indexOf(id));
		}
		drawRows();
		for (const layer of world.children) layer.classList.toggle('selected', Number(layer.dataset.id) === id);
		drawProps();
		props.scrollTop = 0;
	}

	// ---- exploded view
	let planes = [];
	let extent;
	let projection;
	let viewportWidth = 0, viewportHeight = 0;
	function drawWorld() {
		if (!model) return;
		viewportWidth = view.clientWidth;
		viewportHeight = view.clientHeight;
		const showHidden = hiddenBox.checked;
		const showClipped = clippedBox.checked;
		const visible = [];
		let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity, depth = 0;
		for (const node of model.nodes) {
			if (visible.length >= 900) break;
			const [x, y, w, h] = node.windowFrame;
			// Ignore frames beyond CSS layout coordinates, which would flatten the rest of the snapshot.
			if (w < 1 || h < 1 || node.windowFrame.some(n => Math.abs(n) > 1e7)) continue;
			if (!showHidden && (node.hidden || node.alpha === 0)) continue;
			if (!showClipped && node.parent >= 0 && outside(node)) continue;
			left = Math.min(left, x);
			top = Math.min(top, y);
			right = Math.max(right, x + w);
			bottom = Math.max(bottom, y + h);
			depth = Math.max(depth, node.depth);
			visible.push(node);
		}
		extent = { width: right - left, height: bottom - top, depth };
		planes = [];
		const layers = visible.map(node => {
			const [x, y, w, h] = node.windowFrame;
			const u = x - (left + right) / 2, v = y - (top + bottom) / 2, z = node.depth - depth / 2;
			planes.push({ left: u, top: v, right: u + w, bottom: v + h, z });
			const layer = $('div', { className: `layer${node.hidden ? ' hiddenview' : ''}${node.id === selected ? ' selected' : ''}` });
			layer.dataset.id = node.id;
			Object.assign(layer.style, {
				left: `${u}px`, top: `${v}px`, width: `${w}px`, height: `${h}px`, transform: `translateZ(calc(${z} * var(--gap)))`,
			});
			if (node.image) layer.append($('img', { src: `${imageBase}/${node.image}`, alt: '' }));
			layer.title = tooltip(node);
			return layer;
		});
		world.replaceChildren(...layers);
		project();
	}

	// A child that lies wholly outside a clipping ancestor cannot be seen on the device.
	function outside(node) {
		for (let at = node.parent; at !== -1; at = model.nodes[at].parent) {
			const parent = model.nodes[at];
			if (!parent.clips) continue;
			const [x, y, w, h] = node.windowFrame;
			const [px, py, pw, ph] = parent.windowFrame;
			if (x + w <= px || y + h <= py || x >= px + pw || y >= py + ph) return true;
		}
		return false;
	}

	// Project the actual layer corners using the same perspective as CSS. Keep the
	// near plane beyond the deepest layer, even at maximum spacing.
	function project() {
		projection = undefined;
		if (!planes.length) {
			scaleText.textContent = '';
			return;
		}
		const gap = Number(spacing.value);
		const distance = Math.max(2400, 2 * Math.hypot(extent.width, extent.height, extent.depth * gap));
		const transform = `perspective(${distance}px) rotateX(${rotation.x}deg) rotateY(${rotation.y}deg)`;
		const m = new DOMMatrix(transform);
		let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
		function corner(x, y, z) {
			const w = m.m14 * x + m.m24 * y + m.m34 * z + 1;
			const u = (m.m11 * x + m.m21 * y + m.m31 * z) / w;
			const v = (m.m12 * x + m.m22 * y + m.m32 * z) / w;
			left = Math.min(left, u);
			top = Math.min(top, v);
			right = Math.max(right, u);
			bottom = Math.max(bottom, v);
		}
		for (const plane of planes) {
			const z = plane.z * gap;
			corner(plane.left, plane.top, z);
			corner(plane.right, plane.top, z);
			corner(plane.left, plane.bottom, z);
			corner(plane.right, plane.bottom, z);
		}
		projection = { transform, width: right - left, height: bottom - top, x: (left + right) / 2, y: (top + bottom) / 2 };
		world.style.setProperty('--gap', gap + 'px');
		applyTransform();
	}

	function applyTransform() {
		if (!projection || !viewportWidth || !viewportHeight) return;
		const { transform, width, height, x, y } = projection;
		const scale = zoom * Math.min(2, Math.max(1, viewportWidth - 32) / width, Math.max(1, viewportHeight - 32) / height);
		world.style.transform = `scale(${scale}) translate(${-x}px, ${-y}px) ${transform}`;
		const percent = Math.round(scale * 100) + '%';
		if (scaleText.textContent !== percent) scaleText.textContent = percent;
	}

	function setZoom(value) {
		zoom = Math.max(0.2, Math.min(8, value));
		applyTransform();
	}
	smaller.addEventListener('click', () => setZoom(zoom / 1.2));
	larger.addEventListener('click', () => setZoom(zoom * 1.2));
	fit.addEventListener('click', () => setZoom(1));
	new ResizeObserver(([entry]) => {
		viewportWidth = entry.contentRect.width;
		viewportHeight = entry.contentRect.height;
		applyTransform();
	}).observe(view);
	let drag;
	view.addEventListener('pointerdown', event => {
		drag = { x: event.clientX, y: event.clientY, moved: false };
		view.setPointerCapture(event.pointerId);
	});
	view.addEventListener('pointermove', event => {
		if (!drag) return;
		const dx = event.clientX - drag.x;
		const dy = event.clientY - drag.y;
		if (!drag.moved && Math.abs(dx) + Math.abs(dy) <= 3) return;
		drag.moved = true;
		rotation = { x: Math.max(-89, Math.min(89, rotation.x - dy * 0.4)), y: rotation.y + dx * 0.4 };
		drag.x = event.clientX;
		drag.y = event.clientY;
		project();
	});
	view.addEventListener('pointercancel', () => { drag = undefined; });
	view.addEventListener('pointerup', event => {
		const click = drag && !drag.moved;
		drag = undefined;
		if (click) {
			const layer = document.elementsFromPoint(event.clientX, event.clientY).find(node => node.classList?.contains('layer'));
			if (layer) select(Number(layer.dataset.id), 'view');
		}
	});
	view.addEventListener('wheel', event => {
		event.preventDefault();
		if (event.deltaY) setZoom(zoom * (event.deltaY < 0 ? 1.1 : 1 / 1.1));
	}, { passive: false });
	view.addEventListener('keydown', event => {
		const step = { ArrowLeft: [0, -5], ArrowRight: [0, 5], ArrowUp: [-5, 0], ArrowDown: [5, 0] }[event.key];
		if (step) {
			event.preventDefault();
			rotation = { x: Math.max(-89, Math.min(89, rotation.x + step[0])), y: rotation.y + step[1] };
			project();
		} else if (['+', '=', '-', '0'].includes(event.key) && !event.metaKey && !event.ctrlKey) {
			event.preventDefault();
			setZoom(event.key === '0' ? 1 : event.key === '-' ? zoom / 1.2 : zoom * 1.2);
		}
	});
	[hiddenBox, clippedBox].forEach(control => control.addEventListener('input', drawWorld));
	spacing.addEventListener('input', project);
	flat.addEventListener('click', () => {
		rotation = { x: 0, y: 0 };
		zoom = 1;
		spacing.value = 0;
		project();
	});
	rotateReset.addEventListener('click', () => {
		rotation = { x: 12, y: -28 };
		zoom = 1;
		spacing.value = 24;
		project();
	});

	// ---- properties
	const cards = new Map();

	function objectLink(name, id, target) {
		if (!model.nodes[id] || (id === selected && !target)) return String(name);
		const link = $('button', { className: 'quiet object-link', textContent: String(name), title: 'Reveal ' + tooltip(model.nodes[id]) });
		link.addEventListener('click', () => {
			select(id, 'properties');
			const card = cards.get(target);
			if (card) {
				card.focus({ preventScroll: true });
				card.scrollIntoView({ block: 'nearest' });
			} else {
				tree.focus({ preventScroll: true });
			}
		});
		return link;
	}

	function section(title, pairs) {
		const list = $('dl');
		pairs.filter(([, value]) => value !== undefined && value !== '').forEach(([name, value, id, original]) => {
			list.append($('dt', { textContent: name }), $('dd', { title: original ?? '' }, objectLink(value, id)));
		});
		return [$('h3', { textContent: title }), list];
	}

	function drawProps() {
		cards.clear();
		props.replaceChildren();
		const node = model?.nodes[selected];
		if (!node) {
			props.append($('div', { className: 'note', textContent: 'Select a view.' }));
			return;
		}
		const out = [];
		if (node.conflict) out.push($('div', { className: 'warn', textContent: 'The highlighted required constraints specify incompatible bounds.' }));
		if (node.ambiguous) out.push($('div', { className: 'warn', textContent: 'This view has an ambiguous layout.' }));
		const parent = model.nodes[node.controllerRoot]?.parentControllerRoot;
		out.push(...section('Identity', [
			['Class', classes[node.id], undefined, node.class], ['Address', node.address], ['Kind', node.kind], ['Accessibility Identifier', node.accessibilityId],
			['Accessibility Label', node.accessibilityLabel], ['Tag', node.tag || undefined],
			['Root Controller', model.nodes[node.windowRoot]?.controller, node.windowRoot],
			[node.controllerRoot === selected ? 'Controller Root View' : 'Controller', node.controller, node.controllerRoot],
			['Parent Controller', model.nodes[parent]?.controller, parent],
		]));
		out.push(...section('Frame', [['Frame', fmt(node.frame)], ['Bounds', fmt(node.bounds)], ['In Window', fmt(node.windowFrame)]]));
		out.push(...section('View', [['Alpha', node.alpha], ['Hidden', node.hidden], ['Clips', node.clips], ['Opaque', node.opaque], ['Interaction', node.interaction], ['Background', node.background], ['Tint', node.tint]]));
		const layer = node.layer;
		out.push(...section('Layer', [['Class', layer.class], ['Corner Radius', layer.cornerRadius], ['Border', layer.borderWidth ? `${layer.borderWidth} ${layer.borderColor ?? ''}` : undefined], ['Opacity', layer.opacity], ['Z Position', layer.zPosition || undefined], ['Shadow', layer.shadow ? `${layer.shadow.opacity} / ${layer.shadow.radius}` : undefined], ['Masked', layer.hasMask]]));
		if (node.properties.length) out.push(...section('Properties', node.properties.map(item => [item.name, item.value])));
		for (const [title, items] of [
			['Installed Constraints', node.constraints],
			['Affecting Layout', node.layoutConstraints],
			['Related Constraints', node.relatedConstraints.map(resolveConstraint)],
		]) {
			if (items.length) {
				out.push($('h3', { textContent: `${title} (${items.length})` }));
				items.forEach(item => out.push(constraint(item)));
			}
		}
		if (node.image) out.push($('img', { id: 'preview', src: `${imageBase}/${node.image}`, alt: 'Layer image' }));
		props.append(...out);
	}

	function resolveConstraint(ref) {
		const node = model.nodes[ref.node];
		return (ref.layout ? node.layoutConstraints : node.constraints)[ref.index];
	}

	const attributes = ['', 'left', 'right', 'top', 'bottom', 'leading', 'trailing', 'width', 'height', 'centerX', 'centerY',
		'lastBaseline', 'firstBaseline', 'leftMargin', 'rightMargin', 'topMargin', 'bottomMargin', 'leadingMargin',
		'trailingMargin', 'centerXWithinMargins', 'centerYWithinMargins'];

	function equation(item) {
		const line = $('div', { title: item.description });
		const relation = ['≤', '=', '≥'][item.relation + 1];
		const fixed = item.second === '-' && item.secondAttribute === 0;
		if (!relation || !item.first || !attributes[item.firstAttribute] || item.constant === undefined ||
			(!fixed && (!item.second || !attributes[item.secondAttribute] || item.multiplier === undefined))) {
			line.textContent = item.description || 'Incomplete constraint';
			return line;
		}
		function anchor(name, id, guide, attribute) {
			const view = model.nodes[id];
			const owner = view && (label(view) + ' ' + view.address);
			const target = guide && owner ? name + ' (' + owner + ')' : owner || name;
			line.append(objectLink(target, id), '.' + attributes[attribute]);
		}
		anchor(item.first, item.firstNode, item.firstGuideOwner, item.firstAttribute);
		line.append(' ' + relation + ' ');
		if (fixed) {
			line.append(String(item.constant));
		} else {
			if (item.multiplier !== 1) line.append(item.multiplier + ' × ');
			anchor(item.second, item.secondNode, item.secondGuideOwner, item.secondAttribute);
			if (item.constant) line.append((item.constant < 0 ? ' − ' : ' + ') + Math.abs(item.constant));
		}
		return line;
	}

	function constraint(item) {
		const card = $('div', { tabIndex: -1, className: `constraint${item.active === false ? ' inactive' : ''}${item.conflict ? ' conflict' : ''}` });
		cards.set(item, card);
		if (item.identifier) card.append($('strong', { textContent: item.identifier }));
		card.append(equation(item));
		const status = item.active === false ? 'Inactive' : item.active ? 'Active' : 'Unknown State';
		card.append($('div', { textContent: status + (item.priority === undefined ? '' : ' · Priority ' + item.priority) }));
		if (item.owner !== undefined && item.owner !== selected) {
			card.append($('div', {}, 'Installed on ', objectLink(label(model.nodes[item.owner]), item.owner)));
		}
		if (item.conflictWith) {
			const peer = resolveConstraint(item.conflictWith);
			card.append($('div', {}, 'Conflicts with ', objectLink(peer.identifier || equation(peer).textContent, item.conflictWith.node, peer)));
		}
		return card;
	}

	window.addEventListener('message', ({ data }) => {
		if (data.type !== 'hierarchy') return;
		model = data.model;
		classes = model.nodes.map(node => displayClass(node.class));
		heading.textContent = model.truncated ? 'Hierarchy (Partial)' : 'Hierarchy';
		imageBase = data.imageBase;
		childIndex = new Map();
		for (const node of model.nodes) if (node.parent >= 0) (childIndex.get(node.parent) ?? childIndex.set(node.parent, []).get(node.parent)).push(node.id);
		expanded = new Set(model.roots);
		model.nodes.filter(node => node.depth < 2).forEach(node => expanded.add(node.id));
		buildRows();
		drawWorld();
		drawProps();
	});
	vscode.postMessage({ type: 'ready' });
})();
