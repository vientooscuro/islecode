'use strict';
// Draws a form: every component as the control it looks like, in plain elements, laid out by the layout the form names.
(() => {
	const el = (tag, cls, text) => { const node = document.createElement(tag); if (cls) node.className = cls; if (text !== undefined) node.textContent = text; return node; };
	const px = value => `${value}px`;
	const PT = { vcl: 96 / 72, winforms: 96 / 72, qt: 96 / 72 };

	/** Small pictures for the palette and the outline; the class picks the color. */
	const ICONS = {
		form: 'M2 3h12v10H2zM2 6h12', button: 'M2 5h12v6H2zM5 8h6', label: 'M4 12 8 4l4 8M5.5 9.5h5', link: 'M3 12h10M4 9 8 3l4 6M5.5 7h5', edit: 'M2 5h12v6H2zM4.5 6.5v3', memo: 'M2 3h12v10H2zM4 6h8M4 8.5h8M4 11h4',
		checkbox: 'M3 3h10v10H3zM5.5 8l2 2 3.5-4', radio: 'M8 2.5a5.5 5.5 0 1 0 .01 0M8 6.500a1.500 1.500 0 1 0 .01 0', switch: 'M5 5h6a3 3 0 0 1 0 6H5a3 3 0 0 1 0-6M11 7v2', combo: 'M2 5h12v6H2zM9.500 7.200l1.500 1.600 1.500-1.600', listbox: 'M2 3h12v10H2zM4 5.500h5M4 8h7M4 10.500h4',
		group: 'M2 5V13h12V5h-3M2 5h1M4.500 5h5', panel: 'M2 3h12v10H2z', tabs: 'M2 6h12v7H2zM2 6V3h4v3M6 4h4v2', image: 'M2 3h12v10H2zM2 11l4-4 3 3 2-2 3 3M10.500 6h.01', progress: 'M2 6h12v4H2zM4 8h5', slider: 'M2 8h12M7 5.500v5', scrollbar: 'M2 6h12v4H2zM5 6v4M9 6v4',
		grid: 'M2 3h12v10H2zM2 6h12M2 9.500h12M6 3v10M10 3v10', tree: 'M3 4h4M5 4v8M5 8h4M5 12h4', menubar: 'M2 4h12v3H2zM4 7v6h5V7', toolbar: 'M2 5h12v5H2zM4 7.500h1M7 7.500h1M10 7.500h1', statusbar: 'M2 3h12v10H2zM2 10.500h12', splitter: 'M2 3h12v10H2zM8 3v10', date: 'M2 4h12v9H2zM2 7h12M5 2.500V5M11 2.500V5', calendar: 'M2 4h12v9H2zM2 7h12M5 2.500V5M11 2.500V5M5 10h1M9 10h1', spin: 'M2 5h12v6H2zM10 5v6M11.200 7l.8-.8.8.8M11.200 9l.8.8.8-.8',
		shape: 'M6 3 10.500 10.500H1.500zM11 7.500a3 3 0 1 0 .01 0', line: 'M2 8h12', web: 'M8 2.500a5.500 5.500 0 1 0 .01 0M2.500 8h11M8 2.500c-3 3-3 8 0 11M8 2.500c3 3 3 8 0 11', chart: 'M2.500 2.500v11h11M5 11V8M8 11V5M11 11V7', spacer: 'M2 5v6M14 5v6M2 8h12', component: 'M8 2.500 13 5.200v5.600L8 13.500 3 10.800V5.200zM3 5.200 8 8l5-2.800M8 8v5.500', unknown: 'M2 3h12v10H2zM6.500 6.500c0-2 3-2 3 0 0 1.200-1.500 1-1.500 2.300M8 10.800h.01',
	};
	const HUE = { button: 'blue', link: 'blue', switch: 'blue', edit: 'green', memo: 'green', combo: 'green', spin: 'green', date: 'green', checkbox: 'teal', radio: 'teal', slider: 'teal', progress: 'teal', scrollbar: 'teal', label: 'orange', image: 'pink', shape: 'pink', line: 'pink', chart: 'pink', calendar: 'pink', web: 'pink', listbox: 'purple', grid: 'purple', tree: 'purple', component: 'gold', unknown: 'red' };
	function icon(look) {
		const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
		svg.setAttribute('viewBox', '0 0 16 16');
		svg.setAttribute('aria-hidden', 'true');
		svg.setAttribute('class', `look-icon hue-${HUE[look] ?? 'gray'}`);
		const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
		path.setAttribute('d', ICONS[look] ?? ICONS.unknown);
		svg.append(path);
		return svg;
	}

	/** `&File` and `_File` underline a letter in the toolkits; the canvas shows the text alone. */
	const plain = (text, toolkit) => String(text ?? '').replace(toolkit === 'fxml' ? /\0/ : /&(&?)/g, '$1');

	const caption = (node, toolkit, extra) => el('span', `fd-text${extra ? ` ${extra}` : ''}`, plain(node.text, toolkit));
	const lines = (parent, items) => { for (const item of items) parent.append(el('div', 'fd-item', item)); };
	const tabHead = (node, view) => {
		const head = el('div', 'fd-tabs');
		const pages = node.children.map(id => view.byId.get(id)).filter(kid => kid?.page);
		const active = view.active(node);
		for (const page of pages) { const tab = el('span', `fd-tab${page.id === active ? ' on' : ''}`, plain(page.title, view.toolkit) || page.name); tab.dataset.page = page.id; tab.dataset.tabs = node.id; head.append(tab); }
		return head;
	};
	const LOOK = {
		button: (box, node, view) => box.append(caption(node, view.toolkit)),
		label: (box, node, view) => box.append(caption(node, view.toolkit)),
		link: (box, node, view) => box.append(caption(node, view.toolkit)),
		edit: (box, node, view) => box.append(node.text ? el('span', 'fd-text', node.password ? '•'.repeat(Math.min(12, node.text.length)) : node.text) : caption({ text: node.hint }, view.toolkit, 'fd-hint')),
		memo: (box, node, view) => { box.append(node.text ? el('span', 'fd-text fd-many', node.text) : node.items ? el('span', 'fd-text fd-many', node.items.join('\n')) : caption({ text: node.hint }, view.toolkit, 'fd-hint')); },
		checkbox: (box, node, view) => box.append(el('i', `fd-check${node.checked ? ' on' : ''}`), caption(node, view.toolkit)),
		radio: (box, node, view) => box.append(el('i', `fd-check round${node.checked ? ' on' : ''}`), caption(node, view.toolkit)),
		switch: (box, node) => box.append(el('i', `fd-switch${node.checked ? ' on' : ''}`), el('span', 'fd-text', node.text ?? '')),
		combo: (box, node) => box.append(node.text || node.items?.length ? el('span', 'fd-text', node.text || node.items[0]) : el('span', 'fd-text fd-hint', node.hint ?? ''), el('i', 'fd-chevron')),
		date: (box, node) => box.append(el('span', 'fd-text', node.text || new Date(2025, 0, 1).toLocaleDateString()), el('i', 'fd-chevron')),
		spin: (box, node) => box.append(el('span', 'fd-text', node.text || '0'), el('i', 'fd-spin')),
		listbox: (box, node) => lines(box, node.items ?? []),
		group: (box, node, view) => { if (!node.text) return; const title = el('span', 'fd-legend', plain(node.text, view.toolkit)); if (node.back) title.style.backgroundColor = node.back; box.append(title); },
		panel: (box, node, view) => { if (node.text && !node.page) box.append(caption(node, view.toolkit)); },
		tabs: (box, node, view) => box.append(tabHead(node, view)),
		image: box => box.append(icon('image')),
		progress: (box, node) => { const bar = el('i', 'fd-bar'); bar.style[node.vertical ? 'height' : 'width'] = `${Math.round((node.part ?? .4) * 100)}%`; box.append(bar); },
		slider: (box, node) => { const knob = el('i', 'fd-knob'); knob.style[node.vertical ? 'top' : 'left'] = `${Math.round((node.part ?? 0) * 100)}%`; box.append(el('i', 'fd-track'), knob); },
		scrollbar: box => box.append(el('i', 'fd-thumb')),
		grid: (box, node) => { const head = el('div', 'fd-head'); for (const title of node.columns?.length ? node.columns : ['', '', '']) head.append(el('span', '', title)); box.append(head); },
		tree: (box, node) => { if (node.columns?.length) { const head = el('div', 'fd-head'); for (const title of node.columns) head.append(el('span', '', title)); box.append(head); } lines(box, node.items ?? []); },
		menubar: (box, node, view) => { for (const title of node.titles?.length ? node.titles : []) box.append(el('span', 'fd-menu', plain(title, view.toolkit).replace(/^_/, ''))); },
		toolbar: (box, node, view) => { for (const title of node.titles ?? []) box.append(el('span', 'fd-tool', plain(title, view.toolkit))); },
		statusbar: (box, node, view) => { for (const title of node.titles?.length ? node.titles : [node.text ?? '']) box.append(el('span', '', plain(title, view.toolkit))); },
		web: box => box.append(icon('web')), chart: box => box.append(icon('chart')), calendar: box => box.append(icon('calendar')),
		unknown: (box, node) => box.append(el('span', 'fd-text', node.cls)),
	};

	const ALIGN = { TOP: 'start', BOTTOM: 'end', LEFT: 'start', RIGHT: 'end', CENTER: 'center' };
	/** `BOTTOM_CENTER` as [vertical, horizontal]. */
	function sides(align) {
		if (!align) return [undefined, undefined];
		if (align.includes('Qt::')) return [/AlignTop/.test(align) ? 'start' : /AlignBottom/.test(align) ? 'end' : /VCenter|AlignCenter/.test(align) ? 'center' : undefined, /AlignLeft|Leading/.test(align) ? 'start' : /AlignRight|Trailing/.test(align) ? 'end' : /HCenter|AlignCenter/.test(align) ? 'center' : undefined];
		const [a, b = a] = align.split('_');
		return [ALIGN[a] ?? 'center', ALIGN[b] ?? 'center'];
	}

	function host(node, kids, view) {
		const box = el('div', 'fd-kids');
		const { layout } = node;
		if (!layout) {
			// A widget with a layout, or tabs inside one, take the size of what they hold.
			if (kids.some(kid => kid.isLayout)) { box.classList.add('fd-hug'); box.style.padding = (node.inset ? [1, 2, 3, 0].map(index => px(node.inset[index])) : ['0']).join(' '); }
			else if (view.flowing.has(node.id) && node.tabs) { const page = kids.find(kid => kid.page)?.frame; box.classList.add('fd-hug'); if (page) box.style.padding = `${px(page.y)} ${px(page.x)} ${px(page.x)}`; }
			return box;
		}
		box.classList.add('fd-hug');
		const [l, t, r, b] = layout.margin.map((edge, index) => edge + (node.inset?.[index] ?? 0));
		box.style.padding = `${px(t)} ${px(r)} ${px(b)} ${px(l)}`;
		box.classList.add(`fd-${layout.type}`);
		const [v, h] = sides(layout.align);
		if (layout.type === 'box') {
			box.style.flexDirection = layout.dir === 'v' ? 'column' : 'row';
			box.style.gap = px(layout.gap);
			if (view.toolkit === 'qt') box.style.justifyContent = 'space-around';
			else { box.style.justifyContent = (layout.dir === 'v' ? v : h) ?? 'start'; box.style.alignItems = (layout.dir === 'v' ? h : v) ?? 'start'; }
		} else if (layout.type === 'flow') {
			box.style.flexDirection = layout.dir === 'v' ? 'column' : 'row';
			box.style.gap = `${px(layout.gap)} ${px(layout.hgap ?? layout.gap)}`;
			box.style.justifyContent = h ?? 'start';
			box.style.alignContent = 'flex-start';
		} else if (layout.type === 'grid') {
			const cells = kids.map(kid => kid.place).filter(Boolean);
			const count = (key, span, given) => Math.max(1, given ?? 0, ...cells.map(cell => cell[key] + cell[span]));
			const grows = (key, span, flag, index) => kids.some(kid => kid.place?.[key] === index && kid.place[span] === 1 && kid.grow?.[flag]);
			const track = (sizes, key, span, flag, total) => Array.from({ length: Math.min(total, 200) }, (_, index) => { const size = sizes?.[index]; return size?.endsWith('fr') || size?.startsWith('minmax') ? `minmax(0, ${size.startsWith('minmax') ? '1fr' : size})` : size ?? (grows(key, span, flag, index) ? 'minmax(auto, 1fr)' : 'auto'); }).join(' ');
			box.style.gridTemplateColumns = track(layout.colSizes, 'col', 'cs', 'mainW', count('col', 'cs', layout.cols));
			box.style.gridTemplateRows = track(layout.rowSizes, 'row', 'rs', 'mainH', count('row', 'rs', layout.rows));
			box.style.gap = `${px(layout.gap)} ${px(layout.hgap ?? layout.gap)}`;
			if (view.toolkit === 'fxml') { box.style.justifyContent = h ?? 'start'; box.style.alignContent = v ?? 'start'; if (kids.some(kid => kid.grow?.mainW)) box.style.justifyContent = 'stretch'; }
		} else if (layout.type === 'dock') {
			const side = `repeat(${kids.length}, auto)`;
			box.style.gridTemplate = `${side} minmax(0, 1fr) ${side} / ${side} minmax(0, 1fr) ${side}`;
		} else if (layout.type === 'stack' || layout.type === 'fill') { box.style.justifyItems = h ?? 'center'; box.style.alignItems = v ?? 'center'; }
		return box;
	}

	/** A child's place in its parent's layout. */
	function seat(box, node, parent, siblings, view) {
		const { style } = box, { layout } = parent, { frame, grow = {}, place = {} } = node;
		const auto = node.auto ?? {};
		const size = (axis, stretch, grown = true) => {
			if (auto[axis]) { style[axis === 'w' ? 'minWidth' : 'minHeight'] = px(24); return; }
			if (stretch) style[axis === 'w' ? 'minWidth' : 'minHeight'] = px(grown ? Math.min(frame[axis], 24) : frame[axis]); else style[axis === 'w' ? 'width' : 'height'] = px(frame[axis]);
		};
		const [v, h] = place.align ? sides(place.align) : [ALIGN[place.v], ALIGN[place.h]];
		if (node.margin) style.margin = node.margin.length === 4 ? [1, 2, 3, 0].map(index => px(node.margin[index])).join(' ') : '';
		if (layout.type === 'box') {
			const main = layout.dir === 'v' ? 'h' : 'w', cross = main === 'h' ? 'w' : 'h';
			const flag = main === 'h' ? 'mainH' : 'mainW';
			const growing = layout.grow || grow[flag] || view.toolkit === 'qt' && !siblings.some(kid => kid.grow?.[flag]) && grow[main];
			style.flex = growing ? `1 1 ${auto[main] ? 'auto' : px(frame[main])}` : '0 0 auto';
			if (!auto[main]) style[main === 'h' ? 'minHeight' : 'minWidth'] = px(Math.min(frame[main], growing ? 24 : frame[main]));
			if (!growing) size(main, false);
			const across = main === 'h' ? h : v;
			const stretch = (layout.grow || grow[cross]) && !across;
			if (stretch) style.alignSelf = 'stretch'; else { size(cross, false); style.alignSelf = across ?? (view.toolkit === 'qt' ? 'center' : ''); }
		} else if (layout.type === 'grid') {
			style.gridColumn = `${place.col + 1} / span ${place.cs}`;
			style.gridRow = `${place.row + 1} / span ${place.rs}`;
			size('w', grow.w && !h, grow.mainW); size('h', grow.h && !v, grow.mainH);
			style.justifySelf = h ?? (grow.w ? 'stretch' : 'start');
			style.alignSelf = v ?? (grow.h ? 'stretch' : 'center');
		} else if (layout.type === 'border') {
			const slot = place.slot in SLOT ? place.slot : 'center';
			style.gridArea = slot;
			const wide = grow.w || view.toolkit === 'swing', tall = grow.h || view.toolkit === 'swing';
			size('w', wide && slot !== 'left' && slot !== 'right'); size('h', tall && slot !== 'top' && slot !== 'bottom');
			style.justifySelf = h ?? (wide ? 'stretch' : slot === 'center' ? 'center' : 'start');
			style.alignSelf = v ?? (tall ? 'stretch' : slot === 'center' ? 'center' : 'start');
		} else if (layout.type === 'stack' || layout.type === 'fill') {
			style.gridArea = '1 / 1';
			const wide = grow.w || layout.type === 'fill' && view.toolkit !== 'fxml', tall = grow.h || layout.type === 'fill' && view.toolkit !== 'fxml';
			size('w', wide); size('h', tall);
			style.justifySelf = wide ? 'stretch' : h ?? ''; style.alignSelf = tall ? 'stretch' : v ?? '';
		} else if (layout.type === 'dock') {
			// Each docked child takes the outer track of its side from what the ones before left.
			const total = 2 * siblings.length + 1, at = siblings.indexOf(node), near = at + 1, far = total - at + 1;
			style.gridRow = place.dock === 'Top' ? `${near} / ${near + 1}` : place.dock === 'Bottom' ? `${far - 1} / ${far}` : `${near} / ${far}`;
			style.gridColumn = place.dock === 'Left' ? `${near} / ${near + 1}` : place.dock === 'Right' ? `${far - 1} / ${far}` : `${near} / ${far}`;
			size('w', grow.w && !h, true); size('h', grow.h && !v, true);
			if (/Left|Right/.test(place.dock) && !auto.w) style.minWidth = px(frame.w);
			if (/Top|Bottom/.test(place.dock) && !auto.h) style.minHeight = px(frame.h);
			style.justifySelf = h ?? (grow.w ? 'stretch' : 'center'); style.alignSelf = v ?? (grow.h ? 'stretch' : 'center');
		} else { style.width = px(frame.w); style.height = px(frame.h); }
	}
	const SLOT = { top: 1, bottom: 1, left: 1, right: 1, center: 1 };

	function paint(node, box, view) {
		const { style } = box;
		if (node.font) {
			if (node.font.family) style.fontFamily = `"${node.font.family.replace(/["\\]/g, '')}", system-ui, sans-serif`;
			if (node.font.size) style.fontSize = px(node.font.size * (PT[view.toolkit] ?? 1));
			style.fontWeight = node.font.bold ? '700' : '400';
			style.fontStyle = node.font.italic ? 'italic' : '';
			if (node.font.underline) style.textDecoration = 'underline';
		}
		if (node.color) style.color = node.color;
		if (node.back) style.backgroundColor = node.back;
		if (node.align) box.classList.add(`fd-align-${node.align}`);
		for (const flag of ['disabled', 'hidden', 'vertical']) if (node[flag]) box.classList.add(`fd-is-${flag}`);
		if (/ellipse|circle/i.test(node.shape ?? '')) box.classList.add('fd-ellipse');
		if (node.standIn) box.classList.add('fd-stand-in');
	}

	function draw(node, parent, siblings, view) {
		const box = el('div', `fd fd-${node.look}${node.isLayout ? ' fd-layout' : ''}${node.container ? ' fd-container' : ''}`);
		box.dataset.id = node.id;
		view.elements.set(node.id, box);
		paint(node, box, view);
		const { style } = box;
		const inLayout = Boolean(parent?.layout);
		if (inLayout || parent && view.flowing.has(parent.id) && (node.page || node.isLayout)) view.flowing.add(node.id);
		if (node.page && view.flowing.has(node.id)) { style.gridArea = '1 / 1'; if (view.active(parent) !== node.id) box.classList.add('fd-behind'); }
		else if (node.page) {
			const outer = parent.frame, { x, y, w, h } = node.frame;
			Object.assign(style, { left: px(x), top: px(y), right: px(Math.max(0, outer.w - x - w)), bottom: px(Math.max(0, outer.h - y - h)) });
			box.classList.add('fd-abs');
			if (view.active(parent) !== node.id) box.classList.add('fd-off');
		} else if (inLayout) seat(box, node, parent, siblings, view);
		else if (node.isLayout) style.gridArea = '1 / 1';
		else if (parent) { const { x, y, w, h } = node.frame; Object.assign(style, { left: px(x), top: px(y), width: px(w), height: px(h) }); box.classList.add('fd-abs'); }
		LOOK[node.look]?.(box, node, view);
		const kids = node.children.map(id => view.byId.get(id)).filter(kid => kid?.visual);
		if (node.container || kids.length) {
			const inner = host(node, kids, view);
			for (const kid of kids) inner.append(draw(kid, node, kids, view));
			box.append(inner);
		}
		return box;
	}

	/** The form in its window frame. `active(tabs)` is the page that shows. */
	function build(data, chosen) {
		const view = { toolkit: data.toolkit, byId: new Map(data.nodes.map(node => [node.id, node])), elements: new Map(), flowing: new Set(), active: undefined };
		view.active = node => { const pages = node.children.filter(id => view.byId.get(id)?.page); return [chosen.get(node.id), node.active].find(id => pages.includes(id)) ?? pages[0]; };
		const root = view.byId.get(data.root);
		const windowed = ['vcl', 'fmx', 'winforms', 'qt'].includes(data.toolkit);
		const frame = el('div', `fd-window fd-tk-${data.toolkit}`);
		if (windowed) { const bar = el('div', 'fd-titlebar'); bar.append(el('span', '', root.text || root.name || data.className), el('i', 'fd-window-buttons')); frame.append(bar); }
		if (data.menu?.length && data.toolkit !== 'qt') { const menu = el('div', 'fd fd-menubar fd-static'); for (const title of data.menu) menu.append(el('span', 'fd-menu', plain(title, data.toolkit))); frame.append(menu); }
		const body = draw(root, undefined, [], view);
		body.style.width = px(root.frame.w);
		body.style.height = px(root.frame.h);
		frame.append(body);
		return { frame, ...view };
	}

	window.FormDraw = { build, icon, el, plain };
})();
