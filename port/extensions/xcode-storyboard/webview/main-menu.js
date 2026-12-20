'use strict';
// A menu scene has no device frame. Show one level at a time, following the selection
// in the outline even when it enters a deeply nested submenu.
globalThis.StoryboardMainMenu = function mainMenu(screen, root, api) {
	const { h, choose, chooseMenuField } = api;
	const bar = h('div', { class: 'cv-menu-bar', role: 'group', 'aria-label': 'Main Menu' });
	const popup = h('div', { class: 'cv-menu-popover' });
	const parents = new Map();
	const nodes = new Map();
	const stack = [root];
	while (stack.length) {
		const node = stack.pop();
		nodes.set(node.id, node);
		for (const child of node.children) {
			if (!child.menu) continue;
			parents.set(child, node);
			stack.push(child);
		}
	}
	function items(node) {
		const stored = node.children.filter(item => item.menu && !item.menu.hidden);
		if (!node.menu.inherited) return stored;
		const systems = new Map(stored.filter(item => item.menu.system).map(item => [item.id, item]));
		const inherited = node.menu.inherited.map(item => {
			const actual = systems.get(item.id);
			systems.delete(item.id);
			return actual ?? item;
		});
		return [...stored.filter(item => !item.menu.system || systems.has(item.id)), ...inherited];
	}
	const title = node => node.title || node.name;
	const stop = event => event.stopPropagation();
	const button = (node, label, click, style, ...children) => h('button', {
		class: 'quiet ' + style, title: label, 'aria-label': label, 'data-id': node?.id,
		onpointerdown: stop, onmousedown: stop, onclick: click,
	}, ...children);
	function inherited(parent, item) {
		return button(undefined, item.title, () => chooseMenuField(parent.id, item.field), 'inherited', h('span', { text: item.title }));
	}
	function row(item, selected) {
		const state = item.menu.state;
		const mark = state === 'on' ? '✓' : state === 'mixed' ? '−' : '';
		const label = title(item);
		const suffix = item.tag === 'menu' ? '›' : item.menu.action;
		const style = ['command', item.menu.disabled && 'dim', item.menu.destructive && 'destructive', selected === item && 'active'].filter(Boolean).join(' ');
		return button(item, label, () => choose(item.id), style, h('span', { class: 'state', text: mark }),
			h('span', { text: label }), suffix && h('small', { text: suffix }));
	}
	screen.classList.add('cv-menu-scene');
	screen.append(bar, popup);
	let previous;
	return id => {
		const selected = nodes.get(id) ?? root;
		if (previous === selected) return selected;
		previous = selected;
		let active = selected;
		while (active !== root && active.tag !== 'menu') active = parents.get(active) ?? root;
		const top = items(root);
		if (active === root && selected === root) active = top.find(item => item.tag === 'menu' && items(item).length) ?? root;
		let head = active;
		while (head !== root && parents.get(head) && parents.get(head) !== root) head = parents.get(head);
		const home = button(root, 'Main Menu', () => choose(root.id), 'home', api.badge({ node: root }));
		bar.replaceChildren(home, ...top.map(item => !item.menu ? inherited(root, item) :
			button(item, title(item), () => choose(item.id), item === head || item === selected ? 'active' : '', h('span', { text: title(item) }))));
		const parent = parents.get(active);
		const rows = active === root ? [] : items(active).map(item => item.menu ? row(item, selected) : inherited(active, item));
		popup.hidden = active === root;
		const up = parent && parent !== root ? button(parent, title(parent), () => choose(parent.id), 'up', '‹', h('span', { text: title(parent) })) : undefined;
		popup.replaceChildren(...(up ? [up] : []), ...(rows.length ? rows : [h('span', { class: 'cv-empty-menu', text: 'Add a menu or command with Add Object.' })]));
		const tab = bar.querySelector('.active');
		if (tab) {
			bar.scrollLeft = Math.max(0, tab.offsetLeft + tab.offsetWidth - bar.clientWidth);
			popup.style.left = Math.max(0, Math.min(tab.offsetLeft - bar.scrollLeft, screen.clientWidth - popup.offsetWidth)) + 'px';
		}
		const current = popup.querySelector('.active');
		if (current) popup.scrollTop = Math.max(0, current.offsetTop + current.offsetHeight - popup.clientHeight);
		return selected;
	};
};
