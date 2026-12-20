'use strict';
(() => {
	const host = acquireVsCodeApi();
	const app = document.getElementById('app');
	const columns = 16;
	const hex = value => value.toString(16).toUpperCase().padStart(2, '0');
	const printable = value => value >= 32 && value <= 126;

	function node(tag, className, text = '', role) {
		const element = document.createElement(tag);
		element.className = className;
		element.textContent = text;
		if (role) element.setAttribute('role', role);
		return element;
	}

	let busy = false, refocus = false, selected = 0, offset;
	const cells = [];
	const name = node('bdi', 'name');
	const title = node('h1', '', 'Memory');
	title.append(name);
	const actions = node('div', 'actions', '', 'group');
	actions.setAttribute('aria-label', 'Memory Pages');
	const status = node('span', 'status', '', 'status');
	const detail = node('span', 'detail');
	const grid = node('div', 'grid', '', 'grid');
	grid.setAttribute('aria-label', 'Memory Bytes');
	grid.setAttribute('aria-readonly', 'true');
	const viewport = node('div', 'viewport');
	viewport.append(grid);
	const footer = node('footer', '');
	footer.append(status, detail);
	const header = node('header', '');
	header.append(title, actions);
	app.append(header, viewport, footer);

	function clear() {
		cells.length = 0;
		grid.replaceChildren();
		detail.textContent = '';
		viewport.hidden = true;
	}

	function request(type) {
		if (busy) return;
		busy = true;
		if (type === 'next' || type === 'previous') {
			refocus = grid.contains(document.activeElement);
			clear();
		}
		grid.setAttribute('aria-busy', 'true');
		actions.setAttribute('aria-disabled', 'true');
		status.className = 'status';
		status.textContent = 'Reading memory…';
		host.postMessage({ type });
	}

	function button(type, label, hint) {
		const control = node('button', 'secondary', label);
		control.title = hint;
		control.onclick = () => request(type);
		actions.append(control);
		return control;
	}
	const previous = button('previous', 'Previous', 'Previous Page (Page Up)');
	const next = button('next', 'Next', 'Next Page (Page Down)');
	const refresh = button('refresh', 'Refresh', 'Read This Page Again');

	function select(index) {
		const old = cells[selected];
		if (old) {
			old.byte.tabIndex = -1;
			old.byte.setAttribute('aria-selected', 'false');
			old.ascii.classList.remove('selected');
		}
		selected = index;
		const { byte, ascii, address, value } = cells[index];
		byte.tabIndex = 0;
		byte.setAttribute('aria-selected', 'true');
		ascii.classList.add('selected');
		detail.textContent = `${address} · 0x${hex(value)} · ${value}`;
	}

	grid.onkeydown = event => {
		if (busy || !cells.length || event.altKey || event.shiftKey) return;
		if (event.key === 'PageUp' || event.key === 'PageDown') {
			event.preventDefault();
			(event.key === 'PageUp' ? previous : next).click();
			return;
		}
		const row = selected - selected % columns;
		const whole = event.ctrlKey || event.metaKey;
		const target = {
			ArrowLeft: selected - 1, ArrowRight: selected + 1, ArrowUp: selected - columns, ArrowDown: selected + columns,
			Home: whole ? 0 : row, End: whole ? cells.length - 1 : row + columns - 1,
		}[event.key];
		if (!Number.isInteger(target)) return;
		event.preventDefault();
		cells[Math.max(0, Math.min(cells.length - 1, target))].byte.focus();
	};

	function draw({ address, bytes }) {
		const start = BigInt(address);
		const at = index => '0x' + (start + BigInt(index)).toString(16).padStart(16, '0');
		const labels = node('div', 'head', '', 'row');
		labels.append(node('span', 'address', 'Address', 'columnheader'));
		for (let i = 0; i < columns; i++) labels.append(node('span', '', hex(i), 'columnheader'));
		const heading = node('span', 'ascii', 'ASCII');
		heading.setAttribute('aria-hidden', 'true');
		labels.append(heading);
		grid.append(labels);

		for (let row = 0; row < bytes.length; row += columns) {
			const line = node('div', 'line', '', 'row');
			const text = node('span', 'ascii');
			text.setAttribute('aria-hidden', 'true');
			line.append(node('span', 'address', at(row), 'rowheader'));
			for (let index = row; index < Math.min(row + columns, bytes.length); index++) {
				const value = bytes[index];
				const byte = node('span', value ? 'byte' : 'byte muted', hex(value), 'gridcell');
				const ascii = node('span', printable(value) ? '' : 'muted', printable(value) ? String.fromCharCode(value) : '·');
				const address = at(index);
				const description = value === 32 ? 'Space' : printable(value) ? ascii.textContent : 'Non-printable';
				byte.tabIndex = -1;
				byte.setAttribute('aria-label', `${address}, 0x${hex(value)}, ${description}`);
				byte.onfocus = () => select(index);
				byte.onclick = ascii.onclick = () => byte.focus();
				line.append(byte);
				text.append(ascii);
				cells.push({ byte, ascii, address, value });
			}
			line.append(text);
			grid.append(line);
		}
	}

	window.addEventListener('message', ({ data }) => {
		if (data?.type !== 'page') return;
		const focus = grid.contains(document.activeElement) || ((offset === undefined || refocus) && document.activeElement === document.body);
		busy = refocus = false;
		grid.setAttribute('aria-busy', 'false');
		actions.removeAttribute('aria-disabled');
		name.textContent = name.title = data.name;
		previous.disabled = data.offset === 0;
		next.disabled = !Number.isSafeInteger(data.offset + data.count);
		if (offset !== data.offset) selected = 0;
		offset = data.offset;
		clear();
		if (!data.bytes?.length) {
			status.className = data.changed ? 'status partial' : 'status error';
			if (data.changed) status.textContent = 'Memory changed. Refresh to read it again.';
			else if (data.timeout) status.textContent = 'LLDB did not respond. Refresh to try again.';
			else status.textContent = data.error ? 'LLDB could not read this page.' : 'No readable bytes on this page.';
			if (focus) refresh.focus();
			return;
		}
		viewport.hidden = false;
		draw(data);
		const partial = cells.length < data.count;
		status.className = partial ? 'status partial' : 'status';
		status.textContent = partial ? `${cells.length} of ${data.count} bytes readable` : `${cells.length} bytes · Read-only`;
		select(Math.min(selected, cells.length - 1));
		if (focus) cells[selected].byte.focus();
	});
	viewport.hidden = true;
	request('ready');
})();
