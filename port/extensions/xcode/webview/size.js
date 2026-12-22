'use strict';
(() => {
	const host = acquireVsCodeApi();
	const app = document.getElementById('app');
	const FILES = 200;
	let state, view = 'files', query = '';
	const opened = new Set();
	const symbols = new Map();

	function node(tag, className, text = '') {
		const el = document.createElement(tag);
		el.className = className;
		el.textContent = text;
		return el;
	}
	/** As Finder counts: 1 MB is 1000 KB. */
	function bytes(size) {
		if (size < 1000) return `${size} B`;
		const [value, unit] = size < 1e6 ? [size / 1e3, 'KB'] : size < 1e9 ? [size / 1e6, 'MB'] : [size / 1e9, 'GB'];
		return `${value.toFixed(value < 10 ? 2 : 1)} ${unit}`;
	}
	function share(size) {
		const percent = size / state.binaries[state.selected].total * 100;
		return percent > 0 && percent < .1 ? '<0.1%' : percent.toFixed(1) + '%';
	}
	function arrow() {
		const ns = 'http://www.w3.org/2000/svg';
		const svg = document.createElementNS(ns, 'svg');
		svg.setAttribute('viewBox', '0 0 10 10');
		svg.setAttribute('class', 'arrow');
		svg.setAttribute('aria-hidden', 'true');
		const path = document.createElementNS(ns, 'path');
		path.setAttribute('d', 'M3 1l4 4-4 4');
		svg.append(path);
		return svg;
	}
	function row({ name, size }, max, toggle, expanded) {
		const el = node(toggle ? 'button' : 'div', 'row');
		const label = node('span', 'name', name);
		label.title = name;
		const bar = node('span', 'bar');
		const fill = node('span', '');
		fill.style.width = `${max ? size / max * 100 : 0}%`;
		bar.append(fill);
		bar.setAttribute('aria-hidden', 'true');
		el.append(toggle ? arrow() : node('span', ''), label, bar, node('span', 'size', bytes(size)), node('span', 'share', share(size)));
		if (toggle) {
			el.setAttribute('aria-expanded', String(expanded));
			el.onclick = toggle;
		}
		return el;
	}
	const post = (type, extra) => host.postMessage({ type, id: state.id, binary: state.selected, ...extra });

	/** A row that opens: its children are built when it is open, so a large app costs nothing until then. */
	function expandable(key, item, max, build, forced) {
		const box = node('div', '');
		let children;
		function render() {
			const open = forced || opened.has(key);
			head.setAttribute('aria-expanded', String(open));
			children?.remove();
			children = undefined;
			if (open) box.append(children = build());
		}
		const head = row(item, max, () => {
			forced = false;
			if (head.getAttribute('aria-expanded') === 'true') opened.delete(key);
			else opened.add(key);
			render();
		}, false);
		box.append(head);
		render();
		return { box, head, render };
	}

	const waiting = new Map();
	function fileRow(groupIndex, index, group, max) {
		const file = group.files[index];
		const key = `${state.selected}/${groupIndex}/${index}`;
		const { box, head, render } = expandable(key, file, max, () => {
			const list = node('div', 'children');
			const answer = symbols.get(key);
			if (!answer) {
				waiting.set(key, render);
				post('symbols', { group: groupIndex, file: index });
				list.append(node('div', 'more', 'Reading Symbols…'));
				return list;
			}
			for (const symbol of answer.symbols) {
				const line = row(symbol, answer.symbols[0].size);
				line.classList.add('symbol');
				list.append(line);
			}
			if (answer.more) list.append(node('div', 'more', `${answer.more} smaller symbols are not listed.`));
			if (!answer.symbols.length) list.append(node('div', 'more', 'The linker names no symbols here.'));
			return list;
		});
		box.className = 'file';
		const line = node('div', 'line');
		head.replaceWith(line);
		line.append(head);
		if (file.name.endsWith('.o') && (group.kind === 'target' || group.kind === 'library')) {
			const open = node('button', 'quiet open', 'Open Source');
			open.setAttribute('aria-label', `Open Source of ${file.name}`);
			open.onclick = () => post('open', { group: groupIndex, file: index });
			line.append(open);
		}
		return box;
	}

	function groupsView() {
		const list = node('div', 'list');
		const needle = query.toLowerCase();
		for (const [groupIndex, group] of state.groups.entries()) {
			const own = group.name.toLowerCase().includes(needle);
			const shown = [...group.files.keys()].filter(index => own || group.files[index].name.toLowerCase().includes(needle));
			if (!shown.length) continue;
			const { box } = expandable(`${state.selected}/${groupIndex}`, group, state.groups[0].size, () => {
				const children = node('div', 'children');
				for (const index of shown.slice(0, FILES)) children.append(fileRow(groupIndex, index, group, group.files[0].size));
				if (shown.length > FILES) children.append(node('div', 'more', `${shown.length - FILES} smaller files are not listed. Filter by name to find one.`));
				return children;
			}, needle && !own);
			box.className = 'group';
			list.append(box);
		}
		if (!list.childElementCount) list.append(node('div', 'empty', 'No Matching Files'));
		return list;
	}
	function sectionsView() {
		const list = node('div', 'list');
		for (const section of state.sections) list.append(row(section, state.sections[0].size));
		return list;
	}

	let content;
	function refresh() {
		waiting.clear();
		const next = view === 'files' ? groupsView() : sectionsView();
		content.replaceWith(next);
		content = next;
	}

	function render() {
		const binary = state.binaries[state.selected];
		const header = node('header', '');
		header.append(node('h1', '', binary.name), node('span', 'total', bytes(binary.total)));
		const about = node('p', 'muted', [state.scheme, state.configuration, binary.arch].join(' · '));
		const tools = node('div', 'tools');
		if (state.binaries.length > 1) {
			const select = node('select', '');
			select.setAttribute('aria-label', 'Binary');
			state.binaries.forEach((item, index) => {
				const option = node('option', '', `${item.name} (${item.arch}) · ${bytes(item.total)}`);
				option.value = index;
				select.append(option);
			});
			select.value = state.selected;
			select.onchange = () => post('select', { binary: Number(select.value) });
			tools.append(select);
		}
		const tabs = node('div', '');
		tabs.setAttribute('role', 'tablist');
		const filter = node('input', '');
		for (const [id, title] of [['files', 'Files'], ['sections', 'Sections']]) {
			const tab = node('button', '', title);
			tab.setAttribute('role', 'tab');
			tab.setAttribute('aria-selected', String(id === view));
			tab.onclick = () => {
				view = id;
				for (const other of tabs.children) other.setAttribute('aria-selected', String(other === tab));
				filter.hidden = view !== 'files';
				refresh();
			};
			tabs.append(tab);
		}
		filter.type = 'search';
		filter.placeholder = 'Filter Files';
		filter.setAttribute('aria-label', 'Filter Files');
		filter.value = query;
		filter.hidden = view !== 'files';
		filter.oninput = () => { query = filter.value.trim(); refresh(); };
		tools.append(tabs, filter);
		content = node('div', 'list');
		app.replaceChildren(header, about);
		if (!state.optimized) app.append(node('p', 'note', `${state.configuration} is built without optimization. Users get a smaller binary: choose the configuration Archive uses to measure that.`));
		app.append(tools, content);
		refresh();
	}

	window.addEventListener('message', ({ data }) => {
		if (data.type === 'state') {
			if (data.id !== state?.id) {
				opened.clear();
				symbols.clear();
				opened.add('0/0');
			}
			state = data;
			render();
		} else if (data.type === 'symbols' && data.id === state?.id) {
			const key = `${data.binary}/${data.group}/${data.file}`;
			symbols.set(key, data);
			const draw = waiting.get(key);
			waiting.delete(key);
			draw?.();
		}
	});
	host.postMessage({ type: 'ready' });
})();
