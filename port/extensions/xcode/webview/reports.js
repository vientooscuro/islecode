'use strict';
(() => {
	const host = acquireVsCodeApi();
	const app = document.getElementById('app');
	const saved = host.getState() ?? {};
	const recentLimit = 100;
	const labels = {
		running: 'Running', succeeded: 'Succeeded', failed: 'Failed', cancelled: 'Cancelled',
		delegated: 'Delegated', passed: 'Passed', skipped: 'Skipped', error: 'Error', warning: 'Warning',
	};
	const glyphs = {
		older: 'M10 3 5 8l5 5', newer: 'M6 3l5 5-5 5', toggle: 'M6 3l5 5-5 5',
		export: 'M8 10V2m-3 3 3-3 3 3M3 8v6h10V8', search: 'M10.5 10.5 14 14M12 7a5 5 0 1 1-10 0 5 5 0 0 1 10 0',
		target: 'M8 2 2 5v6l6 3 6-3V5L8 2Zm0 6L2 5m6 3 6-3M8 8v6',
		local: 'M2 3h12v8H2zM8 11v2m-3 1h6', cancel: 'M4 4h8v8H4z',
		source: 'M4 12 12 4M5 4h7v7', collapse: 'M3 2h9v10H3zM6 14h8V5M5 7h5',
		expand: 'M3 2h9v10H3zM6 14h8V5M5 7h5m-2.5-2.5v5',
		plan: 'M6 1.5h4v4H6zM8 5.5V8M4 10v-2h8v2M2 10h4v4H2zM10 10h4v4h-4z',
		folder: 'M1.5 3.5h5l1.5 2h6.5v7h-13zM1.5 7h13',
		file: 'M3 1.5h6l4 4v9H3zM9 1.5v4h4M5.5 8.5h5m-5 3h3',
		compile: 'M5 4.5 1.5 8 5 11.5M11 4.5 14.5 8 11 11.5M9.5 2.5l-3 11',
		module: 'M2 2h5v5H2zM10 2h4v5h-4zM2 10h5v4H2zM10 10h4v4h-4z',
		package: 'M1.5 3h13v3h-13zM3 6v7.5h10V6M6.5 9h3',
		link: 'm6 10 4-4M4 7 2.5 8.5a3.5 3.5 0 0 0 5 5L9 12M7 4l1.5-1.5a3.5 3.5 0 1 1 5 5L12 9',
		sign: 'M3 7h10v7H3zM5 7V5a3 3 0 0 1 6 0v2M8 10v1.5',
		assets: 'M1.5 2.5h13v11h-13zM2 12l4-4 2.5 2.5 2.5-3 3 3.5M5 5.5h.5',
		script: 'M1.5 2.5h13v11h-13zM4 5.5 6.5 8 4 10.5M8.5 10.5H12',
		copy: 'M6 6h8v8H6zM3.5 10H2V2h8v1.5',
		test: 'M5.5 2h5M7 2v5l-4 6.5h10L9 7V2M5 10h6',
		timer: 'M14 8a6 6 0 1 1-12 0 6 6 0 0 1 12 0ZM8 4.5V8l2.5 1.5',
		error: 'M15.25 8a7.25 7.25 0 1 1-14.5 0 7.25 7.25 0 0 1 14.5 0Z',
		warning: 'M6.9 2.2a1.25 1.25 0 0 1 2.2 0l6 10.4a1.2 1.2 0 0 1-1.1 1.8H2a1.2 1.2 0 0 1-1.1-1.8Z',
	};
	function node(tag, className, value = '', role) {
		const el = document.createElement(tag);
		el.className = className;
		el.textContent = value;
		if (role) el.setAttribute('role', role);
		return el;
	}
	function icon(name) {
		const ns = 'http://www.w3.org/2000/svg';
		const svg = document.createElementNS(ns, 'svg');
		svg.setAttribute('viewBox', '0 0 16 16');
		svg.setAttribute('aria-hidden', 'true');
		svg.setAttribute('class', 'icon ' + name);
		const path = document.createElementNS(ns, 'path');
		path.setAttribute('d', glyphs[name]);
		svg.append(path);
		return svg;
	}
	function symbol(status, kind) {
		if (!status) return icon(kind ?? 'plan');
		if (status === 'error' || status === 'failed' || status === 'warning') {
			const warning = status === 'warning';
			const mark = icon(warning ? 'warning' : 'error');
			const center = document.createElementNS('http://www.w3.org/2000/svg', 'path');
			center.setAttribute('d', warning ? 'M8 6v3.2M8 11.6v.15' : 'M5.6 5.6l4.8 4.8m0-4.8-4.8 4.8');
			mark.append(center);
			mark.removeAttribute('aria-hidden');
			mark.setAttribute('role', 'img');
			mark.setAttribute('aria-label', labels[status]);
			return mark;
		}
		const mark = node('span', 'symbol ' + status,
			({ succeeded: '✓', passed: '✓', cancelled: '–', skipped: '–', delegated: '↗' })[status]);
		mark.setAttribute('aria-label', labels[status]);
		return mark;
	}
	function button(name, hint, click, title = '') {
		const control = node('button', 'quiet ' + name);
		control.title = hint;
		control.setAttribute('aria-label', hint);
		control.append(icon(name));
		if (title) control.append(node('span', '', title));
		control.onclick = click;
		return control;
	}
	function segment(title, choices, initial) {
		const group = node('div', 'segment', '', 'radiogroup');
		group.setAttribute('aria-label', title);
		const buttons = choices.map((choice, i) => {
			const control = node('button', '', choice, 'radio');
			control.onclick = () => { select(i); refresh(); };
			group.append(control);
			return control;
		});
		function select(i) {
			buttons.forEach((control, n) => {
				control.tabIndex = i === n ? 0 : -1;
				control.setAttribute('aria-checked', String(i === n));
			});
		}
		group.onkeydown = event => {
			const delta = { ArrowLeft: -1, ArrowRight: 1, ArrowDown: 1, ArrowUp: -1 }[event.key];
			if (!delta) return;
			event.preventDefault();
			const control = buttons[(buttons.indexOf(event.target) + delta + choices.length) % choices.length];
			control.click();
			control.focus();
		};
		select(buttons[initial] ? initial : 0);
		return { group, select, get value() { return buttons.findIndex(control => control.tabIndex === 0); } };
	}
	const post = (type, extra) => report && host.postMessage({ type, id: report.id, ...extra });
	const header = node('header', '');
	const trail = node('nav', 'trail');
	trail.setAttribute('aria-label', 'Build Report History');
	const older = button('older', 'Previous Report', () => post('older'));
	const newer = button('newer', 'Next Report', () => post('newer'));
	const crumbs = node('div', 'crumbs');
	const cancel = button('cancel', 'Cancel This Build', () => post('cancel'), 'Cancel');
	const save = button('export', 'Export Build Report', () => post('export'), 'Export');
	trail.append(older, newer, crumbs, cancel, save);
	const toolbar = node('div', 'tools');
	const scope = segment('Messages to Show', ['All', 'Recent'], saved.scope);
	scope.group.lastChild.title = `Last ${recentLimit} Messages`;
	const severity = segment('Severity', ['All Messages', 'All Issues', 'Errors Only'], saved.severity);
	const search = node('label', 'search');
	const input = node('input', '');
	input.type = 'search';
	input.placeholder = 'Filter';
	input.maxLength = 120;
	input.setAttribute('aria-label', 'Filter Build Report');
	input.oninput = () => {
		post('filter', { value: input.value });
		refresh();
	};
	search.append(icon('search'), input);
	const fold = button('collapse', 'Collapse All Targets', () => {
		const close = groups.some(g => g.header && !g.body.hidden);
		for (const group of groups) if (group.header) collapse(group, close);
		select(tree.querySelector('[role="treeitem"]'));
		updateFold();
	});
	toolbar.append(scope.group, severity.group, search, fold);
	header.append(trail, toolbar);
	const viewport = node('main', 'viewport');
	const tree = node('div', 'tree', '', 'tree');
	tree.setAttribute('aria-label', 'Build Targets and Messages');
	tree.tabIndex = 0;
	const empty = node('div', 'empty', '', 'status');
	viewport.append(tree, empty);
	const footer = node('footer', '');
	const status = node('strong', 'status', '', 'status');
	const totals = node('span', 'totals');
	const count = node('span', 'count');
	const duration = node('time', 'elapsed');
	footer.append(status, totals, count, duration);
	app.append(header, viewport, footer);

	let report, selected, clock, shown = 0, errors = 0, warnings = 0, frame;
	let groups = [], rows = [], collapsed = new Set();
	const seconds = n => n < 60 ? `${Number(n.toFixed(3))} s` : `${Math.floor(n / 60)}m ${Math.floor(n % 60)}s`;
	function saveState() {
		if (frame || !report) return;
		frame = requestAnimationFrame(() => {
			frame = undefined;
			host.setState({ id: report.id, top: viewport.scrollTop, selected: selected?.id,
				collapsed: [...collapsed], scope: scope.value, severity: severity.value });
		});
	}
	viewport.onscroll = saveState;

	function select(item, scroll = true) {
		selected?.removeAttribute('aria-selected');
		selected = item;
		if (item) {
			item.setAttribute('aria-selected', 'true');
			tree.setAttribute('aria-activedescendant', item.id);
			if (scroll) item.scrollIntoView({ block: 'nearest' });
		} else tree.removeAttribute('aria-activedescendant');
		saveState();
	}
	function collapse(group, close) {
		if (close) collapsed.add(group.index);
		else collapsed.delete(group.index);
		group.header.setAttribute('aria-expanded', String(!close));
		group.body.hidden = close;
	}
	function activate(item) {
		if (!item) return;
		select(item);
		if (item.dataset.group !== undefined) {
			const group = groups[item.dataset.group];
			collapse(group, !group.body.hidden);
			updateFold();
		} else if (item.dataset.source) post('source', { row: Number(item.dataset.source) });
	}

	tree.onclick = event => {
		if (window.getSelection()?.isCollapsed === false) return;
		tree.focus({ preventScroll: true });
		activate(event.target.closest('[role="treeitem"]'));
	};
	tree.onkeydown = event => {
		if (!selected || event.altKey || event.metaKey || event.ctrlKey) return;
		const { key } = event;
		if (!['Enter', ' ', 'Home', 'End', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(key)) return;
		event.preventDefault();
		if (key === 'Enter' || key === ' ') return activate(selected);
		const parent = selected.dataset.group === undefined ? selected.parentElement.previousElementSibling : undefined;
		if (key === 'ArrowLeft') {
			if (parent) return select(parent);
			if (selected.getAttribute('aria-expanded') === 'true') activate(selected);
			return;
		}
		if (key === 'ArrowRight') {
			if (!parent && selected.getAttribute('aria-expanded') === 'false') activate(selected);
			else if (!parent) select(selected.nextElementSibling.firstElementChild);
			return;
		}
		const last = body => body?.hidden ? body.previousElementSibling : body?.lastElementChild;
		if (key === 'Home') return select(tree.firstElementChild);
		if (key === 'End') return select(last(tree.lastElementChild));
		if (key === 'ArrowUp') return select(parent ? selected.previousElementSibling ?? parent : last(selected.previousElementSibling) ?? selected);
		const body = parent ? selected.parentElement : selected.nextElementSibling;
		const next = parent ? selected.nextElementSibling : !body.hidden && body.firstElementChild;
		select(next || body.nextElementSibling || selected);
	};
	window.addEventListener('keydown', event => {
		if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'f') {
			event.preventDefault();
			input.focus();
			input.select();
		} else if (event.key === 'Escape' && event.target === input) {
			event.preventDefault();
			input.value = '';
			input.oninput();
			tree.focus();
		}
	});

	function addGroup(group) {
		const header = group.header = node('div', 'heading', '', 'treeitem');
		const body = group.body = node('div', 'steps', '', 'group');
		header.id = 'target-' + group.index;
		header.dataset.group = group.index;
		header.setAttribute('aria-level', '1');
		body.setAttribute('aria-labelledby', header.id);
		const name = group.target ? `Build Target ${group.target}` : report.action;
		const project = group.project === group.target ? '' : group.project;
		const context = [project, group.attempt > 1 ? `Attempt ${group.attempt}` : ''].filter(Boolean).join(' · ');
		group.summary = node('span', 'summary');
		header.append(icon('toggle'), icon('target'), node('strong', 'name', name), node('span', 'context', context), group.summary);
		collapse(group, collapsed.has(group.index));
		tree.append(header, body);
	}

	function addRow(row, query) {
		const group = groups[row.group];
		const level = row.status === 'failed' ? 'error' : row.severity;
		if (severity.value === 1 && !level || severity.value === 2 && level !== 'error') return;
		if (query && ![row.text, row.location, row.severity, group.target, group.project].some(value => value?.toLowerCase().includes(query))) return;
		if (!group.header) addGroup(group);
		const item = node('div', 'line ' + (row.severity ?? row.status ?? ''), '', 'treeitem');
		item.id = 'row-' + row.id;
		item.setAttribute('aria-level', '2');
		const label = node('span', 'message', row.text);
		const at = query ? row.text.toLowerCase().indexOf(query) : -1;
		if (at !== -1) label.replaceChildren(row.text.slice(0, at), node('mark', '', row.text.slice(at, at + query.length)), row.text.slice(at + query.length));
		else if (row.detailAt) label.replaceChildren(row.text.slice(0, row.detailAt), node('strong', 'detail', row.text.slice(row.detailAt)));
		item.append(symbol(row.severity ?? row.status, row.kind), label);
		if (row.location) {
			item.dataset.source = row.id;
			item.title = 'Go to ' + row.location;
			item.append(node('span', 'location', row.location), icon('source'));
		}
		if (row.seconds != null) item.append(node('time', '', seconds(row.seconds)));
		group.body.append(item);
		shown++;
		if (row.severity === 'error' || row.status === 'failed') group.errors++;
		if (row.severity === 'warning') group.warnings++;
	}

	function updateFold() {
		const close = groups.some(g => g.header && !g.body.hidden);
		fold.title = close ? 'Collapse All Targets' : 'Expand All Targets';
		fold.setAttribute('aria-label', fold.title);
		fold.replaceChildren(icon(close ? 'collapse' : 'expand'));
		fold.disabled = !shown;
	}

	const messages = n => `${n} Message${n === 1 ? '' : 's'}`;
	function render(start, target, top) {
		const query = input.value.trim().toLowerCase();
		if (scope.value === 1) start = 0;
		if (start === 0) {
			tree.replaceChildren();
			for (const group of groups) {
				group.header = group.body = group.summary = undefined;
				group.errors = group.warnings = 0;
			}
			shown = 0;
			if (scope.value === 1) start = Math.max(0, rows.length - recentLimit);
		}
		for (let i = start; i < rows.length; i++) addRow(rows[i], query);
		for (const group of groups) {
			if (!group.header) continue;
			group.summary.replaceChildren();
			if (group.errors) group.summary.append(symbol('error'), String(group.errors));
			if (group.warnings) group.summary.append(symbol('warning'), String(group.warnings));
			group.summary.append(node('span', '', messages(group.body.childElementCount)));
		}
		updateFold();
		empty.hidden = Boolean(shown);
		tree.hidden = !shown;
		if (!shown) empty.textContent = rows.length ? 'No messages match these filters.'
			: report.status === 'running' ? 'Waiting for build steps…'
			: report.delegated ? 'SweetPad provided no build messages.' : 'No build steps were reported.';
		count.textContent = (report.truncated ? 'Report Limit Reached · ' : '') + (shown === rows.length ? messages(shown) : `${shown} of ${messages(rows.length)}`);
		const item = target && document.getElementById(target);
		select(item && !item.parentElement.hidden ? item : tree.firstElementChild, false);
		viewport.scrollTop = top;
	}

	function refresh() {
		if (report) render(0, selected?.id, 0);
	}
	function tick() {
		duration.textContent = seconds(Math.max(0, ((report.finished ?? Date.now()) - report.started) / 1000));
	}
	function summary() {
		const title = report.cancelling && report.status === 'running' ? 'Cancelling…' : labels[report.status];
		const signature = `${report.id} ${title}`;
		if (status.dataset.signature !== signature) {
			clearInterval(clock);
			tick();
			if (report.status === 'running') clock = setInterval(tick, 1000);
			status.dataset.signature = signature;
			status.replaceChildren(symbol(report.status), `${report.action} ${title}`);
		}
		totals.replaceChildren();
		if (errors) totals.append(symbol('error'), `${errors} Error${errors === 1 ? '' : 's'}`);
		if (warnings) totals.append(symbol('warning'), `${warnings} Warning${warnings === 1 ? '' : 's'}`);
		cancel.hidden = !report.cancellable;
	}

	window.addEventListener('message', ({ data }) => {
		if (data?.type !== 'state') return;
		const same = report?.id === data.report.id;
		const restore = !report && saved.id === data.report.id;
		const target = same ? selected?.id : restore ? saved.selected : undefined;
		const tail = same && report.status === 'running' && viewport.scrollTop + viewport.clientHeight >= viewport.scrollHeight - 4;
		const top = same ? viewport.scrollTop : restore ? saved.top : 0;
		if (data.offset && (!same || data.offset !== rows.length)) return host.postMessage({ type: 'ready' });
		if (!report && typeof data.filter === 'string') input.value = data.filter;
		report = data.report;
		older.disabled = !data.older;
		newer.disabled = !data.newer;
		if (!same) {
			collapsed = new Set(restore ? saved.collapsed : []);
			const time = new Date(report.started).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'medium' });
			const scheme = report.scheme === report.project ? '' : report.scheme;
			const trail = { local: 'Local', project: report.project, scheme, action: report.action,
				configuration: report.configuration, destination: report.destination, time };
			crumbs.replaceChildren(icon('local'));
			crumbs.title = Object.values(trail).filter(Boolean).join(' › ');
			for (const [kind, label] of Object.entries(trail)) {
				if (!label) continue;
				const crumb = node('span', 'crumb ' + kind);
				if (kind !== 'local') crumb.append(icon('newer'));
				crumb.append(node('bdi', '', label));
				crumbs.append(crumb);
			}
		}
		if (!data.offset) {
			if (same && rows.length && rows[0].id !== data.rows[0]?.id) collapsed.clear();
			rows = [];
			groups = [];
			errors = warnings = 0;
		}
		for (const group of data.groups) groups.push({ ...group, index: groups.length, errors: 0, warnings: 0 });
		for (const row of data.rows) {
			if (groups[row.group].attempt !== groups[rows.at(-1)?.group]?.attempt) errors = warnings = 0;
			rows.push(row);
			if (row.severity === 'error') errors++;
			if (row.severity === 'warning') warnings++;
		}
		if (data.reveal) {
			scope.select(0);
			severity.select(0);
			input.value = '';
			collapsed.delete(rows.find(row => row.id === data.reveal)?.group);
		}
		if (!data.offset || data.rows.length || data.reveal) render(data.offset, target, top);
		summary();
		if (data.reveal) {
			tree.focus({ preventScroll: true });
			select(document.getElementById('row-' + data.reveal));
		} else if (tail) viewport.scrollTop = viewport.scrollHeight;
	});
	host.postMessage({ type: 'ready' });
})();
