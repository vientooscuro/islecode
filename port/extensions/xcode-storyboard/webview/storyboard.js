'use strict';
// The page of the Storyboard editor: an outline, the canvas (canvas.js) and an inspector. Everything from the document is
// drawn with textContent; the extension sends outlines and inspector data, the page sends small messages back.
(function () {
	const vscode = acquireVsCodeApi();
	const ROW = 22;
	const state = { scenes: new Map(), order: [], meta: undefined, selected: undefined, inspect: undefined, expanded: new Set(), collapsed: new Set(), filter: '', error: undefined, tab: 'identity' };
	const send = message => vscode.postMessage(message);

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
	const filter = outlinePane.appendChild(h('input', { id: 'outline-filter', type: 'search', placeholder: 'Filter', 'aria-label': 'Filter the outline', oninput: event => { state.filter = event.target.value.toLowerCase(); rebuild(); } }));
	const tree = outlinePane.appendChild(h('div', { id: 'tree', role: 'tree', tabindex: '0', 'aria-label': 'Document Outline' }));
	const spacer = tree.appendChild(h('div', { class: 'spacer' }));
	const issuesPane = outlinePane.appendChild(h('div', { id: 'issues', role: 'region', 'aria-label': 'Issues', hidden: true }));
	const canvasPane = main.appendChild(h('div', { id: 'canvas-pane' }));
	const inspectorPane = main.appendChild(h('div', { id: 'inspector' }));
	const title = toolbar.appendChild(h('span', { class: 'title', text: 'Loading...' }));
	toolbar.append(h('span', { class: 'spacer' }));
	toolbar.append(h('button', { text: 'Validate', title: 'Compile with ibtool and list its errors and warnings', onclick: () => send({ type: 'validate' }) }));
	toolbar.append(h('button', { text: 'Open as Text', title: 'Reopen this file in the text editor', onclick: () => send({ type: 'openText' }) }));

	// Outline

	let rows = [];
	const GLYPHS = { viewController: 'VC', tableViewController: 'TC', collectionViewController: 'CC', navigationController: 'NC', tabBarController: 'TB', splitViewController: 'SP', view: 'V', label: 'Aa', button: 'Bt', imageView: 'Im', textField: 'Tf', textView: 'Tv', stackView: 'St', scrollView: 'Sc', tableView: 'Tb', collectionView: 'Cl', switch: 'Sw', slider: 'Sl', segmentedControl: 'Sg', placeholder: 'FR', tableViewCell: 'Ce', collectionViewCell: 'Ce', navigationItem: 'Ni', tabBarItem: 'Ti', barButtonItem: 'Bb', viewLayoutGuide: 'SA' };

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
			case 'scene': return row.scene.title + (row.scene.initial ? '  (Initial)' : '');
			case 'node': return row.node.name;
			case 'link': return row.link.label;
			case 'group': return row.group.label;
			default: return row.constraint.label;
		}
	}

	function selectableId(row) {
		return row.kind === 'scene' ? row.scene.objects.find(o => o.kind === 'controller')?.id ?? row.scene.objects[0]?.id : row.kind === 'node' ? row.node.id : undefined;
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
			node.className = `row ${row.kind}${isSelected(row) ? ' selected' : ''}${row.link?.broken || row.constraint?.broken ? ' broken' : ''}`;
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
				h('span', { class: 'badge', text: row.kind === 'node' ? GLYPHS[row.node.tag] ?? '▫' : row.kind === 'scene' ? '▭' : row.kind === 'link' ? '↪' : row.kind === 'constraint' ? '⟷' : '' }),
				h('span', { class: 'name', text: labelOf(row) }),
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

	function activate(row) {
		const id = selectableId(row) ?? (row.kind === 'constraint' ? row.constraint.owner : undefined);
		state.selectedRow = row.kind === 'scene' ? row.id : undefined;
		if (row.kind === 'node' || row.kind === 'scene') choose(id);
		else if (row.kind === 'constraint' || row.kind === 'link') {
			const owner = ownerOf(row.id);
			if (owner) choose(owner, row.id);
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
		state.selected = id;
		state.focus = focus;
		state.inspect = state.inspect?.id === id ? state.inspect : undefined;
		send({ type: 'select', id });
		revealInTree(id);
		paint();
		renderInspector();
		canvas?.select?.(id);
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
		if (event.target.classList.contains('twisty') && row.hasKids) toggle(row, !(row.kind === 'group' ? row.open : isOpen(row.id, row.depth)));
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

	const TABS = [['identity', 'Identity'], ['attributes', 'Attributes'], ['size', 'Size'], ['connections', 'Connections']];
	let inspectorSignature = '';
	const fieldSetters = new Map();

	function hex(color) {
		const part = value => Math.round(Math.max(0, Math.min(1, value)) * 255).toString(16).padStart(2, '0');
		return `#${part(color.r)}${part(color.g)}${part(color.b)}`;
	}

	function colorControl(field, id) {
		const systems = globalThis.StoryboardColors?.names ?? [];
		const kind = h('select', { 'aria-label': `${field.label} kind` }, ...[['default', 'Default'], ['system', 'System'], ['rgb', 'Custom'], ['gray', 'Gray']].map(([value, label]) => h('option', { value, text: label })));
		const name = h('select', { 'aria-label': `${field.label} system color` }, ...systems.map(item => h('option', { value: item, text: item.replace(/Color$/, '') })));
		const picker = h('input', { type: 'color', 'aria-label': `${field.label} color` });
		const alpha = h('input', { type: 'number', min: '0', max: '1', step: '0.05', class: 'n', 'aria-label': `${field.label} alpha`, style: { width: '4em' } });
		const commit = () => {
			let value;
			if (kind.value === 'system') value = { kind: 'system', name: name.value };
			else if (kind.value === 'rgb') {
				const m = /^#(..)(..)(..)$/.exec(picker.value);
				value = { kind: 'rgb', r: parseInt(m[1], 16) / 255, g: parseInt(m[2], 16) / 255, b: parseInt(m[3], 16) / 255, a: Number(alpha.value || 1) };
			} else if (kind.value === 'gray') {
				const m = /^#(..)/.exec(picker.value);
				value = { kind: 'gray', w: parseInt(m[1], 16) / 255, a: Number(alpha.value || 1) };
			} else value = { kind: 'default' };
			send({ type: 'setField', id, field: field.id, value });
		};
		const show = () => {
			name.hidden = kind.value !== 'system';
			picker.hidden = kind.value !== 'rgb' && kind.value !== 'gray';
			alpha.hidden = picker.hidden;
		};
		kind.onchange = () => { show(); if (kind.value === 'rgb' && !picker.value) picker.value = '#000000'; commit(); };
		name.onchange = commit;
		picker.onchange = commit;
		alpha.onchange = commit;
		const set = value => {
			const v = value ?? { kind: 'default' };
			kind.value = v.kind === 'named' ? 'default' : v.kind;
			if (v.kind === 'system') name.value = v.name;
			if (v.kind === 'rgb') { picker.value = hex(v); alpha.value = String(v.a); }
			if (v.kind === 'gray') { picker.value = hex({ r: v.w, g: v.w, b: v.w }); alpha.value = String(v.a); }
			show();
		};
		set(field.value);
		return { node: h('div', { class: 'value' }, kind, name, picker, alpha), set };
	}

	function fontControl(field, id) {
		const kind = h('select', { 'aria-label': `${field.label} kind` }, ...[['default', 'Default'], ['system', 'System'], ['boldSystem', 'System Bold'], ['italicSystem', 'System Italic'], ['style', 'Text Style'], ['custom', 'Custom']].map(([value, label]) => h('option', { value, text: label })));
		const size = h('input', { type: 'number', min: '1', max: '1000', step: '1', class: 'n', 'aria-label': `${field.label} size`, style: { width: '4.5em' } });
		const style = h('select', { 'aria-label': `${field.label} text style` }, ...['Title0', 'Title1', 'Title2', 'Title3', 'Headline', 'Subhead', 'Body', 'Callout', 'Footnote', 'Caption1', 'Caption2'].map(item => h('option', { value: `UICTFontTextStyle${item}`, text: item.replace('Title0', 'Large Title').replace(/(\D)(\d)$/, '$1 $2') })));
		const custom = h('input', { type: 'text', placeholder: 'Font name', 'aria-label': `${field.label} name`, maxlength: '100' });
		const commit = () => {
			let value = { kind: kind.value };
			if (['system', 'boldSystem', 'italicSystem'].includes(kind.value)) value.size = Number(size.value || 17);
			if (kind.value === 'style') value.style = style.value;
			if (kind.value === 'custom') { value.name = custom.value; value.size = Number(size.value || 17); }
			send({ type: 'setField', id, field: field.id, value });
		};
		const show = () => {
			size.hidden = !['system', 'boldSystem', 'italicSystem', 'custom'].includes(kind.value);
			style.hidden = kind.value !== 'style';
			custom.hidden = kind.value !== 'custom';
		};
		for (const control of [kind, size, style, custom]) control.onchange = () => { show(); commit(); };
		const set = value => {
			const v = value ?? { kind: 'default' };
			kind.value = v.kind;
			if (v.size !== undefined) size.value = String(v.size);
			if (v.style) style.value = v.style;
			if (v.name) custom.value = v.name;
			show();
		};
		set(field.value);
		return { node: h('div', { class: 'value' }, kind, size, style, custom), set };
	}

	function fieldControl(field, id) {
		const base = { id: `f-${field.id}` };
		switch (field.type) {
			case 'bool': {
				const input = h('input', { ...base, type: 'checkbox', onchange: () => send({ type: 'setField', id, field: field.id, value: input.checked }) });
				return { node: h('div', { class: 'value' }, input), set: value => { input.checked = Boolean(value); }, focusable: input };
			}
			case 'enum': {
				const input = h('select', { ...base, onchange: () => send({ type: 'setField', id, field: field.id, value: input.value }) }, h('option', { value: '', text: field.optionalEmpty ? '' : '(Default)' }), ...field.values.map(value => h('option', { value, text: value })));
				return { node: h('div', { class: 'value' }, input), set: value => { input.value = value ?? ''; }, focusable: input };
			}
			case 'number':
			case 'int': {
				const input = h('input', { ...base, type: 'number', step: field.type === 'int' ? '1' : field.step ?? 'any', min: field.min, max: field.max, onchange: () => { if (input.value !== '') send({ type: 'setField', id, field: field.id, value: Number(input.value) }); } });
				return { node: h('div', { class: 'value' }, input), set: value => { input.value = value === undefined ? '' : String(value); }, focusable: input };
			}
			case 'color': return colorControl(field, id);
			case 'font': return fontControl(field, id);
			case 'insets': {
				const sides = ['top', 'leading', 'bottom', 'trailing'];
				const inputs = sides.map(side => h('input', { type: 'number', class: 'n', 'aria-label': side, placeholder: side[0].toUpperCase(), style: { width: '3.6em' }, onchange: commit }));
				function commit() { send({ type: 'setField', id, field: field.id, value: Object.fromEntries(sides.map((side, i) => [side, Number(inputs[i].value || 0)])) }); }
				return { node: h('div', { class: 'value' }, ...inputs), set: value => sides.forEach((side, i) => { inputs[i].value = value ? String(value[side]) : ''; }), focusable: inputs[0] };
			}
			default: {
				const input = h('input', { ...base, type: 'text', maxlength: '10000', onchange: () => send({ type: 'setField', id, field: field.id, value: input.value }) });
				return { node: h('div', { class: 'value' }, input), set: value => { input.value = value ?? ''; }, focusable: input };
			}
		}
	}

	function fieldRow(field, id) {
		const control = fieldControl(field, id);
		control.set(field.value);
		fieldSetters.set(field.id, control);
		return h('div', { class: 'field' }, h('label', { for: `f-${field.id}`, text: field.label }), control.node);
	}

	function frameEditor(data) {
		const frame = data.size.frame;
		if (!frame) return h('div', { class: 'hint', text: 'This object has no frame.' });
		const inputs = ['x', 'y', 'width', 'height'].map(name => {
			const input = h('input', { type: 'number', step: 'any', value: String(frame[name]), 'aria-label': name, onchange: () => { if (input.value !== '') send({ type: 'setFrame', id: data.id, [name]: Number(input.value) }); } });
			fieldSetters.set(`frame.${name}`, { set: value => { input.value = String(value); }, focusable: input });
			return h('label', {}, name === 'width' ? 'W' : name === 'height' ? 'H' : name.toUpperCase(), input);
		});
		return h('div', {}, h('div', { class: 'frame' }, ...inputs), h('div', { class: 'hint', text: data.size.fixedFrame ? 'Frame is fixed (Autoresizing).' : 'With Auto Layout the frame is where Xcode last put the view; constraints decide at run time.' }));
	}

	function constraintEditor(c) {
		const constant = h('input', { type: 'number', step: 'any', value: String(c.constant), 'aria-label': 'Constant', onchange: () => { if (constant.value !== '') send({ type: 'setConstraint', id: c.id, field: 'constant', value: Number(constant.value) }); } });
		const multiplier = h('input', { type: 'text', value: String(c.multiplier), 'aria-label': 'Multiplier', disabled: !c.hasSecond && c.multiplier === '1' && false, onchange: () => send({ type: 'setConstraint', id: c.id, field: 'multiplier', value: multiplier.value.trim() }) });
		const priority = h('input', { type: 'number', min: '1', max: '1000', step: '1', value: String(c.priority), 'aria-label': 'Priority', onchange: () => send({ type: 'setConstraint', id: c.id, field: 'priority', value: Number(priority.value) }) });
		const relation = h('select', { 'aria-label': 'Relation', onchange: () => send({ type: 'setConstraint', id: c.id, field: 'relation', value: relation.value }) }, ...[['equal', '='], ['lessThanOrEqual', '≤'], ['greaterThanOrEqual', '≥']].map(([value, text]) => h('option', { value, text, selected: value === c.relation })));
		const active = h('input', { type: 'checkbox', checked: c.isActive, 'aria-label': 'Installed', onchange: () => send({ type: 'setConstraint', id: c.id, field: 'isActive', value: active.checked }) });
		return h('div', { class: 'constraint', 'data-id': c.id },
			h('div', { text: c.label }),
			h('div', { class: 'line' }, relation, h('label', {}, 'Constant ', constant), h('label', {}, '× ', multiplier), h('label', {}, 'Priority ', priority), h('label', {}, active, ' On'), h('button', { class: 'icon', text: 'Delete', 'aria-label': `Delete constraint ${c.label}`, onclick: () => send({ type: 'removeConstraint', id: c.id }) })));
	}

	function constraintAdder(data) {
		const kind = h('select', { 'aria-label': 'Kind' }, ...[['pin', 'Pin to Safe Area'], ['pinSuper', 'Pin to Superview'], ['pinMargin', 'Pin to Superview Margin'], ['width', 'Width'], ['height', 'Height'], ['center', 'Center in Superview'], ['ratio', 'Aspect Ratio'], ['equalWidth', 'Equal Widths (with Shift-clicked)'], ['equalHeight', 'Equal Heights (with Shift-clicked)'], ['alignX', 'Align Center X (with Shift-clicked)'], ['alignY', 'Align Center Y (with Shift-clicked)']].map(([value, text]) => h('option', { value, text })));
		const edge = h('select', { 'aria-label': 'Edge' }, ...['top', 'bottom', 'leading', 'trailing'].map(value => h('option', { value, text: value })));
		const constant = h('input', { type: 'number', step: 'any', value: '8', 'aria-label': 'Constant', style: { width: '5em' } });
		const ratio = h('input', { type: 'text', value: '16:9', 'aria-label': 'Ratio', style: { width: '4em' } });
		const add = h('button', { class: 'primary', text: 'Add', onclick: () => {
			const id = data.id, c = Number(constant.value || 0), k = kind.value;
			let spec;
			if (k === 'pin' || k === 'pinSuper' || k === 'pinMargin') spec = { kind: 'pin', view: id, edge: edge.value, to: k === 'pin' ? 'safeArea' : 'superview', margin: k === 'pinMargin', constant: c };
			else if (k === 'width' || k === 'height') spec = { kind: 'size', view: id, attribute: k, constant: c };
			else if (k === 'center') spec = { kind: 'center', view: id, axis: 'both' };
			else if (k === 'ratio') spec = { kind: 'ratio', view: id, ratio: ratio.value.trim() };
			else if (!state.second) { send({ type: 'select', id }); return; }
			else spec = k.startsWith('equal') ? { kind: 'equal', views: [id, state.second], attribute: k === 'equalWidth' ? 'width' : 'height' } : { kind: 'align', views: [id, state.second], attribute: k === 'alignX' ? 'centerX' : 'centerY' };
			send({ type: 'addConstraint', spec });
		} });
		return h('div', { class: 'constraint' }, h('div', { class: 'line' }, kind, edge), h('div', { class: 'line' }, h('label', {}, 'Constant ', constant), h('label', {}, 'Ratio ', ratio), add), h('div', { class: 'hint', text: state.second ? `Second view: ${state.second}` : 'Shift-click a second view on the canvas for equal and align.' }));
	}

	function codeSections(data) {
		const sections = [];
		const controllerId = api.controllerOf(data.id);
		if (data.kind === 'view' && controllerId) {
			const kind = h('select', { 'aria-label': 'Connection' }, ...[['outlet', 'Outlet'], ['collection', 'Outlet Collection'], ['action', 'Action']].map(([value, text]) => h('option', { value, text })));
			const name = h('input', { type: 'text', placeholder: 'Name', 'aria-label': 'Name', maxlength: '64' });
			const event = h('select', { 'aria-label': 'Event' }, ...['', 'touchUpInside', 'valueChanged', 'editingChanged', 'editingDidEnd', 'primaryActionTriggered'].map(value => h('option', { value, text: value || '(Default Event)' })));
			const add = h('button', { class: 'primary', text: 'Connect', onclick: () => {
				const message = { type: 'connect', kind: kind.value === 'action' ? 'action' : 'outlet', source: data.id, controller: controllerId, name: name.value.trim() };
				if (kind.value === 'collection') message.collection = true;
				if (kind.value === 'action' && event.value) message.event = event.value;
				send(message);
				name.value = '';
			} });
			sections.push(h('div', { class: 'section' }, h('h3', { text: 'Connect to Code' }), h('div', { class: 'constraint' }, h('div', { class: 'line' }, kind, event), h('div', { class: 'line' }, name, add), h('div', { class: 'hint', text: 'The line is added to the view controller\'s class (Swift or Objective-C) and connected here.' }))));
		}
		if (data.kind === 'controller' || data.kind === 'view') {
			const targets = [...state.scenes.values()].flatMap(scene => scene.objects.filter(o => o.kind === 'controller').map(o => ({ id: o.id, name: `${scene.title}` })));
			const to = h('select', { 'aria-label': 'Destination' }, ...targets.map(t => h('option', { value: t.id, text: t.name })));
			const kind = h('select', { 'aria-label': 'Kind' }, ...[['show', 'Show'], ['showDetail', 'Show Detail'], ['presentation', 'Present Modally'], ['popover', 'Present as Popover']].map(([value, text]) => h('option', { value, text })));
			const identifier = h('input', { type: 'text', placeholder: 'Identifier', 'aria-label': 'Identifier', maxlength: '80' });
			const add = h('button', { text: 'Add Segue', onclick: () => { const message = { type: 'addSegue', from: data.id, to: to.value, kind: kind.value }; if (identifier.value.trim()) message.identifier = identifier.value.trim(); send(message); } });
			sections.push(h('div', { class: 'section' }, h('h3', { text: 'New Segue' }), h('div', { class: 'constraint' }, h('div', { class: 'line' }, kind, to), h('div', { class: 'line' }, identifier, add))));
			sections.push(h('div', { class: 'section' }, h('div', { class: 'field' }, h('span'), h('div', { class: 'value' }, h('button', { text: 'Go to Class', onclick: () => send({ type: 'gotoCode', id: data.id }) })))));
		}
		return sections;
	}

	function connectionList(items, empty, incoming) {
		if (items.length === 0) return h('div', { class: 'hint', text: empty });
		return h('ul', { class: 'list' }, ...items.map(item => h('li', { class: item.broken ? 'broken' : '' },
			h('span', { class: 'text', title: item.label, text: incoming ? `${item.property ?? item.selector ?? item.kind} ← ${item.from}` : item.label + (item.broken ? ' (missing)' : '') }),
			incoming ? undefined : h('button', { class: 'icon', text: 'Remove', 'aria-label': `Remove ${item.label}`, onclick: () => send({ type: 'removeConnection', id: item.id }) }))));
	}

	function runtimeEditor(data) {
		const list = data.runtime.length === 0 ? h('div', { class: 'hint', text: 'No user defined runtime attributes.' }) : h('ul', { class: 'list' }, ...data.runtime.map(item => h('li', {}, h('span', { class: 'text', title: `${item.keyPath} (${item.type})`, text: `${item.keyPath} = ${item.value}  (${item.type})` }), h('button', { class: 'icon', text: 'Remove', 'aria-label': `Remove ${item.keyPath}`, onclick: () => send({ type: 'removeRuntime', id: data.id, index: item.index }) }))));
		const key = h('input', { type: 'text', placeholder: 'Key Path', 'aria-label': 'Key path', maxlength: '200' });
		const type = h('select', { 'aria-label': 'Type' }, ...['string', 'number', 'boolean', 'nil'].map(value => h('option', { value, text: value })));
		const value = h('input', { type: 'text', placeholder: 'Value', 'aria-label': 'Value' });
		const add = h('button', { text: 'Add', onclick: () => {
			const spec = { type: type.value, keyPath: key.value.trim() };
			if (type.value === 'string') spec.value = value.value;
			else if (type.value === 'number') spec.value = Number(value.value);
			else if (type.value === 'boolean') spec.value = /^(1|yes|true|on)$/i.test(value.value.trim());
			send({ type: 'addRuntime', id: data.id, spec });
			key.value = value.value = '';
		} });
		return [h('div', { class: 'section' }, h('h3', { text: 'User Defined Runtime Attributes' }), list, h('div', { class: 'runtime-add' }, key, type, value, add))];
	}

	function renderTab(data) {
		const out = [];
		if (state.tab === 'identity') {
			out.push(h('div', { class: 'section' }, h('h3', { text: 'Identity' }), ...data.identity.map(field => fieldRow(field, data.id))));
			const actions = [h('button', { text: 'Show in Text', onclick: () => send({ type: 'reveal', id: data.id }) })];
			if (data.kind === 'controller') actions.unshift(h('label', {}, h('input', { type: 'checkbox', checked: data.initial, 'aria-label': 'Is Initial View Controller', onchange: event => { if (event.target.checked) send({ type: 'setInitial', id: data.id }); else event.target.checked = true; } }), ' Is Initial View Controller'));
			out.push(h('div', { class: 'section' }, h('div', { class: 'field' }, h('span'), h('div', { class: 'value' }, ...actions))));
			if (data.canHaveRuntime) out.push(...runtimeEditor(data));
		} else if (state.tab === 'attributes') {
			if (data.generic) out.push(h('div', { class: 'hint', text: `${data.cls} has no editable attributes here. Edit it in the text editor.` }));
			for (const section of data.sections) out.push(h('div', { class: 'section' }, h('h3', { text: section.name }), ...section.fields.map(field => fieldRow(field, data.id))));
		} else if (state.tab === 'size') {
			if (!data.size) out.push(h('div', { class: 'hint', text: 'This object has no size.' }));
			else {
				out.push(h('div', { class: 'section' }, h('h3', { text: 'Frame' }), frameEditor(data)));
				if (data.size.fields.length) out.push(h('div', { class: 'section' }, h('h3', { text: 'Layout' }), ...data.size.fields.map(field => fieldRow(field, data.id))));
				out.push(h('div', { class: 'section' }, h('h3', { text: 'Add Constraint' }), constraintAdder(data)));
				out.push(h('div', { class: 'section' }, h('h3', { text: 'Constraints' }), data.size.constraints.length ? data.size.constraints.map(constraintEditor) : h('div', { class: 'hint', text: 'No constraints of its own.' })));
				if (data.size.referencing.length) out.push(h('div', { class: 'section' }, h('h3', { text: 'Referenced by' }), h('ul', { class: 'list' }, ...data.size.referencing.map(item => h('li', {}, h('span', { class: 'text', title: item.label, text: item.label }))))));
			}
		} else {
			out.push(...codeSections(data));
			out.push(h('div', { class: 'section' }, h('h3', { text: 'Outgoing' }), connectionList(data.connections.outgoing, 'No outlets, actions or segues.')));
			out.push(h('div', { class: 'section' }, h('h3', { text: 'Referencing' }), connectionList(data.connections.incoming, 'Nothing refers to this object.', true)));
		}
		return out;
	}

	function signature(data) {
		return JSON.stringify([state.tab, data.id, data.sections.map(s => s.fields.map(f => f.id)), data.size?.constraints.map(c => [c.id, c.label]), data.runtime, data.connections.outgoing.map(c => [c.id, c.label]), data.connections.incoming.map(c => c.id), data.initial]);
	}

	function applyValues(data) {
		const all = [...data.identity, ...data.sections.flatMap(s => s.fields), ...(data.size?.fields ?? [])];
		for (const field of all) {
			const control = fieldSetters.get(field.id);
			if (control && control.focusable !== document.activeElement) control.set(field.value);
		}
		for (const name of ['x', 'y', 'width', 'height']) {
			const control = fieldSetters.get(`frame.${name}`);
			if (control && data.size?.frame && control.focusable !== document.activeElement) control.set(data.size.frame[name]);
		}
	}

	function renderInspector(force) {
		const data = state.inspect;
		if (!data || data.id !== state.selected) {
			inspectorSignature = '';
			fieldSetters.clear();
			inspectorPane.replaceChildren(h('div', { class: 'empty', text: state.selected ? 'Loading...' : 'Select an object in the outline or on the canvas.' }));
			return;
		}
		const sig = signature(data);
		if (sig === inspectorSignature && !force) {
			applyValues(data);
			return;
		}
		inspectorSignature = sig;
		fieldSetters.clear();
		const tabs = h('div', { role: 'tablist', 'aria-label': 'Inspector' }, ...TABS.map(([id, label]) => h('button', { role: 'tab', id: `tab-${id}`, 'aria-selected': String(state.tab === id), tabindex: state.tab === id ? '0' : '-1', text: label, onclick: () => { state.tab = id; renderInspector(); } })));
		tabs.addEventListener('keydown', event => {
			const index = TABS.findIndex(([id]) => id === state.tab);
			const next = event.key === 'ArrowRight' ? (index + 1) % TABS.length : event.key === 'ArrowLeft' ? (index + TABS.length - 1) % TABS.length : -1;
			if (next === -1) return;
			state.tab = TABS[next][0];
			event.preventDefault();
			renderInspector();
			inspectorPane.querySelector(`#tab-${state.tab}`)?.focus();
		});
		const panel = h('div', { role: 'tabpanel', 'aria-labelledby': `tab-${state.tab}` }, ...renderTab(data));
		inspectorPane.replaceChildren(tabs, h('div', { class: 'head' }, h('strong', { text: data.name }), h('span', { class: 'cls', text: data.cls })), panel);
		applyValues(data);
	}

	// Messages from the extension

	let canvas;
	function showError(message) {
		state.error = message;
		main.replaceChildren(h('div', { class: 'message error', role: 'alert' }, h('div', { text: `This file cannot be opened as a storyboard: ${message}` }), h('div', { text: 'The file was left as it is.' }), h('button', { class: 'primary', text: 'Open as Text', onclick: () => send({ type: 'openText' }) })));
	}

	function setTitle() {
		const meta = state.meta;
		if (!meta) return;
		const kind = meta.kind === 'storyboard' ? 'Storyboard' : 'XIB';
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
				globalThis.StoryboardColors = { names: Object.keys(message.colors), table: message.colors };
				setTitle();
				main.classList.toggle('no-canvas', !message.supported);
				canvas?.init?.(state, { send, choose });
				break;
			}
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
				state.meta = message;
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
					if (!message.data) state.selected = undefined;
					renderInspector();
				}
				break;
			case 'issues': {
				issuesPane.hidden = message.issues.length === 0;
				issuesPane.replaceChildren(h('div', { class: 'head', text: `Issues (${message.issues.length})` }), h('ul', { class: 'list' }, ...message.issues.map(issue => h('li', { class: issue.severity === 'error' ? 'broken' : '' }, h('button', { class: 'icon', text: issue.severity, disabled: !issue.objects.length, onclick: () => issue.objects.length && choose(issue.objects[0]) }), h('span', { class: 'text', title: issue.message, text: issue.message })))));
				if (message.issues.length === 0) title.textContent += ' - ibtool found no problems';
				break;
			}
			case 'focus':
				requestAnimationFrame(() => choose(message.id));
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
	const LEAVES = new Set(['label', 'button', 'imageView', 'textField', 'textView', 'switch', 'slider', 'segmentedControl', 'pageControl', 'progressView', 'activityIndicatorView']);
	const api = {
		state, send, choose: id => choose(id),
		secondary: id => { state.second = id; renderInspector(true); },
		controllerOf: id => sceneOfId(id)?.scene.objects.find(o => o.kind === 'controller')?.id,
		containerOf: id => {
			const found = sceneOfId(id);
			if (!found) return id;
			if (found.node.kind === 'controller' || (found.node.kind === 'view' && !LEAVES.has(found.node.tag))) return id;
			return found.node.parent ?? found.scene.objects.find(o => o.kind === 'controller')?.id ?? id;
		},
	};
	canvas = globalThis.StoryboardCanvas?.create(canvasPane, api);
	if (!canvas) canvasPane.append(h('div', { class: 'message', text: 'The canvas is not available.' }));
	renderInspector();
	send({ type: 'ready' });
})();
