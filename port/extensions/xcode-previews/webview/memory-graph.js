'use strict';
// All navigation stays inside the normalized tree. A graph never grants access to a file or a process.
(function () {
	const vscode = acquireVsCodeApi();
	const element = (tag, options, ...children) => {
		const node = Object.assign(document.createElement(tag), options);
		node.append(...children);
		return node;
	};
	const count = element('span', { className: 'muted', role: 'status' });
	const search = element('input', { type: 'search', placeholder: 'Filter by type or address', ariaLabel: 'Filter memory graph', maxLength: 160 });
	const spacer = element('div', { className: 'spacer' });
	const tree = element('div', { id: 'tree', role: 'tree', ariaLabel: 'Reference tree', tabIndex: 0 }, spacer);
	const details = element('section', { id: 'details' });
	const header = element('header', {}, element('h2', { textContent: 'Reference Tree' }), count);
	const explanation = 'macOS leaks shows one possible path per allocation. References may be stale. A path alone cannot establish ownership or a leak.';
	const note = element('p', { className: 'muted' });
	document.getElementById('app').append(element('section', {}, header, search, tree), details, note);

	const ROW = 26;
	const expanded = new Set();
	const bytes = size => Number.isSafeInteger(size) ? size.toLocaleString() + ' B' : '';
	const label = node => node.address ? node.type + ' ' + node.address : node.type;
	const positions = new Map();
	let nodes = [];
	let rows = [];
	let selected = -1;
	let partial = false;
	let query = '';

	function filter() {
		query = search.value.trim().toLowerCase();
		const visible = new Set();
		let matches = 0;
		let first = -1;
		for (const node of nodes) {
			if (!query) {
				if (node.parent === -1 || (expanded.has(node.parent) && visible.has(node.parent))) visible.add(node.id);
			} else if (node.key.includes(query)) {
				if (first < 0) first = node.id;
				matches++;
				for (let at = node.id; at >= 0 && !visible.has(at); at = nodes[at].parent) visible.add(at);
			}
		}
		rows = nodes.filter(node => visible.has(node.id));
		positions.clear();
		rows.forEach((node, index) => positions.set(node.id, index));
		if (query && !nodes[selected]?.key.includes(query)) selected = first;
		else if (!visible.has(selected)) selected = rows[0]?.id ?? -1;
		count.textContent = (partial ? 'Partial · ' : '') + (query ? matches.toLocaleString() + ' matched' : nodes.length.toLocaleString() + ' nodes');
		spacer.style.height = rows.length * ROW + 'px';
	}

	function drawRows() {
		const start = Math.max(0, Math.floor(tree.scrollTop / ROW) - 4);
		const end = Math.min(rows.length, Math.ceil((tree.scrollTop + tree.clientHeight) / ROW) + 4);
		const visible = [];
		const maxIndent = tree.clientWidth * 0.32;
		tree.removeAttribute('aria-activedescendant');
		for (let index = start; index < end; index++) {
			const node = rows[index];
			const open = rows[index + 1]?.parent === node.id;
			const twist = element('span', { className: 'twist' });
			const row = element('div', {
				id: 'allocation-' + node.id, className: 'row', role: 'treeitem', ariaLevel: node.depth + 1,
				ariaSelected: node.id === selected, title: label(node),
			}, twist, element('span', { className: 'type', textContent: node.type }), element('span', { className: 'address', textContent: node.address ?? '' }), element('span', { className: 'bytes', textContent: bytes(node.size) }));
			row.style.top = index * ROW + 'px';
			row.style.paddingLeft = Math.min(node.depth * 14 + 6, maxIndent) + 'px';
			if (node.id === selected) tree.setAttribute('aria-activedescendant', row.id);
			if (node.children.length) {
				twist.textContent = open ? '▾' : '▸';
				row.ariaExpanded = open;
				twist.addEventListener('click', event => {
					event.stopPropagation();
					toggle(node);
				});
			}
			row.addEventListener('click', () => select(node.id));
			visible.push(row);
		}
		spacer.replaceChildren(...visible);
	}

	function link(node) {
		const button = element('button', { className: 'quiet link', textContent: label(node) });
		button.addEventListener('click', () => {
			if (!positions.has(node.id)) search.value = '';
			for (let at = node.parent; at >= 0; at = nodes[at].parent) expanded.add(at);
			filter();
			select(node.id);
			tree.focus({ preventScroll: true });
		});
		return button;
	}

	function describe() {
		const node = nodes[selected];
		details.replaceChildren();
		details.scrollTop = 0;
		if (!node) {
			details.append(element('h2', { textContent: 'No matches' }));
			return;
		}
		details.append(element('h2', { textContent: node.type }));
		if (node.address) details.append(element('code', { textContent: node.address }));
		if (bytes(node.size)) details.append(element('p', { textContent: (node.kind === 'region' ? 'Virtual span  ' : 'Allocation size  ') + bytes(node.size) }));
		const path = [];
		for (let at = node.parent; at >= 0; at = nodes[at].parent) path.push(link(nodes[at]));
		if (path.length) details.append(element('h3', { textContent: 'Path From Root' }), ...path.reverse());
		else details.append(element('p', { className: 'muted', textContent: 'Root of a displayed branch' }));
		if (node.children.length) {
			details.append(element('h3', { textContent: 'References Shown (' + node.children.length + ')' }));
			for (const id of node.children.slice(0, 60)) details.append(link(nodes[id]));
			if (node.children.length > 60) details.append(element('p', { className: 'muted', textContent: 'Expand the tree to see all children.' }));
		}
	}

	function select(id) {
		selected = id;
		const index = positions.get(id);
		if (index === undefined) tree.scrollTop = 0;
		else if (index * ROW < tree.scrollTop || (index + 1) * ROW > tree.scrollTop + tree.clientHeight) {
			tree.scrollTop = Math.max(0, index * ROW - tree.clientHeight / 2);
		}
		drawRows();
		describe();
	}

	function toggle(node) {
		const open = rows[positions.get(node.id) + 1]?.parent === node.id;
		if (query) search.value = '';
		if (open) expanded.delete(node.id);
		else expanded.add(node.id);
		for (let at = node.parent; at >= 0; at = nodes[at].parent) expanded.add(at);
		filter();
		select(node.id);
	}

	search.addEventListener('input', () => { filter(); select(selected); });
	tree.addEventListener('scroll', drawRows);
	new ResizeObserver(drawRows).observe(tree);
	tree.addEventListener('keydown', event => {
		const node = nodes[selected];
		if (!node) return;
		const index = positions.get(selected);
		switch (event.key) {
			case 'Home': select(rows[0].id); break;
			case 'End': select(rows.at(-1).id); break;
			case 'ArrowUp': select(rows[index - 1]?.id ?? selected); break;
			case 'ArrowDown': select(rows[index + 1]?.id ?? selected); break;
			case 'ArrowRight':
				if (!query && node.children.length && !expanded.has(selected)) toggle(node);
				else if (rows[index + 1]?.parent === selected) select(rows[index + 1].id);
				break;
			case 'ArrowLeft':
				if (!query && node.children.length && expanded.has(selected)) toggle(node);
				else if (node.parent >= 0) select(node.parent);
				break;
			default: return;
		}
		event.preventDefault();
	});

	window.addEventListener('message', ({ data }) => {
		if (data.type !== 'memoryGraph') return;
		partial = data.model.partial;
		note.textContent = (partial ? 'Some nodes were omitted. Search covers imported nodes only. ' : '') + explanation;
		nodes = [];
		expanded.clear();
		for (const item of data.model.nodes) {
			const id = nodes.length;
			const parent = nodes[item.parent];
			nodes.push({ ...item, id, key: label(item).toLowerCase(), children: [], depth: parent ? parent.depth + 1 : 0 });
			if (parent) parent.children.push(id);
			else expanded.add(id);
		}
		filter();
		select(selected);
	});
	vscode.postMessage({ type: 'ready' });
})();
