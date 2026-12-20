// Shared by the pages of the Core Data editor: element helper, state, message sending and a virtual list.
// File content only ever goes through textContent or value, never into markup.
(function () {
	const vscode = acquireVsCodeApi();
	const CD = (window.CD = { vscode });

	CD.state = { schema: undefined, meta: undefined, order: [], entities: new Map(), selected: undefined, view: 'table', versions: undefined, diagnostics: [], error: undefined };
	CD.listeners = [];
	CD.on = fn => CD.listeners.push(fn);
	CD.changed = what => CD.listeners.forEach(fn => fn(what));

	CD.h = function h(tag, props = {}, ...children) {
		const el = document.createElement(tag);
		for (const [name, value] of Object.entries(props)) {
			if (name === 'class') el.className = value;
			else if (name.startsWith('on')) el.addEventListener(name.slice(2), value);
			else if (name === 'text') el.textContent = value;
			else if (value === true) el.setAttribute(name, '');
			else if (value !== false && value !== undefined) el.setAttribute(name, String(value));
		}
		for (const child of children) if (child !== undefined && child !== null) el.append(child);
		return el;
	};
	CD.svg = function svg(tag, props = {}, ...children) {
		const el = document.createElementNS('http://www.w3.org/2000/svg', tag);
		for (const [name, value] of Object.entries(props)) {
			if (name.startsWith('on')) el.addEventListener(name.slice(2), value);
			else if (name === 'text') el.textContent = value;
			else if (value !== false && value !== undefined) el.setAttribute(name, String(value));
		}
		for (const child of children) if (child) el.append(child);
		return el;
	};
	CD.send = message => vscode.postMessage(message);

	// The entities of a model arrive in chunks after `init`: nothing draws before all are in.
	CD.loaded = () => Boolean(CD.state.meta) && CD.state.entities.size === CD.state.order.length;
	CD.entity = name => CD.state.entities.get(name);
	CD.classOf = represented => (represented ?? '').slice((represented ?? '').indexOf('.') + 1);
	CD.moduleOf = represented => {
		const dot = (represented ?? '').indexOf('.');
		return dot === -1 ? '' : dot === 0 ? '.' : represented.slice(0, dot);
	};

	/** The field list of a kind, and a field's value as the page shows it (the same rules as lib/schema.js). */
	CD.fields = kind => CD.state.schema.kinds[kind];
	CD.applies = (field, attrs) => {
		if (field.onTypes) return field.onTypes.includes(attrs.attributeType);
		if (field.when) return attrs[field.when[0]] === field.when[1];
		return true;
	};
	CD.storageKey = (kind, key, attrs) => (kind === 'attribute' && attrs.attributeType === 'Date' && CD.state.schema.dateKeys[key]) || key;
	CD.read = (kind, field, attrs) => {
		const raw = attrs[CD.storageKey(kind, field.key, attrs)];
		switch (field.type) {
			case 'bool': return raw === undefined ? field.def === 'YES' : raw === 'YES';
			case 'cardinality': return attrs.toMany === 'YES' ? 'toMany' : 'toOne';
			case 'enum': return raw ?? field.def;
			default: return raw ?? '';
		}
	};

	CD.issuesOf = (entity, property) => CD.state.diagnostics.filter(item => item.entity === entity && (property === undefined ? true : item.property === property));

	/**
	 * A list that draws only the rows in view: `count` rows of `rowHeight` pixels, each made by `render(index)`. It keeps
	 * its scroll position when the data changes (`refresh`), so an edit in row 900 does not jump the table.
	 */
	CD.virtualList = function virtualList({ rowHeight, count, render, label, header }) {
		const spacer = CD.h('div', { class: 'vl-spacer', role: 'rowgroup' });
		const scroller = CD.h('div', { class: 'vl-scroller', role: 'grid', 'aria-label': label, 'aria-rowcount': count + (header ? 1 : 0), tabindex: -1 }, ...(header ? [header] : []), spacer);
		let total = count;
		let drawn = new Map();
		let frame = 0;
		const draw = () => {
			frame = 0;
			const top = Math.max(0, scroller.scrollTop - (header ? header.offsetHeight : 0));
			const first = Math.max(0, Math.floor(top / rowHeight) - 6);
			const last = Math.min(total, Math.ceil((top + scroller.clientHeight) / rowHeight) + 6);
			for (const [index, el] of drawn) {
				if (index < first || index >= last) {
					el.remove();
					drawn.delete(index);
				}
			}
			for (let index = first; index < last; index++) {
				if (!drawn.has(index)) {
					const el = render(index);
					el.style.position = 'absolute';
					el.style.top = `${index * rowHeight}px`;
					el.style.height = `${rowHeight}px`;
					el.setAttribute('aria-rowindex', String(index + 1 + (header ? 1 : 0)));
					spacer.append(el);
					drawn.set(index, el);
				}
			}
		};
		scroller.addEventListener('scroll', () => {
			if (!frame) frame = requestAnimationFrame(draw);
		});
		const api = {
			element: scroller,
			setCount(next) {
				total = next;
				spacer.style.height = `${next * rowHeight}px`;
				scroller.setAttribute('aria-rowcount', String(next + (header ? 1 : 0)));
			},
			refresh() {
				const active = document.activeElement;
				const cell = active && scroller.contains(active) ? active.dataset.cell : undefined;
				const caret = cell && active.selectionStart !== undefined ? [active.selectionStart, active.selectionEnd] : undefined;
				for (const el of drawn.values()) el.remove();
				drawn = new Map();
				draw();
				if (cell) {
					const again = scroller.querySelector(`[data-cell="${CSS.escape(cell)}"]`);
					if (again) {
						again.focus({ preventScroll: true });
						if (caret && again.setSelectionRange) try { again.setSelectionRange(...caret); } catch { /* not a text field */ }
					}
				}
			},
			scrollTo(index) {
				const top = index * rowHeight;
				const bar = header ? header.offsetHeight : 0;
				if (top < scroller.scrollTop - bar || top + rowHeight > scroller.scrollTop + scroller.clientHeight - bar) scroller.scrollTop = Math.max(0, top - rowHeight * 2);
				draw();
			},
			drawn: () => drawn,
		};
		api.setCount(count);
		requestAnimationFrame(draw);
		new ResizeObserver(() => draw()).observe(scroller);
		return api;
	};
})();
