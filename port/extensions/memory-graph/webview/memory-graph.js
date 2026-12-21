'use strict';
(() => {
	const host = acquireVsCodeApi();
	const saved = host.getState?.() ?? {};
	const { el, icon, glyph, button, bytes, count, address, description } = graphUI;
	const post = (type, value = {}) => host.postMessage({ type, ...value });
	const app = document.getElementById('app');
	const narrow = matchMedia('(max-width: 720px)');
	const sources = {
		apple: ['Apple Heap', 'Solid lines show strong references. Dotted pointers may be conservative.'],
		tree: ['Apple Reference Tree', 'This macOS reader shows one parent per allocation. Other paths and cycles are unavailable.'],
		frame: ['Debug Frame', 'Expandable variables at one stop. Handles can be repeated or unique per read. This is not a heap or an ownership analysis.'],
		v8: ['V8 Heap', 'Objects and references in the JavaScript snapshot. Shortcuts are excluded from cycle detection.'],
		webkit: ['JavaScriptCore Heap', 'Objects and references in the JavaScriptCore snapshot.'],
		hprof: ['HPROF Heap', 'JVM or Android objects and references. Array sizes refer to their elements.'],
		ruby: ['Ruby ObjectSpace', 'Ruby objects, their classes and references. ObjectSpace may omit field names.'],
	};
	const cycleNote = 'A reference cycle alone does not mean a leak. Weak, unowned, shortcut and conservative edges are excluded.';
	const pressed = (control, value) => control.setAttribute('aria-pressed', String(value));
	const line = () => el('span', 'separator');
	const text = (cls, value = '') => el('span', cls, value);
	let view, outline, activeSide = 'incoming', cursor = -1, pending, revealLater, filterTimer, saveTimer;
	function persist() {
		clearTimeout(saveTimer);
		if (view) host.setState?.({
			camera: canvas.state(), nav: !nav.hidden, width: parseInt(nav.style.width, 10) || undefined,
			details: details.hidden ? undefined : activeSide,
		});
	}
	function changed() {
		if (!view) return;
		clearTimeout(saveTimer);
		saveTimer = setTimeout(persist, 180);
	}
	window.addEventListener('pagehide', persist);
	document.addEventListener('visibilitychange', () => { if (document.hidden) persist(); });
	const select = id => {
		if (narrow.matches) { showNavigator(false); showDetails(false); }
		post('select', { id });
	};
	const toggleNav = button('Toggle Object Navigator', 'navigator', () => showNavigator(nav.hidden));
	const toggleDetails = button('Toggle Reference Inspector', 'details', () => showDetails(details.hidden));
	const back = button('Go Back (Alt+Left)', 'left', () => post('back'));
	const forward = button('Go Forward (Alt+Right)', 'right', () => post('forward'));
	const weak = button('Show Weak, Unowned and Shortcut References', 'weak', () => post('weak', { show: !view.showWeak }));
	weak.hidden = true;
	const breadcrumb = el('div', 'breadcrumb');
	const header = el('header', '', toggleNav, line(), back, forward, breadcrumb, weak, toggleDetails);

	const filter = el('input');
	filter.type = 'search';
	filter.spellcheck = false;
	filter.autocomplete = 'off';
	filter.placeholder = 'Type, address or field';
	filter.maxLength = 160;
	filter.setAttribute('aria-label', 'Filter Objects by Type, Address or Field');
	const cycles = button('Show Only Objects in Cycles', 'cycle', () => applyFilter(cycles.getAttribute('aria-pressed') !== 'true'));
	const total = text('total');
	const navTitle = el('div', 'heading', el('h2', '', 'Objects'), total, cycles, button('Close Navigator', 'close', () => showNavigator(false), 'on-narrow'));
	const spacer = el('div', 'spacer');
	const tree = el('div', '', spacer);
	tree.id = 'tree';
	tree.tabIndex = 0;
	tree.setAttribute('role', 'tree');
	tree.setAttribute('aria-label', 'Objects by Type');
	const clear = button('Clear Filters', null, () => { filter.value = ''; applyFilter(false); }, 'clear');
	clear.textContent = 'Clear Filters';
	const empty = el('div', 'empty', el('strong', '', 'No Matches'), clear);
	const splitter = el('div', 'splitter');
	splitter.role = 'separator';
	splitter.tabIndex = 0;
	splitter.setAttribute('aria-label', 'Object Navigator Width');
	splitter.setAttribute('aria-orientation', 'vertical');
	const nav = el('aside', 'nav', navTitle, el('label', 'search', icon('find'), filter), tree, empty, splitter);
	function showNavigator(show) {
		if (show && narrow.matches) showDetails(false);
		nav.hidden = !show;
		pressed(toggleNav, show);
		if (show && revealLater) setRows(outline, revealLater);
		changed();
	}
	function setWidth(width) {
		const px = Math.max(190, Math.min(width, 480, app.clientWidth * .48));
		nav.style.width = px + 'px';
		splitter.setAttribute('aria-valuenow', px);
		changed();
	}
	splitter.onpointerdown = event => splitter.setPointerCapture(event.pointerId);
	splitter.onpointermove = event => { if (splitter.hasPointerCapture(event.pointerId)) setWidth(event.clientX); };
	splitter.ondblclick = () => { nav.style.width = ''; changed(); };
	splitter.onkeydown = e => {
		if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
		e.preventDefault();
		setWidth(nav.offsetWidth + (e.key === 'ArrowRight' ? 16 : -16));
	};
	let submit = false;
	function applyFilter(onlyCycles, enter = false) {
		clearTimeout(filterTimer);
		submit = enter;
		pressed(cycles, onlyCycles);
		post('filter', { text: filter.value, cycles: onlyCycles });
	}
	function focusResult() {
		if (!outline?.total) return;
		if (outline.matches === 1 && outline.rows[1]?.id != null) {
			select(outline.rows[1].id);
			viewport.focus({ preventScroll: true });
		} else {
			tree.focus();
			moveCursor(0);
		}
	}
	filter.oninput = () => {
		submit = false;
		clearTimeout(filterTimer);
		filterTimer = setTimeout(() => applyFilter(cycles.getAttribute('aria-pressed') === 'true'), 100);
	};
	filter.onkeydown = e => {
		if (e.isComposing) return;
		if (e.key === 'Escape') {
			e.preventDefault();
			if (!filter.value) {
				if (narrow.matches) showNavigator(false);
				viewport.focus({ preventScroll: true });
				return;
			}
			filter.value = '';
			applyFilter(cycles.getAttribute('aria-pressed') === 'true');
		} else if (e.key === 'ArrowDown' || e.key === 'Enter') {
			e.preventDefault();
			const onlyCycles = cycles.getAttribute('aria-pressed') === 'true';
			const waiting = filter.value !== view?.query || onlyCycles !== view?.cycles;
			if (waiting) applyFilter(onlyCycles, e.key === 'Enter');
			if (e.key === 'Enter') {
				if (!waiting) focusResult();
				return;
			}
			tree.focus();
			if (outline?.total) moveCursor(0);
		}
	};

	const rowHeight = 26;
	const first = () => Math.max(0, Math.floor(tree.scrollTop / rowHeight));
	const pageStart = () => Math.max(0, first() - 40);
	function draw() {
		if (!outline || nav.hidden) return;
		const from = Math.max(0, first() - 6), to = Math.min(outline.total, first() + Math.ceil(tree.clientHeight / rowHeight) + 6);
		const end = outline.start + outline.rows.length;
		if (from < outline.start || to > end) {
			// A tall or zoomed-out window can exceed the initial page. Never
			// request the same bounded page again just because it is full.
			const limit = Math.min(512, Math.max(outline.rows.length, to - pageStart() + 40));
			const start = Math.max(0, Math.min(pageStart(), outline.total - limit));
			if (start !== pending && (start !== outline.start || limit > outline.rows.length)) {
				pending = start;
				post('rows', { start, limit });
			}
		}
		const items = document.createDocumentFragment();
		for (let n = Math.max(outline.start, from); n < Math.min(to, end); n++) {
			const item = outline.rows[n - outline.start];
			const group = item.id === undefined;
			const row = el('div', 'row ' + (group ? 'group' : 'instance'));
			row.style.top = n * rowHeight + 'px';
			row.id = 'row-' + n;
			row.setAttribute('role', 'treeitem');
			row.setAttribute('aria-level', group ? 1 : 2);
			if (n === cursor) row.classList.add('cursor');
			if (group) {
				row.setAttribute('aria-expanded', item.open);
				row.title = item.type + ' · ' + count(item.count);
				row.append(icon(item.open ? 'down' : 'right'), glyph(item.kind), text('name', item.type), text('amount', count(item.count)));
			} else {
				row.setAttribute('aria-selected', item.id === view.scene.id);
				row.title = description(item);
				row.append(glyph(item.kind), text('address', address(item)), text('size', bytes(item.size)));
			}
			if (item.cycle) row.append(el('span', 'cycle', icon('cycle')));
			row.onclick = () => { tree.focus({ preventScroll: true }); cursor = n; activate(item); };
			items.append(row);
		}
		spacer.replaceChildren(items);
		if (cursor >= from && cursor < to) tree.setAttribute('aria-activedescendant', 'row-' + cursor);
		else tree.removeAttribute('aria-activedescendant');
	}
	function setRows(data, reveal) {
		pending = undefined;
		outline = data;
		cursor = Math.min(cursor, data.total - 1);
		spacer.style.height = data.total * rowHeight + 'px';
		total.textContent = count(data.matches);
		empty.hidden = data.total !== 0;
		tree.hidden = !empty.hidden;
		// A collapsed or overlay navigator cannot scroll to the selection until visible.
		if (nav.hidden) { revealLater = reveal ?? revealLater; return; }
		revealLater = undefined;
		if (reveal === 'first') { tree.scrollTop = 0; cursor = data.total ? 0 : -1; }
		if (reveal === 'selected' && data.selectedRow >= 0) {
			cursor = data.selectedRow;
			const top = cursor * rowHeight;
			if (top < tree.scrollTop || top + rowHeight > tree.scrollTop + tree.clientHeight) {
				tree.scrollTop = Math.max(0, top - tree.clientHeight * .37);
			}
		}
		draw();
	}
	function moveCursor(n) {
		cursor = Math.max(0, Math.min(outline.total - 1, n));
		const top = cursor * rowHeight;
		if (top < tree.scrollTop) tree.scrollTop = top;
		if (top + rowHeight > tree.scrollTop + tree.clientHeight) tree.scrollTop = top + rowHeight - tree.clientHeight;
		draw();
	}
	function activate(item) {
		if (item.id === undefined) post('group', { group: item.group, start: pageStart() });
		else select(item.id);
	}
	tree.onscroll = draw;
	new ResizeObserver(draw).observe(tree);
	tree.onkeydown = e => {
		if (!outline?.total || e.altKey) return;
		const item = outline.rows[cursor - outline.start];
		const page = Math.max(1, Math.floor(tree.clientHeight / rowHeight) - 1);
		switch (e.key) {
			case 'Home': moveCursor(0); break;
			case 'End': moveCursor(outline.total - 1); break;
			case 'ArrowDown': moveCursor(cursor + 1); break;
			case 'ArrowUp': moveCursor(cursor - 1); break;
			case 'PageUp': moveCursor(cursor - page); break;
			case 'PageDown': moveCursor(cursor + page); break;
			case 'Enter': case ' ': if (item) activate(item); break;
			case 'ArrowRight':
				if (item?.open === false) activate(item);
				else if (item?.open) moveCursor(cursor + 1);
				break;
			case 'ArrowLeft':
				if (item?.open) activate(item);
				else if (item?.id != null) moveCursor(item.parentRow);
				break;
			default: return;
		}
		e.preventDefault();
	};

	const inspector = el('div', 'inspector');
	const details = el('aside', 'details', el('div', 'heading', el('h2', '', 'References'), button('Close Inspector', 'close', () => showDetails(false))), inspector);
	details.id = 'details';
	function showDetails(show, side, position) {
		if (show && narrow.matches) showNavigator(false);
		details.hidden = !show;
		pressed(toggleDetails, show);
		changed();
		if (!show || !view) return;
		activeSide = side || activeSide;
		const item = view.scene.nodes[0];
		if ((activeSide === 'loop' && !item.cycle) || (activeSide === 'path' && !view.scene.hasPath)) activeSide = 'incoming';
		const tabs = el('div', 'switch');
		for (const key of ['incoming', 'outgoing']) {
			const title = key === 'incoming' ? 'Incoming' : 'Outgoing';
			const tab = button(title + ' References', null, () => showDetails(true, key));
			tab.textContent = title + ' ' + count(view.scene[key].total);
			pressed(tab, key === activeSide);
			tabs.append(tab);
		}
		const sizeTitle = item.kind === 'region' || item.kind === 'stack' ? 'Virtual span' : 'Size';
		const size = item.size == null ? '' : ' · ' + sizeTitle + ' ' + count(item.size) + ' B';
		const info = el('div', 'info', el('h3', '', glyph(item.kind), item.type), el('code', '', address(item) + size));
		const routes = el('div', 'routes');
		for (const [key, name, symbol] of [['path', 'Root Path', 'incoming'], ['loop', 'Cycle', 'cycle']]) {
			if (key === 'path' ? !view.scene.hasPath : !item.cycle) continue;
			const route = button(key === 'loop' ? 'Trace a Reference Cycle' : 'Show a Shortest Path From a Root', symbol, () => showDetails(true, key));
			route.append(name);
			pressed(route, key === activeSide);
			routes.append(route);
		}
		if (routes.childElementCount) info.append(routes);
		if (item.root) info.append(el('p', 'muted', 'Root'));
		inspector.replaceChildren(info, tabs, el('div', 'refs'), el('div', 'pages'));
		const page = view.scene[activeSide];
		if (position != null) inspector.dataset.position = position;
		else delete inspector.dataset.position;
		if (!page || position >= page.limit) {
			const start = page ? position - position % page.limit : 0;
			post('refs', { id: item.id, side: activeSide, start });
		} else showPage(page);
	}
	function showPage(page) {
		if (details.hidden || page.id !== view.scene.id || page.side !== activeSide) return;
		const list = inspector.querySelector('.refs'), pages = inspector.querySelector('.pages');
		list.replaceChildren();
		list.scrollTop = 0;
		const trace = activeSide === 'path' || activeSide === 'loop';
		if (trace) {
			const title = activeSide === 'path' ? 'Path From Root' : 'Reference Cycle';
			list.append(el('h3', '', title + ' · ' + count(page.total - 1) + (page.total === 2 ? ' Step' : ' Steps')));
		}
		if (!page.total) list.append(el('p', 'muted', 'No ' + activeSide + ' references in this snapshot.'));
		for (const [i, row] of page.rows.entries()) {
			const title = [row.label, row.strength, description(row)].filter(Boolean).join(' · ');
			const ref = button(title, null, () => select(row.id), 'ref');
			const name = text('name', row.label || row.strength || 'Reference');
			const field = el('span', 'field');
			if (trace && !page.start && !i) name.textContent = row.root ? 'Root' : 'Start';
			else if (trace) field.append(icon('down'));
			field.append(name);
			if (row.strength && row.label) field.append(text('strength', row.strength));
			if (row.inCycle) field.append(el('span', 'cycle', icon('cycle')));
			ref.append(field, el('span', 'peer', glyph(row.kind), text('name', row.type), text('address', address(row))));
			list.append(ref);
			if (page.start + i === Number(inspector.dataset.position)) ref.classList.add('target');
		}
		list.querySelector('.target')?.scrollIntoView({ block: 'nearest' });
		pages.replaceChildren();
		const end = page.start + page.rows.length;
		pages.hidden = !page.start && end === page.total;
		if (pages.hidden) return;
		const load = start => post('refs', { id: page.id, side: activeSide, start });
		const prev = button('Previous References', 'left', () => load(Math.max(0, page.start - page.limit)));
		const next = button('More References', 'right', () => load(end));
		prev.disabled = page.start === 0;
		next.disabled = end === page.total;
		pages.append(prev, count(page.start + 1) + '–' + count(end) + ' of ' + count(page.total), next);
	}

	const viewport = el('div', 'viewport');
	viewport.tabIndex = 0;
	viewport.setAttribute('aria-label', 'Memory Graph. Drag or scroll to pan. Pinch or use plus and minus to zoom. Press 0 to fit.');
	const zoom = button('Actual Size (1)', null, () => canvas.reset(), 'percent');
	const canvas = graphCanvas(viewport, zoom, select, (side, position) => showDetails(true, side, position), changed);
	const controls = el('div', 'controls',
		button('Fit Graph (0)', 'fit', () => canvas.fit()), button('Center Selection (F)', 'center', canvas.focus), line(),
		button('Zoom Out (-)', 'zoomOut', () => canvas.scale(.8)), zoom, button('Zoom In (+)', 'zoomIn', () => canvas.scale(1.25)));
	const note = el('p');
	const help = el('div', 'help',
		el('h3', '', 'Explore the Graph'), note,
		el('p', '', 'Select an object to follow its references. Click an arrow label to inspect the fields.'),
		el('p', '', 'Drag or scroll to pan. Pinch or hold Ctrl or ⌘ while scrolling to zoom. Drag the overview to move across a larger graph. Double-click the background to fit.'),
		el('dl', '', el('dt', '', 'Zoom'), el('dd', '', '+ / −'), el('dt', '', 'Fit / Actual Size'), el('dd', '', '0 / 1'),
			el('dt', '', 'Center Selection'), el('dd', '', 'F'), el('dt', '', 'Filter Objects'), el('dd', '', '/'),
			el('dt', '', 'Back / Forward'), el('dd', '', 'Alt + ← / →')), el('p', '', cycleNote));
	help.hidden = true;
	const helpButton = button('Graph Controls and Legend (?)', 'help', () => { help.hidden = !help.hidden; }, 'help-toggle');
	const plot = el('div', 'plot', viewport, controls, helpButton, help);
	const source = text('source'), partial = text('partial', 'Partial');
	const incoming = button('Inspect Incoming References', 'incoming', () => showDetails(true, 'incoming'));
	const outgoing = button('Inspect Outgoing References', 'outgoing', () => showDetails(true, 'outgoing'));
	const stats = text('stats'), clipped = text('clipped', 'More Paths');
	const status = el('footer', '', source, partial, stats, clipped, incoming, outgoing);
	const stage = el('main', '', header, plot, status);
	const announce = el('div', 'sr');
	announce.setAttribute('role', 'status');
	app.append(nav, stage, details, announce);
	if (Number.isFinite(saved.width)) setWidth(saved.width);
	showNavigator(!narrow.matches && saved.nav !== false);
	if (['incoming', 'outgoing', 'path', 'loop'].includes(saved.details)) activeSide = saved.details;
	showDetails(!narrow.matches && saved.details === activeSide);
	narrow.addEventListener('change', () => {
		// A resize notification can arrive just after the user focused search.
		showNavigator(!narrow.matches || nav.contains(document.activeElement));
		if (narrow.matches && !details.contains(document.activeElement)) showDetails(false);
	});
	plot.addEventListener('pointerdown', e => {
		if (!help.contains(e.target) && !helpButton.contains(e.target)) help.hidden = true;
		if (narrow.matches) { showNavigator(false); showDetails(false); }
	});
	document.addEventListener('keydown', e => {
		if (e.defaultPrevented || e.target === filter || !view) return;
		if (e.altKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) post(e.key === 'ArrowLeft' ? 'back' : 'forward');
		else if (e.key === '/' || ((e.metaKey || e.ctrlKey) && e.key === 'f')) {
			showNavigator(true);
			filter.focus();
			filter.select();
		} else if (e.key === 'Escape') {
			if (!help.hidden) help.hidden = true;
			else if (!details.hidden) showDetails(false);
			else if (narrow.matches) showNavigator(false);
			viewport.focus({ preventScroll: true });
		} else {
			switch (e.key) {
				case '?': helpButton.click(); break;
				case '+': case '=': canvas.scale(1.25); break;
				case '-': canvas.scale(.8); break;
				case '0': canvas.fit(); break;
				case '1': canvas.reset(); break;
				case 'f': case 'F': canvas.focus(); break;
				case 'ArrowUp': canvas.pan(0, 56); break;
				case 'ArrowDown': canvas.pan(0, -56); break;
				case 'ArrowRight': canvas.pan(-56, 0); break;
				case 'ArrowLeft': canvas.pan(56, 0); break;
				default: return;
			}
		}
		e.preventDefault();
	});

	function update(data) {
		const firstView = !view;
		view = data;
		const { scene, summary } = view;
		const item = scene.nodes[0];
		filter.value = data.query;
		pressed(cycles, data.cycles);
		pressed(weak, data.showWeak);
		weak.hidden = !['apple', 'v8', 'hprof'].includes(summary.source);
		back.disabled = !data.back;
		forward.disabled = !data.forward;
		cycles.title = count(summary.cycleCount) + ' objects in cycles. ' + cycleNote;
		cycles.disabled = !summary.cycleCount;
		breadcrumb.replaceChildren(glyph(item.kind), text('name', item.type), icon('right'), text('address', address(item)));
		breadcrumb.title = description(item);
		if (item.cycle) breadcrumb.append(button('Trace Reference Cycle', 'cycle', () => showDetails(true, 'loop'), 'cycle'));
		const [name, info] = sources[summary.source];
		source.textContent = name;
		partial.hidden = !summary.partial;
		partial.title = 'Some objects or references were omitted. Search covers only the imported data.';
		source.title = info;
		note.textContent = info + (summary.partial ? ' ' + partial.title : '');
		stats.textContent = count(summary.count) + ' nodes · ' + count(summary.links) + ' references';
		clipped.hidden = !(scene.moreIn || scene.moreOut || scene.cropped);
		clipped.title = 'Showing nearby paths only. Open References to see all direct links.';
		incoming.replaceChildren(icon('incoming'), text('', count(scene.incoming.total)), text('long', 'Incoming'));
		outgoing.replaceChildren(icon('outgoing'), text('', count(scene.outgoing.total)), text('long', 'Outgoing'));
		announce.textContent = description(item) + ', ' + scene.incoming.total + ' incoming, ' + scene.outgoing.total + ' outgoing';
		setRows(data.outline, 'selected');
		canvas.render(scene, firstView && saved.camera);
		if (!details.hidden) showDetails(true);
	}
	window.addEventListener('message', ({ data }) => {
		if (data?.type === 'view') update(data);
		else if (data?.type === 'rows') setRows(data.outline);
		else if (data?.type === 'filter') {
			view.query = data.query;
			view.cycles = data.cycles;
			setRows(data.outline, 'first');
			announce.textContent = count(data.outline.matches) + ' matching objects';
			if (submit && data.query === filter.value && data.cycles === (cycles.getAttribute('aria-pressed') === 'true')) {
				submit = false;
				if (document.activeElement === filter) focusResult();
			}
		} else if (data?.type === 'refs') showPage(data.page);
	});
	post('ready');
})();
