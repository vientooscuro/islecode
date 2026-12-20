'use strict';
// The page of the preview panel. It draws what the extension sends with textContent and sets the frame as a data: URL;
// it sends pointer input in the preview's own points.
(function () {
	const vscode = acquireVsCodeApi();
	const app = document.getElementById('app');
	const $ = (tag, props, ...children) => {
		const node = document.createElement(tag);
		Object.assign(node, props);
		node.append(...children);
		return node;
	};
	const SCHEMES = [['system', 'System'], ['light', 'Light'], ['dark', 'Dark']];
	const ORIENTATIONS = [['auto', 'Orientation: Auto'], ['portrait', 'Portrait'], ['landscape', 'Landscape']];
	const CATEGORIES = [['default', 'Text: Default'], ['xSmall', 'Extra Small'], ['small', 'Small'], ['medium', 'Medium'], ['large', 'Large'], ['xLarge', 'Extra Large'], ['xxLarge', 'Extra Extra Large'], ['xxxLarge', 'Extra Extra Extra Large'], ['accessibility1', 'Accessibility 1'], ['accessibility2', 'Accessibility 2'], ['accessibility3', 'Accessibility 3'], ['accessibility4', 'Accessibility 4'], ['accessibility5', 'Accessibility 5']];
	const options = (list, value) => list.map(([id, label]) => $('option', { value: id, textContent: label, selected: id === value }));

	const select = $('select', { ariaLabel: 'Preview' });
	const scheme = $('select', { ariaLabel: 'Appearance' }, ...options(SCHEMES, 'system'));
	const orientation = $('select', { ariaLabel: 'Orientation' }, ...options(ORIENTATIONS, 'auto'));
	const category = $('select', { ariaLabel: 'Dynamic Type' }, ...options(CATEGORIES, 'default'));
	const refresh = $('button', { className: 'secondary', textContent: 'Refresh', title: 'Rebuild and reload the preview' });
	const status = $('span', { id: 'status', role: 'status', ariaLive: 'polite' });
	const bar = $('div', { id: 'bar' }, select, scheme, orientation, category, refresh, status);
	const errorText = $('span');
	const errorLink = $('button', { className: 'link', hidden: true });
	const error = $('div', { id: 'error', role: 'alert', hidden: true }, errorText, document.createTextNode(' '), errorLink);
	const frame = $('img', { id: 'frame', alt: 'Preview', draggable: false });
	const stage = $('div', { id: 'stage', hidden: true, tabIndex: 0 }, frame);
	const empty = $('div', { className: 'empty', textContent: 'Preparing Preview…' });
	const scroller = $('div', { id: 'scroller' }, stage, empty);
	app.append(bar, error, scroller);

	let size = { width: 0, height: 0 };
	let previews = [];
	const post = message => vscode.postMessage(message);
	const sendOptions = () => post({ type: 'options', scheme: scheme.value, orientation: orientation.value, category: category.value });
	select.addEventListener('change', () => post({ type: 'select', id: select.value }));
	[scheme, orientation, category].forEach(control => control.addEventListener('change', sendOptions));
	refresh.addEventListener('click', () => post({ type: 'refresh' }));
	errorLink.addEventListener('click', () => post({ type: 'openError' }));

	function point(event) {
		const rect = frame.getBoundingClientRect();
		return { x: ((event.clientX - rect.left) / rect.width) * size.width, y: ((event.clientY - rect.top) / rect.height) * size.height };
	}
	let pressed = false;
	let moveQueued = false;
	let lastMove;
	const press = event => {
		if (pressed || event.button !== 0) return;
		pressed = true;
		if (event.pointerId !== undefined) stage.setPointerCapture(event.pointerId);
		stage.focus({ preventScroll: true });
		post({ type: 'touch', phase: 'down', ...point(event) });
	};
	stage.addEventListener('pointerdown', press);
	// WKWebView can omit the first pointerdown after a native select popup.
	stage.addEventListener('mousedown', press);
	stage.addEventListener('pointermove', event => {
		if (!pressed) return;
		lastMove = point(event);
		if (!moveQueued) {
			moveQueued = true;
			requestAnimationFrame(() => {
				moveQueued = false;
				if (pressed) post({ type: 'touch', phase: 'move', ...lastMove });
			});
		}
	});
	const release = event => {
		if (!pressed) return;
		pressed = false;
		post({ type: 'touch', phase: 'up', ...point(event) });
	};
	window.addEventListener('pointerup', release);
	window.addEventListener('pointercancel', release);
	window.addEventListener('mouseup', release);
	let wheel = { dx: 0, dy: 0, timer: 0, at: { x: 0, y: 0 } };
	stage.addEventListener('wheel', event => {
		event.preventDefault();
		const scale = size.width / frame.getBoundingClientRect().width || 1;
		wheel.dx += event.deltaX * scale;
		wheel.dy += event.deltaY * scale;
		wheel.at = point(event);
		if (!wheel.timer) {
			wheel.timer = setTimeout(() => {
				post({ type: 'scroll', x: wheel.at.x, y: wheel.at.y, dx: wheel.dx, dy: wheel.dy });
				wheel = { dx: 0, dy: 0, timer: 0, at: wheel.at };
			}, 40);
		}
	}, { passive: false });

	window.addEventListener('message', ({ data }) => {
		if (data.type === 'state') {
			previews = data.previews;
			select.replaceChildren(...(previews.length ? previews.map(item => $('option', { value: item.id, textContent: item.name, selected: item.id === data.selected })) : [$('option', { textContent: data.status || data.error ? 'Preview' : 'No Previews', value: '' })]));
			select.disabled = previews.length === 0;
			scheme.value = data.scheme;
			orientation.value = data.orientation;
			category.value = data.category;
			status.textContent = stage.hidden ? '' : data.status ?? '';
			if (stage.hidden) {
				empty.hidden = Boolean(data.error);
				empty.textContent = data.status || 'Preparing Preview…';
			}
			frame.classList.toggle('stale', Boolean(data.stale));
			error.hidden = !data.error;
			if (data.error) {
				errorText.textContent = data.error.message;
				errorLink.hidden = !data.error.location;
				errorLink.textContent = data.error.location ?? '';
			}
		} else if (data.type === 'frame') {
			if (size.width !== data.width || size.height !== data.height) {
				size = { width: data.width, height: data.height };
				stage.style.setProperty('--width', `${size.width}px`);
				stage.style.setProperty('--ratio', String(size.width / size.height));
			}
			frame.src = `data:image/${data.format};base64,${data.data}`;
			stage.hidden = false;
			empty.hidden = true;
			error.hidden = true;
		} else if (data.type === 'clear') {
			stage.hidden = true;
			status.textContent = '';
			empty.hidden = false;
			empty.textContent = data.text;
		}
	});
	post({ type: 'ready' });
})();
