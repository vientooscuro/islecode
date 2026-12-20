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
	const rotateReset = $('button', { className: 'secondary', textContent: 'Reset View' });
	const flat = $('button', { textContent: '2D' });
	const world = $('div', { id: 'world' });
	const view = $('div', { id: 'view', tabIndex: 0, ariaLabel: 'Exploded view. Drag to rotate, scroll to zoom.' }, world);
	const center = $('section', {}, $('h2', { textContent: 'Exploded View' }), $('div', { className: 'bar' }, $('label', {}, 'Spacing', spacing), $('label', {}, hiddenBox, 'Show Hidden'), $('label', {}, clippedBox, 'Show Clipped'), flat, rotateReset), view);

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

	const label = node => node.class + (node.accessibilityId ? ` #${node.accessibilityId}` : '') + (node.kind === 'layer' ? ' (layer)' : node.kind === 'accessibility' ? ' (accessibility)' : '');
	const fmt = box => box.map(value => Math.round(value * 10) / 10).join(', ');

	function children(id) {
		return childIndex.get(id) ?? [];
	}
	let childIndex = new Map();

	function matches(node, query) {
		return node.class.toLowerCase().includes(query) || (node.accessibilityId ?? '').toLowerCase().includes(query) || (node.accessibilityLabel ?? '').toLowerCase().includes(query) || node.properties.some(item => item.value.toLowerCase().includes(query));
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
		for (let index = first; index < last; index++) {
			const node = model.nodes[rows[index]];
			const kids = children(node.id);
			const row = $('div', { className: `row${node.id === selected ? ' selected' : ''}${node.hidden ? ' dim' : ''}`, role: 'treeitem', ariaLevel: node.depth + 1, ariaSelected: node.id === selected });
			row.style.top = `${index * ROW}px`;
			row.style.paddingLeft = `${node.depth * 14 + 4}px`;
			const twisty = $('span', { className: 'twisty', textContent: kids.length ? (expanded.has(node.id) ? '\u25BE' : '\u25B8') : '' });
			twisty.addEventListener('click', event => {
				event.stopPropagation();
				expanded.has(node.id) ? expanded.delete(node.id) : expanded.add(node.id);
				buildRows();
			});
			row.append(twisty, $('span', { textContent: label(node) }), $('span', { className: 'meta', textContent: `${Math.round(node.frame[2])}\u00D7${Math.round(node.frame[3])}` }));
			if (node.conflict) row.append($('span', { className: 'flag', textContent: 'conflict', title: 'Conflicting required constraints' }));
			if (node.ambiguous) row.append($('span', { className: 'flag', textContent: 'ambiguous', title: 'Ambiguous layout' }));
			row.addEventListener('click', () => select(node.id, 'tree'));
			nodes.push(row);
		}
		spacer.replaceChildren(...nodes);
	}
	tree.addEventListener('scroll', () => model && drawRows());
	search.addEventListener('input', () => model && buildRows());
	tree.addEventListener('keydown', event => {
		const at = rows.indexOf(selected);
		const go = index => {
			if (rows[index] !== undefined) {
				event.preventDefault();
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

	function reveal(id) {
		for (let at = model.nodes[id].parent; at !== -1; at = model.nodes[at].parent) expanded.add(at);
		buildRows();
		const index = rows.indexOf(id);
		if (index >= 0 && (index * ROW < tree.scrollTop || (index + 1) * ROW > tree.scrollTop + tree.clientHeight)) tree.scrollTop = Math.max(index * ROW - tree.clientHeight / 2, 0);
		drawRows();
	}

	function select(id, from) {
		selected = id;
		if (from !== 'tree') reveal(id);
		else drawRows();
		for (const layer of world.children) layer.classList.toggle('selected', Number(layer.dataset.id) === id);
		drawProps();
	}

	// ---- exploded view
	function drawWorld() {
		if (!model) return;
		const screen = model.screen;
		const showHidden = hiddenBox.checked;
		const showClipped = clippedBox.checked;
		const gap = Number(spacing.value);
		const layers = [];
		const origin = model.nodes[model.roots[0]]?.windowFrame ?? [0, 0, screen.width, screen.height];
		for (const node of model.nodes) {
			if (layers.length >= 900) break;
			const [x, y, w, h] = node.windowFrame;
			if (w < 1 || h < 1) continue;
			if (!showHidden && (node.hidden || node.alpha === 0)) continue;
			if (!showClipped && node.parent >= 0 && outside(node)) continue;
			const layer = $('div', { className: `layer${node.hidden ? ' hiddenview' : ''}${node.id === selected ? ' selected' : ''}` });
			layer.dataset.id = node.id;
			Object.assign(layer.style, {
				left: `${x - origin[0]}px`, top: `${y - origin[1]}px`, width: `${w}px`, height: `${h}px`, transform: `translateZ(${node.depth * gap}px)`,
			});
			if (node.image) layer.append($('img', { src: `${imageBase}/${node.image}`, alt: '' }));
			layer.title = label(node);
			layers.push(layer);
		}
		world.style.width = `${origin[2]}px`;
		world.style.height = `${origin[3]}px`;
		world.style.marginLeft = `${-origin[2] / 2}px`;
		world.style.marginTop = `${-origin[3] / 2}px`;
		world.replaceChildren(...layers);
		applyTransform();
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

	function applyTransform() {
		world.style.transform = `scale(${zoom}) rotateX(${rotation.x}deg) rotateY(${rotation.y}deg)`;
	}
	let drag;
	view.addEventListener('pointerdown', event => {
		drag = { x: event.clientX, y: event.clientY, moved: false };
		view.setPointerCapture(event.pointerId);
	});
	view.addEventListener('pointermove', event => {
		if (!drag) return;
		const dx = event.clientX - drag.x;
		const dy = event.clientY - drag.y;
		if (Math.abs(dx) + Math.abs(dy) > 3) drag.moved = true;
		rotation = { x: Math.max(-89, Math.min(89, rotation.x - dy * 0.4)), y: rotation.y + dx * 0.4 };
		drag.x = event.clientX;
		drag.y = event.clientY;
		applyTransform();
	});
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
		zoom = Math.max(0.2, Math.min(4, zoom * (event.deltaY < 0 ? 1.1 : 0.9)));
		applyTransform();
	}, { passive: false });
	view.addEventListener('keydown', event => {
		const step = { ArrowLeft: [0, -5], ArrowRight: [0, 5], ArrowUp: [-5, 0], ArrowDown: [5, 0] }[event.key];
		if (step) {
			event.preventDefault();
			rotation = { x: rotation.x + step[0], y: rotation.y + step[1] };
			applyTransform();
		}
	});
	[spacing, hiddenBox, clippedBox].forEach(control => control.addEventListener('input', drawWorld));
	flat.addEventListener('click', () => {
		rotation = { x: 0, y: 0 };
		spacing.value = 0;
		drawWorld();
	});
	rotateReset.addEventListener('click', () => {
		rotation = { x: 12, y: -28 };
		zoom = 1;
		spacing.value = 24;
		drawWorld();
	});

	// ---- properties
	function section(title, pairs) {
		const list = $('dl');
		pairs.filter(([, value]) => value !== undefined && value !== '').forEach(([name, value]) => list.append($('dt', { textContent: name }), $('dd', { textContent: String(value) })));
		return [$('h3', { textContent: title }), list];
	}

	function drawProps() {
		props.replaceChildren();
		const node = model?.nodes[selected];
		if (!node) {
			props.append($('div', { className: 'note', textContent: 'Select a view.' }));
			return;
		}
		const out = [];
		if (node.conflict) out.push($('div', { className: 'warn', textContent: 'The highlighted required constraints specify incompatible bounds.' }));
		if (node.ambiguous) out.push($('div', { className: 'warn', textContent: 'This view has an ambiguous layout.' }));
		out.push(...section('Identity', [['Class', node.class], ['Address', node.address], ['Kind', node.kind], ['Accessibility Identifier', node.accessibilityId], ['Accessibility Label', node.accessibilityLabel], ['Controller', node.controller], ['Tag', node.tag || undefined]]));
		out.push(...section('Frame', [['Frame', fmt(node.frame)], ['Bounds', fmt(node.bounds)], ['In Window', fmt(node.windowFrame)]]));
		out.push(...section('View', [['Alpha', node.alpha], ['Hidden', node.hidden], ['Clips', node.clips], ['Opaque', node.opaque], ['Interaction', node.interaction], ['Background', node.background], ['Tint', node.tint]]));
		const layer = node.layer;
		out.push(...section('Layer', [['Class', layer.class], ['Corner Radius', layer.cornerRadius], ['Border', layer.borderWidth ? `${layer.borderWidth} ${layer.borderColor ?? ''}` : undefined], ['Opacity', layer.opacity], ['Z Position', layer.zPosition || undefined], ['Shadow', layer.shadow ? `${layer.shadow.opacity} / ${layer.shadow.radius}` : undefined], ['Masked', layer.hasMask]]));
		if (node.properties.length) out.push(...section('Properties', node.properties.map(item => [item.name, item.value])));
		const own = node.constraints;
		const affecting = node.layoutConstraints.filter(item => !own.some(mine => mine.description === item.description));
		if (own.length) {
			out.push($('h3', { textContent: `Constraints (${own.length})` }));
			own.forEach(item => out.push(constraint(item)));
		}
		if (affecting.length) {
			out.push($('h3', { textContent: `Affecting Layout (${affecting.length})` }));
			affecting.forEach(item => out.push(constraint(item)));
		}
		if (node.image) out.push($('img', { id: 'preview', src: `${imageBase}/${node.image}`, alt: 'Layer image' }));
		props.append(...out);
	}

	function constraint(item) {
		return $('div', { className: `constraint${item.active ? '' : ' inactive'}${item.conflict ? ' conflict' : ''}`, textContent: `${item.description}${item.identifier ? ` [${item.identifier}]` : ''} priority ${item.priority}${item.active ? '' : ' (inactive)'}` });
	}

	window.addEventListener('message', ({ data }) => {
		if (data.type !== 'hierarchy') return;
		model = data.model;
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
