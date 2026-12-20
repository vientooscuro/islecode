'use strict';

globalThis.StoryboardLibrary = function createLibrary({ state, send, badge, h }, pane) {
	const button = h('button', { class: 'add-object', 'aria-label': 'Add Object', 'aria-haspopup': 'dialog', 'aria-expanded': 'false', text: '+  Add Object' });
	const search = h('input', { type: 'search', placeholder: 'Search objects and scenes', 'aria-label': 'Search Library' });
	let topLevel = false;
	const scope = h('div', { class: 'library-scope', role: 'tablist', 'aria-label': 'Add To' });
	const list = h('div', { class: 'library-items', role: 'tabpanel', id: 'library-items' });
	for (const [index, title] of ['Selection', 'Top Level'].entries()) {
		const change = () => { topLevel = index === 1; fill(); search.focus(); };
		scope.append(h('button', { id: 'library-scope-' + index, role: 'tab', text: title, 'aria-controls': 'library-items', onclick: change, onkeydown: event => {
			if (['ArrowLeft', 'ArrowRight'].includes(event.key)) {
				event.preventDefault();
				scope.children[1 - index].click();
				scope.children[1 - index].focus();
			}
		} }));
	}
	const hint = h('div', { class: 'library-hint' });
	const panel = document.body.appendChild(h('div', { class: 'library', hidden: true, role: 'dialog', 'aria-label': 'Object Library' }, scope, search, list, hint));
	const ghost = document.body.appendChild(h('div', { class: 'drag-object', hidden: true }));
	let drag;

	function close() {
		panel.hidden = true;
		button.setAttribute('aria-expanded', 'false');
		button.focus({ preventScroll: true });
	}
	function add(item, point) {
		close();
		if (item.topLevel) return send({ type: 'addTopLevel', kind: item.kind });
		send(item.group === 'Scenes' ? { type: 'addScene', kind: item.kind } : { type: 'addObject', parent: item.parent, kind: item.kind, ...point });
	}
	function fill() {
		const term = search.value.toLowerCase().replace(/\s/g, '');
		const groups = new Map();
		const roots = state.meta?.rootTypes;
		const selection = state.inspect?.library ?? [];
		scope.hidden = !roots?.length;
		topLevel = !scope.hidden && (!selection.length || topLevel);
		scope.firstElementChild.disabled = !selection.length;
		for (const [index, tab] of Array.from(scope.children).entries()) {
			const active = topLevel === (index === 1);
			tab.setAttribute('aria-selected', String(active));
			tab.tabIndex = active ? 0 : -1;
		}
		search.placeholder = roots ? 'Search objects' : 'Search objects and scenes';
		list.setAttribute('role', roots?.length ? 'tabpanel' : 'group');
		if (roots?.length) list.setAttribute('aria-labelledby', 'library-scope-' + Number(topLevel));
		else list.removeAttribute('aria-labelledby');
		for (const item of topLevel ? roots : [...selection, ...(state.meta?.sceneTypes ?? [])]) {
			if (![item.cls, item.label, item.group].some(label => label.toLowerCase().replace(/\s/g, '').includes(term))) continue;
			const group = item.group;
			if (!groups.has(group)) groups.set(group, []);
			const kind = item.kind === 'menu' ? 'item' : group === 'Scenes' || group === 'Controllers' ? 'controller' : group === 'Views' ? 'view' : 'item';
			const row = h('button', { class: 'quiet', 'data-kind': item.kind, onclick: () => add(item) },
				badge({ node: { kind, tag: item.kind } }), h('span', { text: item.label }), h('small', { text: item.cls, title: item.cls }));
			if (item.container) row.addEventListener('pointerdown', event => {
				if (event.button !== 0 || event.pointerType === 'touch') return;
				const target = pane.querySelector(`.cv-v[data-id="${CSS.escape(item.container)}"]`);
				if (target) drag = { target, item, x: event.clientX, y: event.clientY };
			});
			groups.get(group).push(row);
		}
		list.replaceChildren();
		for (const group of ['Items', 'Views', 'Gestures', 'Scenes', 'Objects', 'Controllers']) {
			if (groups.has(group)) list.append(h('h3', { text: group }), ...groups.get(group));
		}
		hint.textContent = !groups.size ? 'No matching objects for this selection.' : topLevel ? 'Add an independent object to this XIB.' : groups.has('Views') ? 'Click to add or drag a view onto the canvas.' : 'Choose an item to add it.';
	}
	function position() {
		if (panel.hidden) return;
		const box = button.getBoundingClientRect();
		panel.style.left = `${Math.max(8, Math.min(box.left, innerWidth - panel.offsetWidth - 8))}px`;
		panel.style.top = `${box.bottom + 6}px`;
		panel.style.maxHeight = `${Math.max(0, innerHeight - box.bottom - 16)}px`;
	}
	button.onclick = () => {
		if (!panel.hidden) return close();
		search.value = '';
		topLevel = false;
		fill();
		panel.hidden = false;
		button.setAttribute('aria-expanded', 'true');
		position();
		search.focus();
	};
	search.addEventListener('input', fill);
	panel.addEventListener('keydown', event => {
		if (event.key === 'Escape') { event.preventDefault(); close(); return; }
		if (event.key === 'Enter' && event.target === search) { list.querySelector('button')?.click(); return; }
		if (!['ArrowDown', 'ArrowUp'].includes(event.key)) return;
		event.preventDefault();
		const controls = [search, ...list.querySelectorAll('button')];
		const index = controls.indexOf(document.activeElement);
		controls[(index + (event.key === 'ArrowDown' ? 1 : -1) + controls.length) % controls.length].focus();
	});
	window.addEventListener('resize', position);
	document.addEventListener('pointerdown', event => {
		if (!panel.hidden && !panel.contains(event.target) && !button.contains(event.target)) close();
	}, true);
	document.addEventListener('focusin', event => {
		if (!panel.hidden && !panel.contains(event.target) && event.target !== button) {
			panel.hidden = true;
			button.setAttribute('aria-expanded', 'false');
		}
	});
	document.addEventListener('pointermove', event => {
		if (!drag) return;
		if (ghost.hidden) {
			if (Math.hypot(event.clientX - drag.x, event.clientY - drag.y) < 5) return;
			close();
			drag.target.classList.add('drop-container');
			ghost.replaceChildren(badge({ node: { tag: drag.item.kind, kind: 'view' } }), drag.item.label);
			ghost.hidden = false;
		}
		ghost.style.transform = `translate(${event.clientX + 8}px,${event.clientY + 8}px)`;
	});
	function finish(event) {
		if (!drag) return;
		const { target, item } = drag;
		drag = undefined;
		target.classList.remove('drop-container');
		if (ghost.hidden) return;
		ghost.hidden = true;
		if (!target.isConnected || event?.type !== 'pointerup') return;
		const bounds = target.getBoundingClientRect();
		const { clientX: x, clientY: y } = event;
		if (x < bounds.left || y < bounds.top || x >= bounds.right || y >= bounds.bottom || !pane.contains(document.elementFromPoint(x, y))) return;
		add(item, { x: Math.round((x - bounds.left) * target.offsetWidth / bounds.width), y: Math.round((y - bounds.top) * target.offsetHeight / bounds.height) });
	}
	document.addEventListener('pointerup', finish);
	document.addEventListener('pointercancel', finish);
	document.addEventListener('keydown', event => { if (event.key === 'Escape') finish(); });
	window.addEventListener('blur', finish);
	return { button, refresh() {
		button.disabled = !state.inspect?.library?.length && !state.meta?.sceneTypes?.length && !state.meta?.rootTypes?.length;
		if (!panel.hidden) fill();
	} };
};
