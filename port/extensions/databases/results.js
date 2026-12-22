'use strict';

// A windowed grid: only the rows and columns in view exist in the DOM.
function createGrid(view, { onSort, onSelect, onOpen, onCopy }) {
	const logic = gridLogic;
	const rowHeight = 24;
	let data, order, sort, numeric, widths, edges, gutter, headHeight, charWidth, selected, frame, canvas, head, body, drawn;

	const el = (tag, style, parent, text) => {
		const node = document.createElement(tag);
		if (style) node.className = style;
		if (text !== undefined) node.textContent = text;
		parent?.append(node);
		return node;
	};
	const place = (node, left, width) => {
		node.style.left = left + 'px';
		node.style.width = width + 'px';
	};

	function measure() {
		const context = document.createElement('canvas').getContext('2d');
		context.font = getComputedStyle(view).font;
		charWidth = context.measureText('0'.repeat(20)).width / 20 || 7.5;
	}

	function fit(column) {
		return logic.fitWidth(data.rows, column, data.columns[column], data.types?.[column], charWidth, 640);
	}

	function layout() {
		edges = logic.offsets(widths, gutter);
		canvas.style.width = edges.at(-1) + 'px';
		canvas.style.height = headHeight + order.length * rowHeight + 'px';
		draw(true);
	}

	function headerCell(c) {
		const cell = el('div', 'cell column' + (numeric[c] ? ' number' : ''));
		cell.setAttribute('role', 'columnheader');
		cell.setAttribute('aria-colindex', c + 2);
		cell.setAttribute('aria-sort', sort?.column !== c ? 'none' : sort.direction > 0 ? 'ascending' : 'descending');
		place(cell, edges[c], widths[c]);
		const button = el('button', 'sort', cell);
		button.type = 'button';
		button.dataset.sort = c;
		const type = data.types?.[c];
		button.title = data.columns[c] + (type ? ' · ' + type : '') + '. Sort the loaded rows; Alt+Arrows resize.';
		el('span', 'name', button, data.columns[c]);
		if (sort?.column === c) el('span', 'arrow', button, sort.direction > 0 ? '↑' : '↓').setAttribute('aria-hidden', 'true');
		if (headHeight > rowHeight) el('small', '', button, type ?? '');
		const handle = el('span', 'resize', cell);
		handle.dataset.resize = c;
		handle.setAttribute('aria-hidden', 'true');
		return cell;
	}

	function valueCell(r, c) {
		const value = data.rows[order[r]][c];
		const cell = el('div', 'cell' + (numeric[c] ? ' number' : ''));
		cell.id = 'cell-' + r + '-' + c;
		cell.setAttribute('role', 'gridcell');
		cell.setAttribute('aria-colindex', c + 2);
		cell.dataset.r = r;
		cell.dataset.c = c;
		if (value === null) {
			cell.classList.add('null');
			cell.textContent = 'NULL';
		} else if (value === '') {
			cell.classList.add('blank');
			cell.textContent = 'empty';
			cell.setAttribute('aria-label', 'Empty string');
		} else cell.textContent = value;
		if (selected?.r === r && selected.c === c) {
			cell.classList.add('selected');
			cell.setAttribute('aria-selected', 'true');
		}
		place(cell, edges[c], widths[c]);
		return cell;
	}

	function draw(force) {
		if (!data) return;
		const [top, bottom] = logic.visibleRows(order.length, rowHeight, view.scrollTop, view.clientHeight);
		const [first, end] = logic.visibleColumns(edges, view.scrollLeft + gutter, view.clientWidth - gutter, 2);
		const key = top + ':' + bottom + ':' + first + ':' + end;
		if (!force && key === drawn) return;
		drawn = key;
		const headRow = el('div', 'row');
		headRow.setAttribute('role', 'row');
		headRow.setAttribute('aria-rowindex', 1);
		const corner = el('div', 'cell gutter', headRow, '#');
		corner.setAttribute('role', 'columnheader');
		corner.setAttribute('aria-label', 'Row');
		corner.style.width = gutter + 'px';
		for (let c = first; c < end; c++) headRow.append(headerCell(c));
		head.replaceChildren(headRow);
		const rows = document.createDocumentFragment();
		for (let r = top; r < bottom; r++) {
			const row = el('div', 'row', rows);
			row.setAttribute('role', 'row');
			row.setAttribute('aria-rowindex', r + 2);
			row.style.top = r * rowHeight + 'px';
			const number = el('div', 'cell gutter', row, order[r] + 1);
			number.setAttribute('role', 'rowheader');
			number.style.width = gutter + 'px';
			for (let c = first; c < end; c++) row.append(valueCell(r, c));
		}
		body.replaceChildren(rows);
		body.style.height = order.length * rowHeight + 'px';
	}

	function reveal({ r, c }) {
		const y = r * rowHeight, height = view.clientHeight - headHeight;
		if (y < view.scrollTop) view.scrollTop = y;
		else if (y + rowHeight > view.scrollTop + height) view.scrollTop = y + rowHeight - height;
		const left = edges[c] - gutter, right = edges[c + 1];
		if (left < view.scrollLeft) view.scrollLeft = left;
		else if (right > view.scrollLeft + view.clientWidth) view.scrollLeft = Math.min(left, right - view.clientWidth);
	}

	function value() {
		return selected && data.rows[order[selected.r]]?.[selected.c];
	}

	function announce() {
		if (!selected) return onSelect();
		onSelect({ column: data.columns[selected.c], type: data.types?.[selected.c], value: value(), row: order[selected.r] + 1 });
	}

	function select(r, c) {
		if (!data || !order.length) return;
		selected = { r: Math.max(0, Math.min(order.length - 1, r)), c: Math.max(0, Math.min(data.columns.length - 1, c)) };
		reveal(selected);
		draw(false);
		view.querySelector('.selected')?.classList.remove('selected');
		view.querySelector('[aria-selected]')?.removeAttribute('aria-selected');
		let cell = document.getElementById('cell-' + selected.r + '-' + selected.c);
		if (!cell) {
			draw(true);
			cell = document.getElementById('cell-' + selected.r + '-' + selected.c);
		}
		cell?.classList.add('selected');
		cell?.setAttribute('aria-selected', 'true');
		view.setAttribute('aria-activedescendant', 'cell-' + selected.r + '-' + selected.c);
		announce();
	}

	view.addEventListener('scroll', () => {
		frame ??= requestAnimationFrame(() => {
			frame = undefined;
			draw(false);
		});
	}, { passive: true });
	new ResizeObserver(() => draw(false)).observe(view);

	view.addEventListener('click', event => {
		if (!data) return;
		const header = event.target.closest('[data-sort]');
		if (header) {
			const column = Number(header.dataset.sort);
			onSort(logic.nextSort(sort, column));
			view.querySelector('[data-sort="' + column + '"]')?.focus({ preventScroll: true });
			return;
		}
		const cell = event.target.closest('[data-r]');
		if (!cell) return;
		view.focus({ preventScroll: true });
		select(Number(cell.dataset.r), Number(cell.dataset.c));
	});
	view.addEventListener('dblclick', event => {
		if (!data) return;
		const handle = event.target.closest('[data-resize]');
		if (handle) {
			const column = Number(handle.dataset.resize);
			widths[column] = fit(column);
			layout();
		} else if (event.target.closest('[data-r]')) onOpen();
	});
	view.addEventListener('pointerdown', event => {
		const handle = event.target.closest('[data-resize]');
		if (!handle || event.button) return;
		event.preventDefault();
		const column = Number(handle.dataset.resize), start = event.clientX, width = widths[column];
		const move = e => {
			widths[column] = Math.max(48, width + e.clientX - start);
			layout();
		};
		const stop = () => {
			removeEventListener('pointermove', move);
			removeEventListener('pointerup', stop);
			removeEventListener('pointercancel', stop);
		};
		addEventListener('pointermove', move);
		addEventListener('pointerup', stop);
		addEventListener('pointercancel', stop);
	});
	view.addEventListener('keydown', event => {
		if (!data) return;
		const header = event.target.closest('[data-sort]');
		if (header) {
			if (!event.altKey || !['ArrowLeft', 'ArrowRight'].includes(event.key)) return;
			event.preventDefault();
			const column = Number(header.dataset.sort);
			widths[column] = Math.max(48, widths[column] + (event.key === 'ArrowLeft' ? -16 : 16));
			layout();
			view.querySelector('[data-sort="' + column + '"]')?.focus({ preventScroll: true });
			return;
		}
		const command = event.metaKey || event.ctrlKey;
		if (command && event.key.toLowerCase() === 'c') {
			if (!selected) return;
			event.preventDefault();
			onCopy(value() ?? 'NULL');
			return;
		}
		if (event.key === 'Enter' || event.key === ' ') {
			event.preventDefault();
			if (selected) onOpen();
			return;
		}
		const page = Math.max(1, Math.floor((view.clientHeight - headHeight) / rowHeight) - 1);
		const { r, c } = selected ?? { r: 0, c: 0 };
		const last = data.columns.length - 1;
		const target = {
			ArrowUp: [command ? 0 : r - 1, c], ArrowDown: [command ? order.length : r + 1, c],
			ArrowLeft: [r, command ? 0 : c - 1], ArrowRight: [r, command ? last : c + 1],
			PageUp: [r - page, c], PageDown: [r + page, c],
			Home: [command ? 0 : r, 0], End: [command ? order.length : r, last],
		}[event.key];
		if (!target) return;
		event.preventDefault();
		if (selected) select(...target);
		else select(0, 0);
	});

	return {
		// The viewport can shrink under the selected cell.
		reveal() {
			if (data && selected) select(selected.r, selected.c);
		},
		show(result) {
			data = result;
			view.replaceChildren();
			measure();
			selected = sort = drawn = undefined;
			view.removeAttribute('aria-activedescendant');
			view.setAttribute('role', 'grid');
			view.setAttribute('aria-label', 'Query results');
			view.setAttribute('aria-rowcount', data.rows.length + 1);
			view.setAttribute('aria-colcount', data.columns.length + 1);
			view.tabIndex = 0;
			view.classList.add('table');
			order = logic.arrange(data.rows);
			numeric = data.columns.map((_, c) => logic.isNumeric(data.types?.[c], data.rows, c));
			headHeight = data.types?.some(Boolean) ? 40 : rowHeight;
			view.style.setProperty('--head', headHeight + 'px');
			gutter = Math.max(40, Math.ceil(String(data.rows.length).length * charWidth) + 20);
			const sample = data.rows.slice(0, 50);
			widths = data.columns.map((name, c) => logic.fitWidth(sample, c, name, data.types?.[c], charWidth));
			canvas = el('div', 'canvas', view);
			canvas.setAttribute('role', 'presentation');
			head = el('div', 'head', canvas);
			head.setAttribute('role', 'rowgroup');
			body = el('div', 'body', canvas);
			body.setAttribute('role', 'rowgroup');
			view.scrollTop = view.scrollLeft = 0;
			layout();
			announce();
		},
		arrange(options) {
			const row = selected && order[selected.r];
			sort = options.sort;
			order = logic.arrange(data.rows, { ...options, numeric: sort && numeric[sort.column] });
			const r = order.indexOf(row);
			selected = r < 0 ? undefined : { r, c: selected.c };
			view.scrollTop = 0;
			view.setAttribute('aria-rowcount', order.length + 1);
			layout();
			announce();
			return order;
		},
		clear() {
			data = undefined;
			view.replaceChildren();
			view.classList.remove('table');
			for (const name of ['role', 'tabindex', 'aria-label', 'aria-rowcount', 'aria-colcount', 'aria-activedescendant']) view.removeAttribute(name);
			onSelect();
		},
	};
}
