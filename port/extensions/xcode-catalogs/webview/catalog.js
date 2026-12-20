'use strict';

(function () {
	const vscode = acquireVsCodeApi();
	const send = message => vscode.postMessage({ generation, ...message });
	const saved = vscode.getState() ?? {};
	const types = new Map([['all', 'All'], ['imageset', 'Images'], ['colorset', 'Colors'], ['appiconset', 'App Icons'], ['other', 'Other']]);
	const titles = new Map([['imageset', 'Image Set'], ['colorset', 'Color Set'], ['appiconset', 'App Icon'], ['other', 'Asset']]);
	const pageSize = 36;
	let generation = 0;
	let request = 0;
	let entries = [];
	let page = Number.isSafeInteger(saved.page) ? saved.page : 0;
	let category = types.has(saved.category) ? saved.category : 'all';
	let list = saved.list === true;
	let loaded = false;
	let thumbnails = new Map();

	function h(tag, props = {}, ...kids) {
		const el = document.createElement(tag);
		for (const [key, value] of Object.entries(props)) {
			if (value === undefined || value === false) continue;
			if (key === 'class') el.className = value;
			else if (key === 'text') el.textContent = value;
			else if (key.startsWith('on')) el.addEventListener(key.slice(2), value);
			else el.setAttribute(key, value === true ? '' : String(value));
		}
		el.append(...kids);
		return el;
	}

	const paths = {
		reload: 'M20 5v6h-6 M20 11a8 8 0 1 0-1.2 5.5',
		grid: 'M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z',
		list: 'M4 5h1m4 0h11M4 12h1m4 0h11M4 19h1m4 0h11',
		imageset: 'M3 5h18v14H3zM3 16l5-5 4 4 4-4 5 5M8 8h.3',
		colorset: 'M12 3a9 9 0 1 0 0 18a9 9 0 1 0 0-18M12 3v18',
		appiconset: 'M8 3h8q5 0 5 5v8q0 5-5 5H8q-5 0-5-5V8q0-5 5-5M12 8v8m-4-4h8',
		other: 'M5 3h9l5 5v13H5zM14 3v5h5M8 12h8M8 16h6',
	};
	function icon(name) {
		const ns = 'http://www.w3.org/2000/svg';
		const svg = document.createElementNS(ns, 'svg');
		const path = document.createElementNS(ns, 'path');
		path.setAttribute('d', paths[name] ?? paths.other);
		svg.setAttribute('viewBox', '0 0 24 24');
		svg.setAttribute('aria-hidden', 'true');
		svg.append(path);
		return svg;
	}

	const title = h('h1', { text: 'Assets' });
	const count = h('div', { class: 'dim', text: 'Asset Catalog' });
	const plus = h('button', { text: 'New Asset…', disabled: true, onclick: () => send({ type: 'newAsset' }) });
	const text = h('button', { class: 'secondary', text: 'Open as Text', hidden: true, onclick: () => send({ type: 'openText' }) });
	const refresh = h('button', { class: 'quiet icon', 'aria-label': 'Refresh Catalog', title: 'Refresh Catalog', onclick: () => send({ type: 'refresh' }) }, icon('reload'));
	const head = h('header', { class: 'toolbar' }, h('div', {}, title, count), h('div', { class: 'actions' }, refresh, text, plus));
	const search = h('input', { type: 'search', 'aria-label': 'Filter Assets', placeholder: 'Filter by name or group', value: saved.term ?? '', maxlength: 300 });
	const mode = h('button', { class: 'secondary icon', onclick: () => { list = !list; draw(); } });
	const filters = h('div', { class: 'filters', role: 'group', 'aria-label': 'Asset Type' });
	const controls = h('div', { class: 'controls', hidden: true }, filters, search, mode);
	const feedback = h('div', { class: 'feedback', role: 'status' });
	const notice = h('p', { class: 'notice', hidden: true, text: 'Only the first part of this large catalog is shown.' });
	const results = h('div', { class: 'results' });
	const previous = h('button', { class: 'secondary', text: 'Previous', onclick: () => { page--; draw(true); } });
	const next = h('button', { class: 'secondary', text: 'Next', onclick: () => { page++; draw(true); } });
	const pageLabel = h('span', { class: 'dim' });
	const pages = h('nav', { 'aria-label': 'Catalog Pages', hidden: true }, previous, pageLabel, next);
	document.body.append(h('main', {}, head, controls, notice, feedback, results, pages));

	function makeFilters() {
		filters.replaceChildren();
		const kinds = new Set(entries.map(entry => entry.kind));
		if (!kinds.has(category)) category = 'all';
		for (const [key, label] of types) {
			if (key !== 'all' && !kinds.has(key)) continue;
			filters.append(h('button', { 'data-kind': key, text: label, onclick: () => { category = key; page = 0; draw(); } }));
		}
	}

	function tile(item) {
		const path = item.group ? `${item.group}/${item.name}` : item.name;
		const preview = h('span', { class: 'thumb', 'aria-hidden': 'true' }, icon(item.kind));
		const detail = h('span', { class: 'detail dim', text: item.group || titles.get(item.kind) });
		const info = h('span', { class: 'info' }, h('strong', { text: item.name }), detail);
		const button = h('button', { class: 'asset', 'data-kind': item.kind, title: path, 'aria-label': `Open ${path}`,
			onclick: () => send({ type: 'open', index: item.index }) }, preview, info);
		thumbnails.set(item.index, { preview, detail, button, item });
		return button;
	}

	function draw(scroll = false) {
		if (!loaded) return;
		const query = search.value.trim().toLowerCase();
		const matching = entries.filter(item => (category === 'all' || category === item.kind) && (!query || item.search.includes(query)));
		const total = matching.length;
		const last = Math.max(0, Math.ceil(total / pageSize) - 1);
		page = Math.max(0, Math.min(page, last));
		const items = matching.slice(page * pageSize, (page + 1) * pageSize);
		vscode.setState({ term: search.value, category, list, page });
		mode.title = list ? 'Show Grid' : 'Show List';
		mode.setAttribute('aria-label', mode.title);
		mode.replaceChildren(icon(list ? 'grid' : 'list'));
		for (const filter of filters.children) filter.setAttribute('aria-pressed', String(filter.dataset.kind === category));
		pages.hidden = last === 0;
		pageLabel.textContent = `${page + 1} of ${last + 1}`;
		next.disabled = page === last;
		previous.disabled = page === 0;
		count.textContent = 'Asset Catalog · ' + (total === entries.length ? total : `${total} of ${entries.length}`) + (entries.length === 1 ? ' asset' : ' assets');
		feedback.hidden = total > 0;
		feedback.textContent = !entries.length ? 'No assets yet. Use New Asset to add an image, color or app icon.' : 'No assets match these filters.';
		thumbnails = new Map();
		results.classList.toggle('list', list);
		results.replaceChildren(...items.map(tile));
		if (scroll) {
			document.scrollingElement.scrollTop = 0;
			results.firstElementChild?.focus({ preventScroll: true });
		}
		request++;
		if (items.length) send({ type: 'previews', request, indices: items.map(item => item.index) });
	}

	function preview(message) {
		const row = thumbnails.get(message.index);
		if (!row || message.request !== request) return;
		const { button, item, detail, preview } = row;
		if (message.error) {
			detail.classList.add('warning');
			detail.textContent = message.error;
			return;
		}
		if (message.image) {
			const image = h('img', { loading: 'lazy', decoding: 'async', src: message.image, alt: '', draggable: 'false' });
			image.onerror = () => preview.replaceChildren(icon(item.kind));
			preview.replaceChildren(image);
		} else if (message.light || message.dark) {
			const colors = [...new Set([message.light, message.dark].filter(Boolean))];
			const swatches = colors.map((color, index) => {
				const span = h('span', { title: (index || !message.light ? 'Dark' : 'Any') + ' · ' + color });
				span.style.backgroundColor = color;
				return span;
			});
			preview.replaceChildren(h('span', { class: 'swatches' }, ...swatches));
			button.title += '\n' + colors.join(' / ');
		}
		if (message.count !== undefined) {
			const slots = `${message.count} ${message.count === 1 ? 'slot' : 'slots'}`;
			detail.textContent = `${item.group || titles.get(item.kind)} · ${slots}`;
		}
	}

	search.oninput = () => { page = 0; draw(); };
	results.onkeydown = event => {
		const keys = ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End'];
		if (!keys.includes(event.key)) return;
		const buttons = [...results.children];
		const index = buttons.indexOf(event.target);
		if (index < 0) return;
		const columns = list ? 1 : getComputedStyle(results).gridTemplateColumns.split(' ').length;
		const delta = [-columns, columns, -1, 1, -index, buttons.length - index - 1][keys.indexOf(event.key)];
		event.preventDefault();
		buttons[Math.max(0, Math.min(buttons.length - 1, index + delta))]?.focus();
	};
	window.addEventListener('message', ({ data }) => {
		if (data.generation < generation) return;
		if (data.type === 'preview') return preview(data);
		generation = data.generation;
		loaded = data.type === 'catalog';
		controls.hidden = !loaded;
		notice.hidden = !data.truncated;
		plus.disabled = !loaded;
		refresh.disabled = data.type === 'loading';
		text.hidden = !data.text;
		if (data.name) title.textContent = data.name;
		if (loaded) {
			entries = data.entries.map(item => ({ ...item, search: `${item.group}/${item.name}`.toLowerCase() }));
			makeFilters();
			draw();
		} else {
			results.replaceChildren();
			feedback.hidden = false;
			pages.hidden = true;
			feedback.textContent = data.message ?? 'Reading assets…';
		}
	});
	send({ type: 'ready' });
})();
