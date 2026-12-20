'use strict';
// The Render Compare page. Pictures arrive as PNG data: a preview of each side, and regions at the zoom shown. The
// page draws them into canvases (nearest neighbour from 100%), computes the difference view from the same pixels and
// asks the host for exact values under the pointer. Every element is built with textContent.
(function () {
	const vscode = acquireVsCodeApi();
	const Core = RenderCompareCore;
	const app = document.getElementById('app');
	const post = message => vscode.postMessage(message);

	const MODES = [['side', 'Side by Side'], ['swipe', 'Swipe'], ['onion', 'Onion Skin'], ['difference', 'Difference'], ['blink', 'Blink']];
	/** A region request covers the view and this much around it, so that a small pan needs no new one. */
	const MARGIN = 0.25;
	const MAX_REGION_PIXELS = 2048 * 2048;

	const el = (tag, props = {}, ...children) => {
		const node = document.createElement(tag);
		for (const [key, value] of Object.entries(props)) {
			if (key === 'class') node.className = value;
			else if (key === 'text') node.textContent = value;
			else if (key.startsWith('data-') || key.startsWith('aria-') || key === 'title' || key === 'type') node.setAttribute(key, value);
			else node[key] = value;
		}
		for (const child of children) if (child) node.append(child);
		return node;
	};

	const state = {
		view: undefined,
		mode: 'side',
		opacity: 0.5,
		diffMode: 'luma',
		gain: 4,
		threshold: 2,
		blinkMs: 500,
		blinkSide: 'a',
		zoom: { zoom: 1, cx: 0, cy: 0 },
		fitted: false,
		sides: { a: { base: null, full: null, detail: null, info: null }, b: { base: null, full: null, detail: null, info: null } },
		scale: 1,
		diff: { base: null, detail: null, key: '' },
		regionSeq: 0,
		probe: null,
		metrics: null,
		verdict: null,
		notes: [],
		labels: { a: 'A', b: 'B' },
		divider: 0.5,
		video: null,
		folder: null,
	};

	let ui = {};
	let drawQueued = false;
	let regionTimer;
	let blinkTimer;
	let probeTimer;
	let probeWanted = null;

	// ——— Pictures ———

	async function decode(png) {
		const bytes = Uint8Array.from(atob(png), ch => ch.charCodeAt(0));
		const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
		const canvas = document.createElement('canvas');
		canvas.width = bitmap.width;
		canvas.height = bitmap.height;
		canvas.getContext('2d', { willReadFrequently: true }).drawImage(bitmap, 0, 0);
		bitmap.close?.();
		return canvas;
	}

	function pixels(canvas, width, height) {
		return canvas.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, width, height).data;
	}

	/** The difference picture of two canvases, over their common size. */
	function differenceOf(a, b) {
		const width = Math.min(a.width, b.width), height = Math.min(a.height, b.height);
		const canvas = document.createElement('canvas');
		canvas.width = width;
		canvas.height = height;
		if (!width || !height) return canvas;
		const context = canvas.getContext('2d');
		const out = context.createImageData(width, height);
		Core.diffPixels(pixels(a, width, height), pixels(b, width, height), out.data, { mode: state.diffMode, gain: state.gain, threshold: state.threshold });
		context.putImageData(out, 0, 0);
		return canvas;
	}

	function diffLayers() {
		const key = `${state.diffMode}/${state.gain}/${state.threshold}`;
		const { a, b } = state.sides;
		if (state.diff.key !== key) state.diff = { base: null, detail: null, key };
		if (!state.diff.base && a.base && b.base) state.diff.base = differenceOf(a.base, b.base);
		if (!state.diff.detail && a.detail && b.detail && a.detail.seq === b.detail.seq) {
			state.diff.detail = { ...a.detail, canvas: differenceOf(a.detail.canvas, b.detail.canvas) };
		}
		return state.diff;
	}

	/** The size the view works in: the larger of the two pictures, so that both fit. */
	function extent() {
		const { a, b } = state.sides;
		return { width: Math.max(a.full?.width ?? 0, b.full?.width ?? 0), height: Math.max(a.full?.height ?? 0, b.full?.height ?? 0) };
	}

	// ——— Drawing ———

	function schedule() {
		if (drawQueued) return;
		drawQueued = true;
		requestAnimationFrame(() => {
			drawQueued = false;
			draw();
		});
	}

	function sizeCanvas(canvas) {
		const ratio = window.devicePixelRatio || 1;
		const width = Math.max(1, Math.round(canvas.clientWidth * ratio)), height = Math.max(1, Math.round(canvas.clientHeight * ratio));
		if (canvas.width !== width || canvas.height !== height) {
			canvas.width = width;
			canvas.height = height;
		}
		return ratio;
	}

	function transform(context, canvas, ratio) {
		const { zoom, cx, cy } = state.zoom;
		const s = zoom * ratio;
		context.setTransform(s, 0, 0, s, canvas.width / 2 - cx * s, canvas.height / 2 - cy * s);
		context.imageSmoothingEnabled = zoom < 1;
		context.imageSmoothingQuality = 'high';
	}

	function drawSide(context, side) {
		const layer = state.sides[side];
		if (!layer.base || !layer.full) return;
		context.drawImage(layer.base, 0, 0, layer.full.width, layer.full.height);
		const detail = layer.detail;
		if (detail) context.drawImage(detail.canvas, detail.x, detail.y, detail.canvas.width * detail.level, detail.canvas.height * detail.level);
	}

	function drawDifference(context) {
		const diff = diffLayers();
		const { a } = state.sides;
		if (diff.base && a.base && a.full) {
			const ratio = a.full.width / a.base.width;
			context.drawImage(diff.base, 0, 0, diff.base.width * ratio, diff.base.height * (a.full.height / a.base.height));
		}
		if (diff.detail) context.drawImage(diff.detail.canvas, diff.detail.x, diff.detail.y, diff.detail.canvas.width * diff.detail.level, diff.detail.canvas.height * diff.detail.level);
	}

	function drawProbe(context) {
		if (!state.probe || state.zoom.zoom < 4) return;
		context.save();
		context.lineWidth = 1 / state.zoom.zoom;
		context.strokeStyle = '#ffffff';
		context.strokeRect(state.probe.x, state.probe.y, 1, 1);
		context.setLineDash([2 / state.zoom.zoom, 2 / state.zoom.zoom]);
		context.strokeStyle = '#000000';
		context.strokeRect(state.probe.x, state.probe.y, 1, 1);
		context.restore();
	}

	function draw() {
		if (!ui.canvases) return;
		for (const [index, canvas] of ui.canvases.entries()) {
			const ratio = sizeCanvas(canvas);
			const context = canvas.getContext('2d');
			context.setTransform(1, 0, 0, 1, 0, 0);
			context.clearRect(0, 0, canvas.width, canvas.height);
			transform(context, canvas, ratio);
			if (state.mode === 'side') {
				drawSide(context, index === 0 ? 'a' : 'b');
			} else if (state.mode === 'swipe') {
				drawSide(context, 'a');
				context.save();
				context.setTransform(1, 0, 0, 1, 0, 0);
				context.beginPath();
				context.rect(Math.round(state.divider * canvas.width), 0, canvas.width, canvas.height);
				context.clip();
				transform(context, canvas, ratio);
				drawSide(context, 'b');
				context.restore();
			} else if (state.mode === 'onion') {
				drawSide(context, 'a');
				context.globalAlpha = state.opacity;
				drawSide(context, 'b');
				context.globalAlpha = 1;
			} else if (state.mode === 'difference') {
				drawDifference(context);
			} else {
				drawSide(context, state.blinkSide);
			}
			drawProbe(context);
		}
		if (ui.divider) ui.divider.style.left = `${state.divider * 100}%`;
		if (ui.zoomLabel) ui.zoomLabel.textContent = `${Math.round(state.zoom.zoom * 1000) / 10}%`;
		if (ui.blinkTag) ui.blinkTag.textContent = state.blinkSide === 'a' ? `A: ${state.labels.a}` : `B: ${state.labels.b}`;
		if (state.video) drawGraph();
	}

	// ——— View ———

	function paneSize() {
		const canvas = ui.canvases?.[0];
		return canvas ? { width: canvas.clientWidth || 1, height: canvas.clientHeight || 1 } : { width: 1, height: 1 };
	}

	function fit() {
		const { width, height } = extent();
		if (!width || !height) return;
		const pane = paneSize();
		state.zoom = { zoom: Core.fitZoom(pane.width, pane.height, width, height), cx: width / 2, cy: height / 2 };
		changed();
	}

	function setZoom(zoom, at) {
		const pane = paneSize();
		const point = at ?? { x: pane.width / 2, y: pane.height / 2 };
		state.zoom = Core.zoomAt(state.zoom, pane.width, pane.height, point.x, point.y, zoom);
		changed();
	}

	function centerOn(x, y, zoom) {
		state.zoom = { zoom: Math.max(state.zoom.zoom, zoom), cx: x + 0.5, cy: y + 0.5 };
		state.probe = { x, y };
		changed();
		requestProbe(x, y);
	}

	function changed() {
		schedule();
		clearTimeout(regionTimer);
		regionTimer = setTimeout(requestRegion, 120);
	}

	/** Asks for the view's region at its zoom when the preview has fewer pixels than the screen shows. */
	function requestRegion() {
		const { width, height } = extent();
		if (!width || !state.sides.a.base) return;
		const { zoom } = state.zoom;
		if (zoom <= state.scale * 1.01) {
			if (state.sides.a.detail || state.sides.b.detail) {
				state.sides.a.detail = state.sides.b.detail = null;
				state.diff.detail = null;
				schedule();
			}
			return;
		}
		const pane = paneSize();
		const level = Core.levelFor(zoom);
		const view = Core.visibleRect(state.zoom, pane.width * (1 + 2 * MARGIN), pane.height * (1 + 2 * MARGIN), width, height);
		if (!view.w || !view.h) return;
		const detail = state.sides.a.detail;
		if (detail && detail.level === level && detail.x <= view.x && detail.y <= view.y && detail.x + detail.w >= view.x + view.w && detail.y + detail.h >= view.y + view.h) return;
		// Snap to the level's grid, so that a region's pixels fall on whole source pixels.
		let x = Math.floor(view.x / level) * level, y = Math.floor(view.y / level) * level;
		let w = Math.ceil((view.x + view.w - x) / level) * level, h = Math.ceil((view.y + view.h - y) / level) * level;
		while ((w / level) * (h / level) > MAX_REGION_PIXELS) {
			const shrinkW = Math.max(level, Math.floor(w * 0.8 / level) * level), shrinkH = Math.max(level, Math.floor(h * 0.8 / level) * level);
			x += Math.floor((w - shrinkW) / 2 / level) * level;
			y += Math.floor((h - shrinkH) / 2 / level) * level;
			w = shrinkW;
			h = shrinkH;
		}
		state.regionSeq++;
		post({ type: 'region', seq: state.regionSeq, x, y, w, h, level });
	}

	async function receiveRegion(message) {
		if (message.seq !== state.regionSeq || !message.a?.png || !message.b?.png) return;
		const [a, b] = await Promise.all([decode(message.a.png), decode(message.b.png)]);
		if (message.seq !== state.regionSeq) return;
		state.sides.a.detail = { canvas: a, x: message.a.x, y: message.a.y, w: message.a.w, h: message.a.h, level: message.a.level, seq: message.seq };
		state.sides.b.detail = { canvas: b, x: message.b.x, y: message.b.y, w: message.b.w, h: message.b.h, level: message.b.level, seq: message.seq };
		state.diff.detail = null;
		decoded();
		schedule();
	}

	/** How many pictures the page has drawn from the host's data: what a test waits for. */
	function decoded() {
		app.dataset.decoded = String(Number(app.dataset.decoded ?? 0) + 1);
	}

	// ——— Probe ———

	function requestProbe(x, y) {
		probeWanted = { x, y };
		if (probeTimer) return;
		const send = () => {
			probeTimer = undefined;
			if (!probeWanted) return;
			post({ type: 'probe', ...probeWanted });
			probeWanted = null;
			probeTimer = setTimeout(send, 50);
		};
		send();
	}

	function showProbe(message) {
		if (!ui.probe) return;
		const fmt = values => (values ? values.map(value => String(Number.isInteger(value) ? value : value.toFixed(2)).padStart(6)).join('') : '   outside');
		const delta = message.a && message.b ? message.a.map((value, i) => Math.round(Math.abs(value - message.b[i]) * 100) / 100) : null;
		ui.probe.textContent = `x ${message.x}, y ${message.y}   A${fmt(message.a)}   B${fmt(message.b)}   Δ${fmt(delta)}`;
		ui.probe.dataset.x = message.x;
		ui.probe.dataset.y = message.y;
	}

	// ——— Pointer ———

	function attachPointer(canvas) {
		let drag = null;
		canvas.addEventListener('pointerdown', event => {
			if (event.button !== 0) return;
			drag = { x: event.clientX, y: event.clientY, cx: state.zoom.cx, cy: state.zoom.cy };
			canvas.setPointerCapture?.(event.pointerId);
			canvas.classList.add('panning');
		});
		canvas.addEventListener('pointermove', event => {
			const rect = canvas.getBoundingClientRect();
			if (drag) {
				state.zoom = { ...state.zoom, cx: drag.cx - (event.clientX - drag.x) / state.zoom.zoom, cy: drag.cy - (event.clientY - drag.y) / state.zoom.zoom };
				changed();
				return;
			}
			const { width, height } = extent();
			const pixel = Core.pixelAt(state.zoom, rect.width, rect.height, event.clientX - rect.left, event.clientY - rect.top, width, height);
			if (!pixel || (state.probe && state.probe.x === pixel.x && state.probe.y === pixel.y)) return;
			state.probe = pixel;
			schedule();
			requestProbe(pixel.x, pixel.y);
		});
		const end = () => {
			drag = null;
			canvas.classList.remove('panning');
		};
		canvas.addEventListener('pointerup', end);
		canvas.addEventListener('pointercancel', end);
		canvas.addEventListener('wheel', event => {
			event.preventDefault();
			const rect = canvas.getBoundingClientRect();
			if (event.ctrlKey || event.metaKey || event.altKey) {
				setZoom(state.zoom.zoom * Math.exp(-event.deltaY * 0.01), { x: event.clientX - rect.left, y: event.clientY - rect.top });
			} else {
				state.zoom = { ...state.zoom, cx: state.zoom.cx + event.deltaX / state.zoom.zoom, cy: state.zoom.cy + event.deltaY / state.zoom.zoom };
				changed();
			}
		}, { passive: false });
	}

	// ——— Layout of a picture or video pair ———

	function button(text, action, extra = {}) {
		return el('button', { text, 'data-action': action, type: 'button', ...extra });
	}

	function buildViewer() {
		app.replaceChildren();
		const modes = el('div', { class: 'group', role: 'group', 'aria-label': 'View' }, ...MODES.map(([mode, label]) => button(label, 'mode', { 'data-mode': mode, 'aria-pressed': String(state.mode === mode) })));
		const zoom = el('div', { class: 'group' }, button('Fit', 'fit', { title: 'Fit (0)' }), button('100%', 'actual', { title: 'Actual Size (1)' }), button('−', 'zoom-out', { title: 'Zoom Out (-)' }), button('+', 'zoom-in', { title: 'Zoom In (+)' }));
		ui.zoomLabel = el('span', { class: 'zoom-label' });
		zoom.append(ui.zoomLabel);
		ui.opacity = el('input', { type: 'range', min: 0, max: 1, step: 0.01, value: state.opacity, class: 'opacity' });
		ui.onionGroup = el('div', { class: 'group' }, el('label', {}, 'Opacity of B', ui.opacity));
		ui.diffMode = el('select', { class: 'diff-mode' }, el('option', { value: 'luma', text: 'Luma Heat Map' }), el('option', { value: 'channels', text: 'Per Channel' }));
		ui.diffMode.value = state.diffMode;
		ui.gain = el('input', { type: 'range', min: 1, max: 64, step: 1, value: state.gain, class: 'gain' });
		ui.gainValue = el('span', { text: `×${state.gain}` });
		ui.threshold = el('input', { type: 'number', min: 0, max: 255, step: 1, value: state.threshold, class: 'threshold' });
		ui.diffGroup = el('div', { class: 'group' }, ui.diffMode, el('label', {}, 'Gain', ui.gain, ui.gainValue), el('label', {}, 'Threshold', ui.threshold));
		ui.blinkRate = el('select', { class: 'blink-rate' }, ...[250, 500, 1000].map(ms => el('option', { value: ms, text: `${ms} ms` })));
		ui.blinkRate.value = String(state.blinkMs);
		ui.blinkGroup = el('div', { class: 'group' }, el('label', {}, 'Every', ui.blinkRate), button('Pause', 'blink-pause'), button('A / B', 'blink-swap', { title: 'Show the Other Side (Space)' }));
		ui.jump = button('Jump to Max Difference', 'jump-max');
		ui.jump.hidden = true;
		ui.toolbar = el('div', { class: 'toolbar' }, modes, zoom, ui.onionGroup, ui.diffGroup, ui.blinkGroup, el('div', { class: 'group' }, ui.jump));
		ui.notes = el('ul', { class: 'notes' });
		ui.stage = el('div', { class: 'stage' });
		ui.metrics = el('span', { class: 'metrics' });
		ui.badge = el('span', { class: 'badge pending', text: 'Measuring' });
		ui.status = el('span', { class: 'status' });
		ui.probe = el('div', { class: 'probe', text: 'Point at a pixel to read A, B and their difference.' });
		ui.footer = el('div', { class: 'footer' }, ui.badge, ui.metrics, ui.status);
		app.append(ui.toolbar, ui.notes, ui.stage);
		if (state.view === 'video') buildVideoBar();
		app.append(ui.footer, el('div', { class: 'footer' }, ui.probe));
		ui.toolbar.addEventListener('click', toolbarClick);
		ui.opacity.addEventListener('input', () => { state.opacity = Number(ui.opacity.value); schedule(); });
		ui.diffMode.addEventListener('change', () => { state.diffMode = ui.diffMode.value; schedule(); });
		ui.gain.addEventListener('input', () => { state.gain = Number(ui.gain.value); ui.gainValue.textContent = `×${state.gain}`; schedule(); });
		ui.threshold.addEventListener('input', () => { state.threshold = Math.max(0, Math.min(255, Number(ui.threshold.value) || 0)); schedule(); });
		ui.blinkRate.addEventListener('change', () => { state.blinkMs = Number(ui.blinkRate.value); startBlink(); });
		layoutStage();
	}

	function layoutStage() {
		ui.stage.replaceChildren();
		const panes = state.mode === 'side' ? ['a', 'b'] : ['one'];
		ui.canvases = panes.map(() => el('canvas'));
		ui.divider = null;
		ui.blinkTag = null;
		panes.forEach((name, index) => {
			const pane = el('div', { class: 'pane', 'data-pane': name }, ui.canvases[index]);
			if (name === 'a') pane.append(el('span', { class: 'tag a', text: `A: ${state.labels.a}` }));
			if (name === 'b') pane.append(el('span', { class: 'tag b', text: `B: ${state.labels.b}` }));
			if (name === 'one' && state.mode === 'blink') pane.append(ui.blinkTag = el('span', { class: 'tag a' }));
			if (name === 'one' && (state.mode === 'swipe' || state.mode === 'onion')) {
				pane.append(el('span', { class: 'tag a', text: `A: ${state.labels.a}` }), el('span', { class: 'tag b', text: `B: ${state.labels.b}` }));
			}
			if (name === 'one' && state.mode === 'difference') pane.append(el('span', { class: 'tag a', text: '|A − B|' }));
			if (state.mode === 'swipe') {
				ui.divider = el('div', { class: 'divider', title: 'Drag to Move the Divider' });
				pane.append(ui.divider);
				attachDivider(pane);
			}
			ui.stage.append(pane);
			attachPointer(ui.canvases[index]);
		});
		ui.onionGroup.hidden = state.mode !== 'onion';
		ui.diffGroup.hidden = state.mode !== 'difference';
		ui.blinkGroup.hidden = state.mode !== 'blink';
		for (const node of ui.toolbar.querySelectorAll('[data-action="mode"]')) node.setAttribute('aria-pressed', String(node.dataset.mode === state.mode));
		startBlink();
		if (!state.fitted && extent().width) {
			state.fitted = true;
			fit();
		}
		changed();
	}

	function attachDivider(pane) {
		let dragging = false;
		ui.divider.addEventListener('pointerdown', event => {
			dragging = true;
			ui.divider.setPointerCapture?.(event.pointerId);
			event.stopPropagation();
		});
		ui.divider.addEventListener('pointermove', event => {
			if (!dragging) return;
			const rect = pane.getBoundingClientRect();
			state.divider = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width));
			schedule();
		});
		const end = () => { dragging = false; };
		ui.divider.addEventListener('pointerup', end);
		ui.divider.addEventListener('pointercancel', end);
	}

	function startBlink() {
		clearInterval(blinkTimer);
		blinkTimer = undefined;
		const pause = ui.toolbar?.querySelector('[data-action="blink-pause"]');
		if (state.mode !== 'blink' || state.blinkPaused || document.visibilityState === 'hidden') {
			if (pause) pause.textContent = state.blinkPaused ? 'Play' : 'Pause';
			return;
		}
		if (pause) pause.textContent = 'Pause';
		blinkTimer = setInterval(() => {
			state.blinkSide = state.blinkSide === 'a' ? 'b' : 'a';
			schedule();
		}, state.blinkMs);
	}

	function toolbarClick(event) {
		const target = event.target.closest('[data-action]');
		if (!target) return;
		switch (target.dataset.action) {
			case 'mode':
				if (state.mode === target.dataset.mode) return;
				state.mode = target.dataset.mode;
				layoutStage();
				break;
			case 'fit': fit(); break;
			case 'actual': setZoom(1); break;
			case 'zoom-in': setZoom(state.zoom.zoom * 2); break;
			case 'zoom-out': setZoom(state.zoom.zoom / 2); break;
			case 'blink-pause':
				state.blinkPaused = !state.blinkPaused;
				startBlink();
				break;
			case 'blink-swap':
				state.blinkSide = state.blinkSide === 'a' ? 'b' : 'a';
				schedule();
				break;
			case 'jump-max': {
				const at = state.metrics?.maxAt;
				if (at) centerOn(at[0], at[1], 8);
				break;
			}
		}
	}

	function sideText(side, info) {
		if (!info) return '';
		const parts = [`${info.width} × ${info.height}`];
		if (info.format) parts.push(info.format);
		if (info.codec) parts.push(info.codec);
		if (info.colorSpace) parts.push(String(info.colorSpace).replace(/^kCGColorSpace/, ''));
		if (info.transfer && info.transfer !== 'SDR') parts.push(`${info.transfer} (Shown Tone-Mapped)`);
		if (info.bitsPerComponent) parts.push(`${info.bitsPerComponent}-bit`);
		if (info.bitDepth) parts.push(`${info.bitDepth}-bit`);
		if (info.alpha) parts.push('Alpha');
		if (info.frames && state.view === 'video') parts.push(`${info.frames} frames`);
		return `${side}: ${info.name} (${parts.join(', ')})`;
	}

	function showNotes() {
		if (!ui.notes) return;
		const lines = [sideText('A', state.sides.a.info), sideText('B', state.sides.b.info)].filter(Boolean);
		ui.notes.replaceChildren(...state.notes.map(text => el('li', { text })));
		ui.notes.title = lines.join('\n');
		ui.stage?.querySelectorAll('.tag.a').forEach(tag => { if (tag.textContent.startsWith('A:')) tag.title = lines[0] ?? ''; });
		ui.stage?.querySelectorAll('.tag.b').forEach(tag => { tag.title = lines[1] ?? ''; });
	}

	function showMetrics() {
		if (!ui.metrics) return;
		const result = state.metrics, verdict = state.verdict;
		if (!result) {
			ui.metrics.textContent = '';
			ui.badge.className = 'badge pending';
			ui.badge.textContent = 'Measuring';
			return;
		}
		ui.badge.className = `badge ${verdict?.status ?? 'pending'}`;
		ui.badge.textContent = { pass: 'Pass', fail: 'Fail', error: 'Error', pending: 'Measuring' }[verdict?.status ?? 'pending'];
		ui.badge.title = verdict?.reasons?.join('\n') ?? '';
		if (result.error) ui.metrics.textContent = result.error;
		else if (result.sizeMismatch) ui.metrics.textContent = `Sizes differ: A ${result.a.join(' × ')}, B ${result.b.join(' × ')}. Shown from the top left corner; no metrics.`;
		else {
			const parts = [`Max ${Core.formatLevel(result.maxAbs)}`, `Mean ${Core.formatLevel(result.meanAbs)}`, `PSNR ${Core.formatPsnr(result)} dB`, `SSIM ${Core.formatSsim(result.ssim)}`, `Different ${Core.formatShare(result.overShare)} (> ${state.threshold})`];
			if (state.view === 'video') parts.unshift(`Worst of ${result.frames} frames:`);
			if (state.view === 'video') parts.push(`Flicker ${Core.formatLevel(result.flicker)}`);
			if (verdict?.status === 'fail') parts.push(`— ${verdict.reasons.join('; ')}`);
			ui.metrics.textContent = parts.join('   ');
		}
		ui.jump.hidden = !(state.view === 'pair' && result.maxAt && result.maxAbs > 0);
	}

	function setStatus(text, error) {
		if (!ui.status) return;
		ui.status.textContent = text;
		ui.status.classList.toggle('error', Boolean(error));
	}

	async function receivePair(message) {
		state.sides.a.info = message.a;
		state.sides.b.info = message.b;
		state.notes = message.notes ?? [];
		state.threshold = message.pixelThreshold ?? state.threshold;
		if (ui.threshold) ui.threshold.value = state.threshold;
		const [a, b] = await Promise.all([decode(message.preview.a.png), decode(message.preview.b.png)]);
		setLayers(a, b, message.preview.scale, { width: message.a.width, height: message.a.height }, { width: message.b.width, height: message.b.height });
		showNotes();
	}

	function setLayers(a, b, scale, fullA, fullB) {
		state.sides.a.base = a;
		state.sides.b.base = b;
		state.sides.a.full = fullA;
		state.sides.b.full = fullB;
		state.sides.a.detail = state.sides.b.detail = null;
		state.scale = scale;
		state.diff = { base: null, detail: null, key: '' };
		state.regionSeq++;
		decoded();
		if (!state.fitted) {
			state.fitted = true;
			fit();
		} else {
			changed();
		}
	}

	// ——— Video ———

	function buildVideoBar() {
		ui.slider = el('input', { type: 'range', min: 0, max: 0, step: 1, value: 0, class: 'slider', 'aria-label': 'Frame' });
		ui.frameLabel = el('span', { class: 'frame-label' });
		ui.graphMetric = el('select', { class: 'graph-metric' }, ...[['ssim', 'SSIM'], ['psnr', 'PSNR'], ['meanAbs', 'Mean Difference'], ['maxAbs', 'Max Difference'], ['overShare', 'Different Pixels'], ['flicker', 'Flicker']].map(([value, text]) => el('option', { value, text })));
		ui.graph = el('canvas', { class: 'graph', title: 'Click to Go to a Frame' });
		ui.worst = el('div', { class: 'worst' });
		const bar = el('div', { class: 'videobar' }, button('◀', 'prev', { title: 'Previous Frame (Left Arrow)' }), ui.slider, button('▶', 'next', { title: 'Next Frame (Right Arrow)' }), ui.frameLabel, ui.graphMetric);
		app.append(bar, el('div', { class: 'graph-row' }, ui.graph, ui.worst));
		bar.addEventListener('click', event => {
			const action = event.target.closest('[data-action]')?.dataset.action;
			if (action === 'prev') goToFrame(state.video.index - 1);
			if (action === 'next') goToFrame(state.video.index + 1);
		});
		ui.slider.addEventListener('input', () => goToFrame(Number(ui.slider.value)));
		ui.graphMetric.addEventListener('change', schedule);
		ui.graph.addEventListener('click', event => {
			const rect = ui.graph.getBoundingClientRect();
			const count = state.video?.times.length ?? 0;
			if (count) goToFrame(Math.round((event.clientX - rect.left) / rect.width * (count - 1)));
		});
		ui.worst.addEventListener('click', event => {
			const frame = event.target.closest('[data-frame]')?.dataset.frame;
			if (frame !== undefined) goToFrame(Number(frame));
		});
	}

	function goToFrame(index) {
		const video = state.video;
		if (!video || !video.times.length) return;
		const next = Math.max(0, Math.min(video.times.length - 1, index));
		video.index = next;
		ui.slider.value = String(next);
		showFrameLabel();
		post({ type: 'frame', index: next });
	}

	function showFrameLabel() {
		const video = state.video;
		const [ta, tb] = video.times[video.index] ?? [0, 0];
		const metric = video.frames[video.index];
		const values = metric ? `   SSIM ${Core.formatSsim(metric.ssim)}   PSNR ${Core.formatPsnr(metric)}` : '';
		ui.frameLabel.textContent = `Frame ${video.index + 1} of ${video.times.length}   A ${ta.toFixed(3)} s · B ${tb.toFixed(3)} s${values}`;
	}

	function receiveVideo(message) {
		state.sides.a.info = message.a;
		state.sides.b.info = message.b;
		state.notes = message.notes ?? [];
		state.threshold = message.pixelThreshold ?? state.threshold;
		if (ui.threshold) ui.threshold.value = state.threshold;
		const index = Math.min(state.video?.index ?? 0, Math.max(0, message.times.length - 1));
		state.video = { times: message.times, frames: [], index, summary: null, shown: -1 };
		ui.slider.max = String(Math.max(0, message.times.length - 1));
		showNotes();
		goToFrame(index);
	}

	async function receiveFrame(message) {
		if (!state.video || message.index !== state.video.index) return;
		const [a, b] = await Promise.all([decode(message.a.png), decode(message.b.png)]);
		if (message.index !== state.video.index) return;
		state.video.shown = message.index;
		setLayers(a, b, message.scale, { width: message.a.fullWidth, height: message.a.fullHeight }, { width: message.b.fullWidth, height: message.b.fullHeight });
		app.dataset.frame = String(message.index);
		if (state.probe) requestProbe(state.probe.x, state.probe.y);
	}

	function drawGraph() {
		const canvas = ui.graph;
		if (!canvas) return;
		const ratio = sizeCanvas(canvas);
		const context = canvas.getContext('2d');
		const { width, height } = canvas;
		context.setTransform(1, 0, 0, 1, 0, 0);
		context.clearRect(0, 0, width, height);
		const video = state.video;
		const count = video.times.length;
		if (count < 1) return;
		const key = ui.graphMetric.value;
		const values = video.frames.map(frame => (frame ? frame[key] : undefined));
		const finite = values.filter(Number.isFinite);
		const style = getComputedStyle(document.body);
		const x = index => (count === 1 ? width / 2 : (index / (count - 1)) * (width - 2 * ratio) + ratio);
		if (finite.length) {
			let low = Math.min(...finite), high = Math.max(...finite);
			if (key === 'ssim') high = Math.max(high, 1);
			if (high - low < 1e-9) { low -= 1; high += 1; }
			const y = value => height - ratio * 4 - ((value - low) / (high - low)) * (height - ratio * 8);
			context.strokeStyle = style.getPropertyValue('--focus').trim() || '#2479d4';
			context.lineWidth = ratio;
			context.beginPath();
			let started = false;
			values.forEach((value, index) => {
				if (!Number.isFinite(value)) { started = false; return; }
				if (started) context.lineTo(x(index), y(value));
				else context.moveTo(x(index), y(value));
				started = true;
			});
			context.stroke();
		}
		context.fillStyle = style.getPropertyValue('--fail').trim() || '#d04040';
		for (const frame of video.worst ?? []) context.fillRect(x(frame) - ratio, 0, 2 * ratio, ratio * 4);
		context.fillStyle = style.getPropertyValue('--ink').trim() || '#888';
		context.fillRect(x(video.index) - ratio / 2, 0, ratio, height);
	}

	function receiveFrameMetrics(message) {
		const video = state.video;
		if (!video) return;
		if (message.reset) video.frames = [];
		for (const frame of message.frames) video.frames[frame.frame] = frame;
		video.worst = Core.worstFrames(video.frames.filter(Boolean), 10);
		showWorst();
		showFrameLabel();
		schedule();
	}

	function showWorst() {
		const video = state.video;
		ui.worst.replaceChildren(el('span', { class: 'title', text: video.worst?.length ? 'Worst Frames' : 'No Differing Frames Yet' }), ...(video.worst ?? []).map(frame => button(String(frame + 1), 'worst', { 'data-frame': frame, title: `Frame ${frame + 1}: SSIM ${Core.formatSsim(video.frames[frame]?.ssim)}` })));
	}

	// ——— Folder ———

	function buildFolder() {
		app.replaceChildren();
		ui = {};
		const folder = state.folder;
		ui.status = el('span', { class: 'status' });
		ui.progress = el('progress', { class: 'progress', max: 1, value: 0 });
		ui.counts = el('span', { class: 'counts' });
		ui.head = el('div', { class: 'folder-head' },
			el('span', { text: `A: ${folder.labelA}`, title: folder.labelA }), el('span', { text: `B: ${folder.labelB}`, title: folder.labelB }), el('span', { class: 'spacer' }),
			ui.counts, ui.progress, button('Export Summary', 'export'), button('Thresholds…', 'settings'));
		const columns = [...Core.COLUMNS.filter(column => folder.hasVideo || column.key !== 'flicker'), { key: 'reasons', title: 'Notes' }, { key: 'open', title: '' }];
		ui.thead = el('tr', {}, ...columns.map(column => el('th', { text: column.title, 'data-sort': column.key, scope: 'col' })));
		ui.tbody = el('tbody');
		ui.unmatched = el('div', { class: 'unmatched' });
		ui.table = el('div', { class: 'folder' }, el('table', {}, el('thead', {}, ui.thead), ui.tbody), ui.unmatched);
		app.append(ui.head, ui.table, el('div', { class: 'footer' }, ui.status));
		ui.columns = columns;
		ui.head.addEventListener('click', event => {
			const action = event.target.closest('[data-action]')?.dataset.action;
			if (action === 'export' || action === 'settings') post({ type: action });
		});
		ui.thead.addEventListener('click', event => {
			const key = event.target.closest('th')?.dataset.sort;
			if (!key || key === 'open' || key === 'reasons') return;
			folder.descending = folder.sort === key ? !folder.descending : false;
			folder.sort = key;
			renderFolder();
		});
		ui.tbody.addEventListener('click', event => {
			const open = event.target.closest('[data-open]');
			if (open) post({ type: 'openPair', index: Number(open.dataset.open) });
		});
		ui.tbody.addEventListener('dblclick', event => {
			const row = event.target.closest('tr[data-index]');
			if (row) post({ type: 'openPair', index: Number(row.dataset.index) });
		});
		const list = (title, files) => (files.length ? el('details', {}, el('summary', { text: `${title}: ${files.length}` }), el('ul', {}, ...files.slice(0, 1000).map(file => el('li', { text: file })))) : null);
		ui.unmatched.append(...[list('Only in A', folder.onlyA), list('Only in B', folder.onlyB)].filter(Boolean));
		renderFolder();
	}

	function renderFolder() {
		const folder = state.folder;
		if (!folder || !ui.tbody) return;
		for (const th of ui.thead.children) th.setAttribute('aria-sort', th.dataset.sort === folder.sort ? (folder.descending ? 'descending' : 'ascending') : 'none');
		const rows = Core.sortRows(folder.rows, folder.sort, folder.descending);
		ui.tbody.replaceChildren(...rows.map(row => {
			const status = row.verdict?.status ?? 'pending';
			const cells = ui.columns.map(column => {
				if (column.key === 'name') return el('td', { text: row.name, title: row.by === 'name' ? 'Matched by File Name' : '' });
				if (column.key === 'status') return el('td', { class: 'result' }, el('span', { class: `badge ${status}`, text: { pass: 'Pass', fail: 'Fail', error: 'Error', pending: '…' }[status] }));
				if (column.key === 'reasons') return el('td', { class: 'reasons', text: row.result?.error ?? (row.verdict?.reasons ?? []).join('; ') });
				if (column.key === 'open') return el('td', {}, button('Open Pair', 'open', { 'data-open': row.index }));
				return el('td', { class: column.key, text: row.result && !row.result.error && !row.result.sizeMismatch ? column.format(row) : '—' });
			});
			return el('tr', { 'data-index': row.index, 'data-status': status }, ...cells);
		}));
		const measured = folder.rows.filter(row => row.result).length;
		ui.progress.max = Math.max(1, folder.rows.length);
		ui.progress.value = measured;
		const count = status => folder.rows.filter(row => row.verdict?.status === status).length;
		ui.counts.textContent = `${folder.rows.length} pairs: ${count('pass')} passed, ${count('fail')} failed, ${count('error')} errors`;
	}

	// ——— Messages ———

	window.addEventListener('message', async event => {
		const message = event.data;
		if (!message || typeof message.type !== 'string') return;
		switch (message.type) {
			case 'init':
				state.view = message.view;
				state.labels = message.labels;
				if (message.view === 'folder') {
					app.replaceChildren(el('div', { class: 'footer' }, ui.status = el('span', { class: 'status', text: 'Matching files…' })));
				} else {
					buildViewer();
				}
				break;
			case 'status':
				setStatus(message.text, false);
				break;
			case 'error':
				setStatus(message.text, true);
				break;
			case 'pair':
				await receivePair(message);
				break;
			case 'metrics':
				state.metrics = message.result;
				state.verdict = message.verdict;
				showMetrics();
				break;
			case 'region':
				await receiveRegion(message);
				break;
			case 'probe':
				showProbe(message);
				break;
			case 'video':
				receiveVideo(message);
				break;
			case 'frame':
				await receiveFrame(message);
				break;
			case 'frameMetrics':
				receiveFrameMetrics(message);
				break;
			case 'videoSummary':
				state.metrics = message.result;
				state.verdict = message.verdict;
				if (state.video && message.result?.worst) state.video.worst = message.result.worst;
				if (state.video) showWorst();
				showMetrics();
				schedule();
				break;
			case 'folder':
				state.folder = { ...message, sort: state.folder?.sort ?? 'status', descending: state.folder?.descending ?? false, hasVideo: message.rows.some(row => row.kind === 'video') };
				buildFolder();
				break;
			case 'pairResult': {
				const row = state.folder?.rows.find(item => item.index === message.index);
				if (row) Object.assign(row, message);
				renderFolder();
				break;
			}
		}
	});

	document.addEventListener('keydown', event => {
		if (!ui.canvases || event.target.closest?.('input, select')) return;
		const key = event.key;
		if (key === '0') fit();
		else if (key === '1') setZoom(1);
		else if (key === '+' || key === '=') setZoom(state.zoom.zoom * 2);
		else if (key === '-') setZoom(state.zoom.zoom / 2);
		else if (key === ' ' && state.mode === 'blink') { state.blinkSide = state.blinkSide === 'a' ? 'b' : 'a'; schedule(); }
		else if (key === 'ArrowLeft' && state.video) goToFrame(state.video.index - 1);
		else if (key === 'ArrowRight' && state.video) goToFrame(state.video.index + 1);
		else return;
		event.preventDefault();
	});
	document.addEventListener('visibilitychange', startBlink);
	new ResizeObserver(() => changed()).observe(app);

	post({ type: 'ready' });
})();
