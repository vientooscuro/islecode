'use strict';
// The App Log page. It keeps its own ring of the lines the host sends (as many as the host keeps), the event counts and
// the list of lines that pass the filters; the log draws only the rows in view. App text only ever goes in textContent.
(function () {
	const core = self.AppLogCore;
	const host = acquireVsCodeApi();
	const ROW = 20;
	const OVERSCAN = 10;
	const SOURCES = { run: 'Run', debug: 'Debug', stream: 'Log Stream' };
	const ORDERS = [['count', 'Count'], ['name', 'Name'], ['last', 'Last Seen']];

	let ring = new core.RingBuffer(20000);
	const stats = new core.EventStats();
	let visibility = new core.Visibility();
	let mode = 'all';
	let order = 'count';
	let search = core.parseFilter('');
	let filtered = [];
	let head = 0;
	let paused = false;
	let errors = [];
	let frame = 0;
	let listDirty = true;
	let rowsDirty = true;
	let stick = true;
	let searchTimer;

	const element = (tag, className, text) => {
		const node = document.createElement(tag);
		if (className) node.className = className;
		if (text !== undefined) node.textContent = text;
		return node;
	};
	const button = (label, action, title) => {
		const node = element('button', 'action', label);
		node.type = 'button';
		node.dataset.action = action;
		if (title) node.title = title;
		return node;
	};

	// The static frame, built once.
	const app = document.getElementById('app');
	const toolbar = element('div', 'toolbar');
	const input = element('input', 'search');
	input.type = 'text';
	input.placeholder = 'Filter (e.g. text, !exclude)';
	input.setAttribute('aria-label', 'Filter');
	input.spellcheck = false;
	const modes = element('div', 'modes');
	modes.setAttribute('role', 'radiogroup');
	const allLines = button('All Lines', 'mode-all');
	const eventsOnly = button('Events Only', 'mode-events');
	modes.append(allLines, eventsOnly);
	const status = element('span', 'status');
	const pause = button('Pause', 'pause');
	toolbar.append(input, modes, status, pause, button('Clear', 'clear'), button('Copy Visible', 'copy', 'Copy the lines shown'), button('Save As...', 'save', 'Save the lines shown to a file'));
	const notice = element('div', 'notice');
	notice.hidden = true;
	const body = element('div', 'body');
	const aside = element('aside', 'events');
	const asideHead = element('div', 'events-head');
	const sortLabel = element('label', 'sort');
	const sort = element('select');
	for (const [value, label] of ORDERS) {
		const option = element('option', undefined, label);
		option.value = value;
		sort.append(option);
	}
	sortLabel.append(element('span', undefined, 'Sort By'), sort);
	asideHead.append(sortLabel, button('Show All', 'show-all', 'Show every event and the Other Lines'), button('Hide All', 'hide-all', 'Hide every event, also the ones that appear later'));
	const otherRow = element('div', 'event other');
	const list = element('div', 'event-list');
	aside.append(asideHead, otherRow, list);
	const log = element('section', 'log');
	const viewport = element('div', 'viewport');
	viewport.tabIndex = 0;
	viewport.setAttribute('role', 'log');
	const spacer = element('div', 'spacer');
	viewport.append(spacer);
	const empty = element('div', 'empty');
	log.append(viewport, empty);
	body.append(aside, log);
	app.append(toolbar, notice, body);

	const pad = number => String(number).padStart(2, '0');
	const clock = time => {
		const date = new Date(time);
		return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${String(date.getMilliseconds()).padStart(3, '0')}`;
	};

	const currentFilter = () => ({ mode, visibility, include: search.include, exclude: search.exclude });
	let filter = currentFilter();

	function saveFilters() {
		host.postMessage({ type: 'filters', ...visibility.toJSON(), mode, order });
	}

	function refilter() {
		filter = currentFilter();
		filtered = [];
		head = 0;
		for (let index = 0; index < ring.size; index++) {
			const record = ring.at(index);
			if (core.shown(record, filter)) filtered.push(record);
		}
		listDirty = rowsDirty = true;
		schedule();
	}

	function add(records) {
		let removedAbove = 0;
		for (const record of records) {
			const evicted = ring.push(record);
			if (evicted) {
				stats.remove(evicted);
				if (head < filtered.length && filtered[head] === evicted) {
					head++;
					removedAbove++;
				}
			}
			stats.add(record);
			if (core.shown(record, filter)) filtered.push(record);
		}
		if (head > 4096 && head * 2 > filtered.length) {
			filtered = filtered.slice(head);
			head = 0;
		}
		// Keep the rows under the reader still while older ones leave the top.
		if (!stick && removedAbove) viewport.scrollTop = Math.max(0, viewport.scrollTop - removedAbove * ROW);
		listDirty ||= 'data';
		rowsDirty = true;
		schedule();
	}

	// The first index in [from, list.length) whose record has a seq of at least `seq`; the lists are in arrival order.
	function lowerBound(list, from, seq, at = index => list[index]) {
		let low = from;
		let high = typeof list.length === 'number' ? list.length : list.size;
		while (low < high) {
			const middle = (low + high) >> 1;
			if (at(middle).seq < seq) low = middle + 1;
			else high = middle;
		}
		return low;
	}

	/** An event shown already got continuation lines: its body changes what the text filter sees. */
	function applyBodies(bodies) {
		for (const { seq, body } of bodies) {
			const index = lowerBound(ring, 0, seq, at => ring.at(at));
			const record = ring.at(index);
			if (!record || record.seq !== seq || typeof body !== 'string') continue;
			record.body = body;
			const position = lowerBound(filtered, head, seq);
			const was = filtered[position] === record;
			const now = core.shown(record, filter);
			if (was && !now) filtered.splice(position, 1);
			else if (!was && now) filtered.splice(position, 0, record);
		}
		rowsDirty = true;
		schedule();
	}

	function schedule() {
		frame ||= requestAnimationFrame(render);
	}

	// New lines change the counts many times a second: the event list follows at most every LIST_MS, a click at once.
	const LIST_MS = 250;
	let listRendered = 0;
	let listTimer;
	function render() {
		frame = 0;
		if (rowsDirty) renderRows();
		rowsDirty = false;
		if (listDirty === 'data' && performance.now() - listRendered < LIST_MS) {
			listTimer ??= setTimeout(() => {
				listTimer = undefined;
				schedule();
			}, LIST_MS);
			return;
		}
		if (listDirty) renderList();
		listDirty = false;
	}

	// One row per event name, kept while the name is listed, so focus and hover survive the updates.
	const eventRows = new Map();
	function eventRow(row, name, label, count) {
		if (!row.firstChild) {
			row.dataset.name = name;
			const box = element('input');
			box.type = 'checkbox';
			box.dataset.action = 'toggle';
			box.setAttribute('aria-label', label);
			const text = element('span', 'name', label);
			text.title = label;
			row.append(box, text, element('span', 'count'), button('Only This', 'only'));
		}
		const [box, , counter] = row.children;
		box.checked = !visibility.isHidden(name);
		row.classList.toggle('off', !box.checked);
		counter.textContent = count.toLocaleString();
		return row;
	}

	const hint = element('div', 'hint', 'No events yet. Lines that match rscode.appLog.eventPatterns are listed here.');
	function renderList() {
		listRendered = performance.now();
		eventRow(otherRow, core.OTHER, 'Other Lines', stats.count(core.OTHER));
		otherRow.classList.toggle('disabled', mode === 'events');
		const rows = stats.sorted(order, visibility);
		const nodes = rows.map(({ name, count }) => {
			let row = eventRows.get(name);
			if (!row) eventRows.set(name, row = element('div', 'event'));
			return eventRow(row, name, name, count);
		});
		if (eventRows.size > nodes.length) {
			const listed = new Set(rows.map(row => row.name));
			for (const name of eventRows.keys()) if (!listed.has(name)) eventRows.delete(name);
		}
		if (!nodes.length) nodes.push(hint);
		const children = list.children;
		if (children.length !== nodes.length || nodes.some((node, index) => children[index] !== node)) list.replaceChildren(...nodes);
		allLines.setAttribute('aria-pressed', String(mode === 'all'));
		eventsOnly.setAttribute('aria-pressed', String(mode === 'events'));
		sort.value = order;
		pause.textContent = paused ? 'Resume' : 'Pause';
		pause.setAttribute('aria-pressed', String(paused));
	}

	const pool = [];
	function rowNode(index) {
		let node = pool[index];
		if (!node) {
			node = element('div', 'row');
			node.append(element('span', 'time'), element('span', 'source'), element('span', 'badge'), element('span', 'text'));
			pool[index] = node;
			spacer.append(node);
		}
		return node;
	}

	function renderRows() {
		const count = filtered.length - head;
		spacer.style.height = `${count * ROW}px`;
		const height = viewport.clientHeight || ROW * 30;
		// The scroll offset the shorter list will have: the browser clamps it only at its next layout.
		const bottom = Math.max(0, count * ROW - height);
		if (stick) viewport.scrollTop = bottom;
		const top = stick ? bottom : Math.min(viewport.scrollTop, bottom);
		const first = Math.max(0, Math.floor(top / ROW) - OVERSCAN);
		const last = Math.min(count, Math.ceil((top + height) / ROW) + OVERSCAN);
		let used = 0;
		for (let index = first; index < last; index++, used++) {
			const record = filtered[head + index];
			const node = rowNode(used);
			node.hidden = false;
			node.style.transform = `translateY(${index * ROW}px)`;
			node.classList.toggle('stderr', record.stream === 'stderr');
			const [time, source, badge, text] = node.children;
			time.textContent = clock(record.time);
			source.textContent = SOURCES[record.source] ?? record.source;
			badge.textContent = record.event ?? '';
			badge.hidden = record.event == null;
			text.textContent = record.text;
			node.classList.toggle('grouped', record.body !== undefined);
			node.title = record.body !== undefined ? `${record.text}\n${record.body}` : record.params ? `${record.event} ${record.params}` : '';
		}
		for (let index = used; index < pool.length; index++) pool[index].hidden = true;
		status.textContent = `${count.toLocaleString()} of ${ring.size.toLocaleString()} Lines${paused ? ' (Paused)' : ''}`;
		empty.hidden = count > 0;
		empty.textContent = ring.size ? 'No lines match the filters.' : document.body.dataset.mac === 'true'
			? 'Run or debug an app, or attach to a simulator log stream, to see its output here.'
			: 'Debug an app with LLDB to see its output here.';
	}

	function visibleText() {
		const lines = [];
		for (let index = head; index < filtered.length; index++) {
			const record = filtered[index];
			lines.push(`${clock(record.time)} ${record.text}`);
			if (record.body !== undefined) lines.push(record.body);
		}
		return lines.length ? lines.join('\n') + '\n' : '';
	}

	function showErrors() {
		notice.hidden = !errors.length;
		notice.textContent = '';
		if (!errors.length) return;
		const link = element('a', undefined, 'Open Settings');
		link.dataset.action = 'settings';
		link.href = '#';
		notice.append(element('span', undefined, `${errors.length === 1 ? 'An event pattern does' : `${errors.length} event patterns do`} not compile: ${errors[0]} `), link);
	}

	window.addEventListener('message', ({ data }) => {
		if (!data || typeof data !== 'object') return;
		if (data.type === 'reset') {
			ring = new core.RingBuffer(data.maxLines || 20000);
			stats.clear();
			const saved = data.filters;
			if (saved) {
				visibility = new core.Visibility(saved);
				mode = saved.mode === 'events' ? 'events' : 'all';
				order = ORDERS.some(([value]) => value === saved.order) ? saved.order : 'count';
			}
			paused = data.paused === true;
			errors = Array.isArray(data.errors) ? data.errors : [];
			showErrors();
			filter = currentFilter();
			filtered = [];
			head = 0;
			stick = true;
			listDirty = true;
			add(data.records ?? []);
			if (Array.isArray(data.bodies)) applyBodies(data.bodies);
		} else if (data.type === 'append') {
			add(data.records ?? []);
			if (Array.isArray(data.bodies)) applyBodies(data.bodies);
		}
	});

	app.addEventListener('click', event => {
		const target = event.target.closest('[data-action]');
		if (!target) return;
		const action = target.dataset.action;
		const name = target.closest('.event')?.dataset.name;
		switch (action) {
			case 'toggle':
				visibility.set(name, target.checked);
				break;
			case 'only':
				visibility.only(name);
				break;
			case 'show-all':
				visibility.showAll();
				break;
			case 'hide-all':
				visibility.hideAll();
				break;
			case 'mode-all':
			case 'mode-events':
				mode = action === 'mode-all' ? 'all' : 'events';
				break;
			case 'pause':
				paused = !paused;
				host.postMessage({ type: 'pause', paused });
				listDirty = rowsDirty = true;
				schedule();
				return;
			case 'clear':
				host.postMessage({ type: 'clear' });
				return;
			case 'copy':
				host.postMessage({ type: 'copy', text: visibleText() });
				return;
			case 'save':
				host.postMessage({ type: 'save', text: visibleText() });
				return;
			case 'settings':
				event.preventDefault();
				host.postMessage({ type: 'settings' });
				return;
			default:
				return;
		}
		saveFilters();
		refilter();
	});

	sort.addEventListener('change', () => {
		order = sort.value;
		saveFilters();
		listDirty = true;
		schedule();
	});

	input.addEventListener('input', () => {
		clearTimeout(searchTimer);
		searchTimer = setTimeout(() => {
			search = core.parseFilter(input.value);
			refilter();
		}, 150);
	});

	viewport.addEventListener('scroll', () => {
		stick = viewport.scrollTop + viewport.clientHeight >= viewport.scrollHeight - ROW;
		rowsDirty = true;
		schedule();
	}, { passive: true });
	new ResizeObserver(() => {
		rowsDirty = true;
		schedule();
	}).observe(viewport);

	render();
	host.postMessage({ type: 'ready' });
})();
