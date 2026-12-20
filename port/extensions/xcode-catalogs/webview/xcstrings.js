// The String Catalog page. File content only ever goes through textContent or value, never into markup.
(function () {
	const vscode = acquireVsCodeApi();
	const { rowState, progressOf, filterRows } = window.XcModel;
	const ROW = 32;
	const OVERSCAN = 8;
	const STATES = [['all', 'All States'], ['new', 'New'], ['needs_review', 'Needs Review'], ['translated', 'Translated'], ['stale', 'Stale'], ['dont_translate', 'Do Not Translate']];
	const STATE_LABEL = { new: 'New', needs_review: 'Needs Review', translated: 'Translated', stale: 'Stale', dont_translate: 'Do Not Translate' };
	const PLURAL = ['zero', 'one', 'two', 'few', 'many', 'other'];
	const EXTRACTION = ['manual', 'stale', 'migrated', 'extracted_with_value'];

	const saved = vscode.getState() ?? {};
	const view = { source: 'en', languages: [], rows: new Map(), keys: [], shown: [], filter: { text: saved.text ?? '', state: saved.state ?? 'all' }, hidden: new Set(saved.hidden ?? []), selected: undefined, error: undefined, loaded: false };
	const els = {};
	const pool = new Map();

	function h(tag, props = {}, ...children) {
		const el = document.createElement(tag);
		for (const [name, value] of Object.entries(props)) {
			if (name === 'class') el.className = value;
			else if (name.startsWith('on')) el.addEventListener(name.slice(2), value);
			else if (name === 'text') el.textContent = value;
			else if (value === true) el.setAttribute(name, '');
			else if (value !== false && value !== undefined) el.setAttribute(name, String(value));
		}
		for (const child of children) el.append(child);
		return el;
	}
	const send = message => vscode.postMessage(message);
	const persist = () => vscode.setState({ text: view.filter.text, state: view.filter.state, hidden: [...view.hidden] });
	const shownLanguages = () => view.languages.filter(lang => !view.hidden.has(lang));
	const columns = () => `minmax(220px, 1.2fr) minmax(140px, 0.8fr) 130px ${shownLanguages().map(() => 'minmax(180px, 1fr)').join(' ')}`;

	function build() {
		document.body.textContent = '';
		els.error = h('div', { class: 'error', role: 'alert', hidden: true });
		els.text = h('input', { type: 'search', 'aria-label': 'Filter Keys and Values', placeholder: 'Filter Keys and Values', value: view.filter.text, oninput: () => { view.filter.text = els.text.value; persist(); refilter(); } });
		els.state = h('select', { 'aria-label': 'Filter by State', onchange: () => { view.filter.state = els.state.value; persist(); refilter(); } }, ...STATES.map(([value, label]) => h('option', { value, text: label, selected: value === view.filter.state })));
		els.langs = h('details', { class: 'menu' }, h('summary', { text: 'Languages' }), (els.langList = h('div', { class: 'menu-list', role: 'group', 'aria-label': 'Visible Languages' })));
		els.newKey = h('input', { type: 'text', 'aria-label': 'New Key', placeholder: 'New Key', onkeydown: event => { if (event.key === 'Enter') addKey(); } });
		els.newLang = h('input', { type: 'text', 'aria-label': 'New Language Code', placeholder: 'Language (de, pt-BR)', size: 12, onkeydown: event => { if (event.key === 'Enter') addLanguage(); } });
		const toolbar = h('div', { class: 'toolbar', role: 'toolbar', 'aria-label': 'String Catalog' },
			els.text, els.state, els.langs,
			h('span', { class: 'group' }, els.newKey, h('button', { text: 'Add Key', onclick: addKey })),
			h('span', { class: 'group' }, els.newLang, h('button', { text: 'Add Language', onclick: addLanguage })),
			h('button', { class: 'secondary', text: 'Open as Text', onclick: () => send({ type: 'openText' }) }),
			(els.count = h('span', { class: 'count', 'aria-live': 'polite' })));
		els.header = h('div', { class: 'row head', role: 'row' });
		els.spacer = h('div', { class: 'spacer' });
		els.body = h('div', { class: 'body', role: 'rowgroup' });
		els.scroller = h('div', { class: 'scroller', role: 'grid', 'aria-label': 'Strings', 'aria-rowcount': 0, tabindex: -1, onscroll: schedule, onkeydown: gridKey }, els.header, els.spacer);
		els.spacer.append(els.body);
		els.detail = h('section', { class: 'detail', 'aria-label': 'Selected String', hidden: true });
		document.body.append(toolbar, els.error, els.scroller, els.detail);
		new ResizeObserver(schedule).observe(els.scroller);
	}

	function addKey() {
		const key = els.newKey.value;
		if (key) { send({ type: 'addKey', key }); els.newKey.value = ''; view.pendingSelect = key; }
	}
	function addLanguage() {
		const lang = els.newLang.value.trim();
		if (lang) { send({ type: 'addLanguage', lang }); els.newLang.value = ''; }
	}

	function renderHeader() {
		els.header.textContent = '';
		els.header.style.gridTemplateColumns = columns();
		els.header.append(h('div', { class: 'cell', role: 'columnheader', text: 'Key' }), h('div', { class: 'cell', role: 'columnheader', text: 'Comment' }), h('div', { class: 'cell', role: 'columnheader', text: 'State' }));
		for (const lang of shownLanguages()) {
			const { done, total } = progressOf([...view.rows.values()], lang, view.source);
			const percent = total ? Math.round((done / total) * 100) : 100;
			const bar = h('div', { class: 'bar', role: 'progressbar', 'aria-label': `${lang} translated`, 'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-valuenow': percent });
			bar.append(h('div', { class: 'fill' }));
			bar.firstChild.style.width = `${percent}%`;
			els.header.append(h('div', { class: 'cell', role: 'columnheader', title: `${done} of ${total} translated` }, h('span', { text: lang === view.source ? `${lang} (Source)` : lang }), h('span', { class: 'pct', text: ` ${percent}%` }), bar));
		}
		els.langList.textContent = '';
		for (const lang of view.languages) {
			els.langList.append(h('label', {}, h('input', { type: 'checkbox', checked: !view.hidden.has(lang), onchange: event => { if (event.target.checked) view.hidden.delete(lang); else view.hidden.add(lang); persist(); renderHeader(); resetRows(); } }), h('span', { text: ` ${lang}` })));
		}
	}

	function refilter() {
		const all = [...view.rows.values()];
		const byKey = new Map(all.map(row => [row.k, row]));
		const list = filterRows(view.keys.map(key => byKey.get(key)).filter(Boolean), view.filter, view.languages, view.source);
		view.shown = list;
		els.spacer.style.height = `${list.length * ROW}px`;
		els.scroller.setAttribute('aria-rowcount', String(list.length + 1));
		els.count.textContent = `${list.length} of ${view.rows.size} Keys`;
		resetRows();
	}

	function resetRows() {
		for (const el of pool.values()) el.remove();
		pool.clear();
		els.header.style.gridTemplateColumns = columns();
		schedule();
	}

	let frame = 0;
	function schedule() {
		if (!frame) frame = requestAnimationFrame(() => { frame = 0; paint(); });
	}

	function cellText(row, lang) {
		const units = row.l[lang]?.u ?? [];
		if (!units.length) return { text: lang === view.source ? row.k : '', state: lang === view.source ? 'translated' : 'missing', plain: true };
		if (units.length === 1 && !units[0].p.length) return { text: units[0].v, state: units[0].s, plain: !row.l[lang].sub };
		return { text: `${units.length} Variations: ${units[0].v}`, state: units.some(unit => unit.s === 'new') ? 'new' : units.some(unit => unit.s === 'needs_review') ? 'needs_review' : 'translated', plain: false };
	}

	function makeRow(row, index) {
		const state = rowState(row, view.languages, view.source);
		const el = h('div', { class: `row${view.selected === row.k ? ' selected' : ''}`, role: 'row', 'aria-rowindex': index + 2, 'aria-selected': view.selected === row.k, tabindex: view.selected === row.k ? 0 : -1, 'data-key': row.k, onclick: () => select(row.k) });
		el.style.gridTemplateColumns = columns();
		el.style.transform = `translateY(${index * ROW}px)`;
		el.append(h('div', { class: 'cell key', role: 'gridcell', title: row.k, text: row.k }), h('div', { class: 'cell dim', role: 'gridcell', title: row.c ?? '', text: row.c ?? '' }), h('div', { class: `cell st ${state}`, role: 'gridcell' }, h('span', { class: 'dot', 'aria-hidden': 'true' }), h('span', { text: STATE_LABEL[state] })));
		for (const lang of shownLanguages()) {
			const { text, state: cellState, plain } = cellText(row, lang);
			const cell = h('div', { class: `cell val ${cellState}`, role: 'gridcell', title: text, 'aria-label': `${lang}: ${text || 'Empty'}, ${cellState.replace('_', ' ')}`, text });
			if (plain) cell.addEventListener('dblclick', () => editInline(cell, row, lang));
			el.append(cell);
		}
		return el;
	}

	function paint() {
		const top = els.scroller.scrollTop - ROW;
		const first = Math.max(0, Math.floor(top / ROW) - OVERSCAN);
		const last = Math.min(view.shown.length, Math.ceil((top + els.scroller.clientHeight) / ROW) + OVERSCAN);
		for (const [index, el] of pool) {
			if (index < first || index >= last) { el.remove(); pool.delete(index); }
		}
		const fragment = document.createDocumentFragment();
		for (let index = first; index < last; index++) {
			if (!pool.has(index)) {
				const el = makeRow(view.shown[index], index);
				pool.set(index, el);
				fragment.append(el);
			}
		}
		els.body.append(fragment);
	}

	function editInline(cell, row, lang) {
		const unit = row.l[lang]?.u?.[0];
		const input = h('textarea', { class: 'inline', rows: 1, 'aria-label': `Edit ${lang} Value`, spellcheck: 'false' });
		input.value = unit ? unit.v : '';
		const done = commit => {
			if (!input.isConnected) return;
			const value = input.value;
			input.remove();
			cell.hidden = false;
			if (commit && value !== (unit?.v ?? '')) send({ type: 'setValue', key: row.k, lang, path: [], value });
		};
		input.addEventListener('keydown', event => {
			if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); done(true); }
			else if (event.key === 'Escape') { event.stopPropagation(); done(false); }
		});
		input.addEventListener('blur', () => done(true));
		cell.hidden = true;
		cell.after(input);
		input.focus();
	}

	function select(key) {
		view.selected = key;
		for (const el of pool.values()) {
			const on = el.dataset.key === key;
			el.classList.toggle('selected', on);
			el.setAttribute('aria-selected', String(on));
			el.tabIndex = on ? 0 : -1;
		}
		renderDetail();
	}

	function gridKey(event) {
		if (event.target.closest('textarea, input, select, button')) return;
		const index = view.shown.findIndex(row => row.k === view.selected);
		const move = { ArrowDown: 1, ArrowUp: -1, PageDown: 10, PageUp: -10, Home: -1e9, End: 1e9 }[event.key];
		if (move !== undefined) {
			event.preventDefault();
			const next = Math.min(view.shown.length - 1, Math.max(0, (index < 0 ? 0 : index) + move));
			if (view.shown[next]) {
				select(view.shown[next].k);
				const top = next * ROW;
				if (top < els.scroller.scrollTop) els.scroller.scrollTop = top;
				else if (top + 2 * ROW > els.scroller.scrollTop + els.scroller.clientHeight) els.scroller.scrollTop = top + 2 * ROW - els.scroller.clientHeight;
				paint();
				pool.get(next)?.focus();
			}
		} else if (event.key === 'Enter' && view.selected !== undefined) {
			event.preventDefault();
			els.detail.querySelector('textarea, input, select')?.focus();
		}
	}

	function stateSelect(row, lang, unit) {
		return h('select', { 'aria-label': `${lang} State`, onchange: event => send({ type: 'setState', key: row.k, lang, path: unit.p, state: event.target.value }) },
			...[['new', 'New'], ['translated', 'Translated'], ['needs_review', 'Needs Review']].map(([value, label]) => h('option', { value, text: label, selected: value === unit.s })));
	}

	function unitEditor(row, lang, unit) {
		const label = unit.p.length ? unit.p.join(' / ') : 'Value';
		const area = h('textarea', { rows: Math.min(6, Math.max(1, unit.v.split('\n').length)), 'aria-label': `${lang} ${label}`, spellcheck: 'false', onchange: event => send({ type: 'setValue', key: row.k, lang, path: unit.p, value: event.target.value }) });
		area.value = unit.v;
		return h('div', { class: 'unit' }, h('label', { class: 'unit-label', text: label }), area, stateSelect(row, lang, unit));
	}

	function renderDetail() {
		const row = view.rows.get(view.selected);
		const focusedId = document.activeElement?.closest?.('.detail') ? document.activeElement.getAttribute('aria-label') : undefined;
		els.detail.textContent = '';
		els.detail.hidden = !row;
		if (!row) return;
		const comment = h('textarea', { rows: 2, 'aria-label': 'Comment', onchange: event => send({ type: 'setComment', key: row.k, comment: event.target.value }) });
		comment.value = row.c ?? '';
		const extraction = h('select', { 'aria-label': 'Extraction State', onchange: event => send({ type: 'setExtraction', key: row.k, value: event.target.value }) },
			...[...new Set([...(row.x && !EXTRACTION.includes(row.x) ? [row.x] : []), ...EXTRACTION])].map(value => h('option', { value, text: value, selected: value === (row.x ?? 'manual') })));
		const top = h('div', { class: 'detail-head' },
			h('strong', { class: 'detail-key', text: row.k }),
			h('label', {}, h('input', { type: 'checkbox', checked: !row.nt, 'aria-label': 'Should Translate', onchange: event => send({ type: 'setShouldTranslate', key: row.k, value: event.target.checked }) }), h('span', { text: ' Translate' })),
			h('label', {}, h('span', { text: 'Extraction ' }), extraction),
			deleteButton(row));
		els.detail.append(top, h('label', { class: 'field' }, h('span', { text: 'Comment' }), comment));
		const grid = h('div', { class: 'langs' });
		for (const lang of shownLanguages()) {
			const cell = row.l[lang];
			const box = h('div', { class: 'lang', role: 'group', 'aria-label': lang }, h('h3', { text: lang === view.source ? `${lang} (Source)` : lang }));
			if (!cell || !cell.u.length) {
				box.append(h('p', { class: 'dim', text: lang === view.source ? 'Uses the key as its value.' : 'Not translated.' }), h('button', { class: 'secondary', text: 'Add Translation', onclick: () => send({ type: 'setValue', key: row.k, lang, path: [], value: '' }) }));
			} else {
				cell.u.forEach(unit => box.append(unitEditor(row, lang, unit)));
				if (cell.u.length === 1 && !cell.u[0].p.length && !cell.sub) box.append(h('button', { class: 'secondary', text: 'Vary by Plural', onclick: () => send({ type: 'addPlural', key: row.k, lang }) }));
				const kinds = new Map();
				for (const unit of cell.u) {
					const kind = unit.p.slice(0, -1);
					if (kind.at(-1) === 'plural') kinds.set(kind.join('/'), { kind, used: [...(kinds.get(kind.join('/'))?.used ?? []), unit.p.at(-1)] });
				}
				for (const { kind, used } of kinds.values()) {
					const free = PLURAL.filter(name => !used.includes(name));
					if (!free.length) continue;
					const select = h('select', { 'aria-label': `Add Plural Case to ${lang}` }, ...free.map(name => h('option', { value: name, text: name })));
					box.append(h('div', { class: 'add-case' }, select, h('button', { class: 'secondary', text: 'Add Plural Case', onclick: () => send({ type: 'addCase', key: row.k, lang, path: kind, name: select.value }) })));
				}
				if (cell.sub) box.append(h('p', { class: 'dim', text: 'Has substitutions or other content, kept as it is (read only).' }));
			}
			grid.append(box);
		}
		els.detail.append(grid);
		if (row.extra) els.detail.append(h('details', { class: 'extra' }, h('summary', { text: 'Other Fields (Read Only)' }), h('pre', { text: row.extra })));
		if (focusedId) els.detail.querySelector(`[aria-label="${CSS.escape(focusedId)}"]`)?.focus();
	}

	function deleteButton(row) {
		const button = h('button', { class: 'danger', text: 'Delete Key' });
		button.addEventListener('click', () => {
			if (button.dataset.armed) { send({ type: 'deleteKey', key: row.k }); return; }
			button.dataset.armed = '1';
			button.textContent = 'Confirm Delete';
			setTimeout(() => { if (button.isConnected) { delete button.dataset.armed; button.textContent = 'Delete Key'; } }, 3000);
		});
		return button;
	}

	function showError(message) {
		view.error = message;
		els.error.hidden = !message;
		els.error.textContent = message ? `This file cannot be shown: ${message}. It was left as it is. Use Open as Text to fix it.` : '';
		els.scroller.hidden = Boolean(message);
	}

	function applyRows(rows) {
		for (const row of rows) {
			view.rows.set(row.k, row);
			const stale = [...pool].find(([, el]) => el.dataset.key === row.k);
			if (stale) { stale[1].remove(); pool.delete(stale[0]); }
		}
	}

	window.addEventListener('message', ({ data }) => {
		if (!data || typeof data !== 'object') return;
		if (data.type === 'error') {
			showError(data.message);
			els.detail.hidden = true;
		} else if (data.type === 'init') {
			showError(undefined);
			view.source = data.source;
			view.languages = data.languages;
			view.rows = new Map();
			view.keys = [];
			view.loaded = true;
			renderHeader();
		} else if (data.type === 'rows') {
			applyRows(data.rows);
			view.keys.push(...data.rows.map(row => row.k));
			renderHeader();
			refilter();
		} else if (data.type === 'patch') {
			view.source = data.source;
			view.languages = data.languages;
			for (const key of data.remove) { view.rows.delete(key); if (view.selected === key) view.selected = undefined; }
			applyRows(data.rows);
			if (data.order) view.keys = data.order;
			if (view.pendingSelect && view.rows.has(view.pendingSelect)) { view.selected = view.pendingSelect; view.pendingSelect = undefined; }
			renderHeader();
			refilter();
			renderDetail();
		}
	});

	build();
	renderHeader();
	vscode.postMessage({ type: 'ready' });
})();
