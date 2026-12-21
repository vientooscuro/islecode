'use strict';
// The Frame Budget page. It keeps a ring of the frames the host sends, draws them on a canvas as stacked bars at most
// once per animation frame and only after a change, and shows the host's statistics. Names from the app only ever go
// in textContent.
(function () {
	const host = acquireVsCodeApi();
	const mac = document.body.dataset.mac === 'true';
	const PALETTE = [['--vscode-charts-blue', '#3794ff'], ['--vscode-charts-green', '#89d185'], ['--vscode-charts-purple', '#b180d7'], ['--vscode-charts-yellow', '#cca700'], ['--vscode-charts-orange', '#d18616']];

	let capacity = 300;
	let frames = [];
	let stats;
	let comparison;
	let paused = false;
	let running;
	let source;
	let dirty = true;
	let scheduled = false;
	const colors = new Map();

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
	const ms = value => (value === undefined || value === null || !Number.isFinite(value) ? '–' : value.toFixed(2));
	const percent = value => (value === undefined || value === null || !Number.isFinite(value) ? '–' : `${(value * 100).toFixed(1)}%`);
	const signed = (value, digits = 2) => (!Number.isFinite(value) ? '–' : `${value > 0 ? '+' : value < 0 ? '−' : '±'}${Math.abs(value).toFixed(digits)}`);
	const count = value => Number(value ?? 0).toLocaleString();

	const app = document.getElementById('app');
	const toolbar = element('div', 'toolbar');
	const summary = element('div', 'summary');
	const pause = button('Pause', 'pause', 'Stop taking new frames, to look at these');
	toolbar.append(summary, element('span', 'spacer'), pause, button('Clear', 'clear'), button('Save Baseline...', 'saveBaseline', 'Save the frames in the window to compare a later run with them'), button('Compare with Baseline...', 'compare'), button('Export Report...', 'exportReport', 'Save a Markdown report of this run'));
	const empty = element('div', 'empty');
	const emptyText = element('p', undefined);
	const emptyActions = element('div', 'empty-actions');
	if (mac) emptyActions.append(button('Attach to Simulator Signposts...', 'attachSimulator'), button('Launch on Device with Console...', 'launchOnDevice'), button('Record Device Signposts...', 'recordDevice'));
	emptyActions.append(button('Import Trace or Log...', 'importFile'), button('Open Settings', 'settings'));
	empty.append(emptyText, emptyActions);
	const body = element('div', 'body');
	const chartBox = element('div', 'chart');
	const canvas = element('canvas');
	canvas.setAttribute('role', 'img');
	const legend = element('div', 'legend');
	chartBox.append(canvas, legend);
	const side = element('div', 'side');
	const table = element('table', 'stages');
	const compareBox = element('div', 'comparison');
	compareBox.hidden = true;
	side.append(table, compareBox);
	body.append(chartBox, side);
	app.append(toolbar, empty, body);

	const color = name => {
		let value = colors.get(name);
		if (!value) {
			const style = getComputedStyle(document.body);
			const index = colors.size;
			const [variable, fallback] = PALETTE[index % PALETTE.length];
			value = index < PALETTE.length ? (style.getPropertyValue(variable).trim() || fallback) : `hsl(${(index * 67) % 360} 55% 55%)`;
			colors.set(name, value);
		}
		return value;
	};
	const themeColor = (variable, fallback) => getComputedStyle(document.body).getPropertyValue(variable).trim() || fallback;

	function schedule() {
		dirty = true;
		if (scheduled) return;
		scheduled = true;
		requestAnimationFrame(() => {
			scheduled = false;
			if (dirty && document.visibilityState !== 'hidden') render();
		});
	}

	function renderSummary() {
		summary.textContent = '';
		const add = (label, value, className) => {
			const item = element('span', `metric${className ? ' ' + className : ''}`);
			item.append(element('span', 'label', label), element('span', 'value', value));
			summary.append(item);
		};
		if (stats) {
			add('FPS', stats.fps === undefined ? '–' : stats.fps.toFixed(1));
			add('Frames', count(stats.frames));
			add('Over Budget', `${count(stats.over)} (${percent(stats.frames ? stats.over / stats.frames : undefined)})`, stats.over ? 'bad' : '');
			add('Budget', `${ms(stats.budgetMs)} ms`);
			if (stats.verdict.pass !== undefined) add('Verdict', stats.verdict.text, stats.verdict.pass ? 'good' : 'bad');
		}
		const where = element('span', 'source', [running ? `● ${running}` : source?.label, source?.device].filter(Boolean).join(' · '));
		summary.append(where);
		pause.textContent = paused ? 'Resume' : 'Pause';
		pause.setAttribute('aria-pressed', String(paused));
	}

	function renderTable() {
		table.textContent = '';
		const head = element('tr');
		for (const name of ['Stage', 'p50', 'p90', 'p99', 'Max', 'Share of Budget']) head.append(element('th', undefined, name));
		const thead = element('thead');
		thead.append(head);
		const tbody = element('tbody');
		const row = (item, label, swatch) => {
			const tr = element('tr');
			const name = element('td', 'name');
			if (swatch) {
				const box = element('span', 'swatch');
				box.style.background = color(item.name);
				name.append(box);
			}
			name.append(element('span', undefined, label));
			const bar = element('td', 'share');
			const fill = element('span', 'fill');
			fill.style.width = `${Math.min(100, (item.share ?? 0) * 100)}%`;
			if ((item.share ?? 0) > 1) fill.classList.add('over');
			bar.append(fill, element('span', 'text', percent(item.share)));
			tr.append(name, element('td', undefined, ms(item.p50)), element('td', undefined, ms(item.p90)), element('td', undefined, ms(item.p99)), element('td', undefined, ms(item.max)), bar);
			return tr;
		};
		for (const stage of stats?.stages ?? []) tbody.append(row(stage, stage.name, true));
		if (stats?.total?.count) {
			const total = row(stats.total, stats.totalStage ?? 'Frame', false);
			total.className = 'total';
			tbody.append(total);
		}
		table.append(thead, tbody);
	}

	function renderComparison() {
		compareBox.textContent = '';
		compareBox.hidden = !comparison;
		if (!comparison) return;
		const head = element('div', 'comparison-head');
		head.append(element('span', 'title', `Compared with ${comparison.baseline.name} (${count(comparison.baseline.frames)} frames)`), button('Clear Comparison', 'clearComparison'));
		const grid = element('table', 'compare');
		const tr = element('tr');
		for (const name of ['Stage', 'Baseline p50', 'Now p50', 'Change', '95% Interval', 'p', 'Hint']) tr.append(element('th', undefined, name));
		const thead = element('thead');
		thead.append(tr);
		const tbody = element('tbody');
		const HINTS = { faster: 'Faster', slower: 'Slower', unclear: 'No Clear Change' };
		const row = (item, total) => {
			const line = element('tr', total ? 'total' : '');
			if (item.missing) {
				line.append(element('td', 'name', item.name), element('td', 'missing', `Only in ${item.missing === 'now' ? 'the baseline' : 'this run'}`));
				line.lastChild.colSpan = 6;
				return line;
			}
			line.append(
				element('td', 'name', item.name), element('td', undefined, ms(item.before)), element('td', undefined, ms(item.after)),
				element('td', undefined, `${signed(item.delta)} (${item.percent === undefined ? '–' : signed(item.percent, 1) + '%'})`),
				element('td', undefined, `${signed(item.ci.low)} … ${signed(item.ci.high)}`), element('td', undefined, item.p < 0.001 ? '< 0.001' : item.p.toFixed(3)),
				element('td', `hint ${item.verdict}`, HINTS[item.verdict]),
			);
			return line;
		};
		for (const item of comparison.stages) tbody.append(row(item, false));
		tbody.append(row(comparison.total, true));
		grid.append(thead, tbody);
		compareBox.append(head, grid);
	}

	function renderLegend() {
		legend.textContent = '';
		for (const stage of stats?.stages ?? []) {
			const item = element('span', 'item');
			const box = element('span', 'swatch');
			box.style.background = color(stage.name);
			item.append(box, element('span', undefined, stage.name));
			legend.append(item);
		}
		if (stats?.totalStage) {
			const item = element('span', 'item');
			item.append(element('span', 'swatch rest'), element('span', undefined, `Rest of ${stats.totalStage}`));
			legend.append(item);
		}
	}

	function drawChart() {
		const ratio = window.devicePixelRatio || 1;
		const width = Math.max(1, canvas.clientWidth);
		const height = Math.max(1, canvas.clientHeight);
		if (canvas.width !== Math.round(width * ratio) || canvas.height !== Math.round(height * ratio)) {
			canvas.width = Math.round(width * ratio);
			canvas.height = Math.round(height * ratio);
		}
		const context = canvas.getContext('2d');
		context.setTransform(ratio, 0, 0, ratio, 0, 0);
		context.clearRect(0, 0, width, height);
		const budget = stats?.budgetMs ?? 33.3;
		let top = budget * 1.25;
		for (const frame of frames) if (frame.total > top) top = frame.total;
		top = Math.min(top * 1.05, budget * 4);
		const left = 36;
		const plot = width - left - 4;
		const y = value => height - 14 - (Math.min(value, top) / top) * (height - 22);
		const ink = themeColor('--vscode-descriptionForeground', '#888');
		const red = themeColor('--vscode-charts-red', '#f14c4c');
		context.font = '10px ' + (themeColor('--vscode-font-family', 'sans-serif'));
		context.fillStyle = ink;
		context.strokeStyle = themeColor('--vscode-panel-border', 'rgba(128,128,128,0.35)');
		context.lineWidth = 1;
		for (const value of [0, budget / 2, budget]) {
			context.beginPath();
			context.moveTo(left, Math.round(y(value)) + 0.5);
			context.lineTo(width, Math.round(y(value)) + 0.5);
			context.stroke();
			context.fillText(String(Number(value.toFixed(1))), 2, y(value) + 3);
		}
		const slot = plot / Math.max(capacity, 1);
		const barWidth = Math.max(1, slot - (slot > 3 ? 1 : 0));
		const start = left + (capacity - frames.length) * slot;
		let over = 0;
		frames.forEach((frame, index) => {
			const x = start + index * slot;
			let base = 0;
			for (const [stage, value] of frame.parts) {
				context.fillStyle = color(stage);
				context.fillRect(x, y(base + value), barWidth, y(base) - y(base + value));
				base += value;
			}
			if (frame.total > base + 1e-9) {
				context.fillStyle = themeColor('--vscode-disabledForeground', 'rgba(128,128,128,0.6)');
				context.fillRect(x, y(frame.total), barWidth, y(base) - y(frame.total));
			}
			if (frame.over) {
				over++;
				// The part over the budget is tinted, and a mark on top finds the frame when the bars are thin.
				context.fillStyle = red;
				context.globalAlpha = 0.55;
				context.fillRect(x, y(frame.total), barWidth, Math.max(1, y(budget) - y(frame.total)));
				context.globalAlpha = 1;
				context.fillRect(x, 2, barWidth, 3);
			}
		});
		context.strokeStyle = red;
		context.setLineDash([4, 3]);
		context.beginPath();
		context.moveTo(left, Math.round(y(budget)) + 0.5);
		context.lineTo(width, Math.round(y(budget)) + 0.5);
		context.stroke();
		context.setLineDash([]);
		canvas.dataset.bars = String(frames.length);
		canvas.dataset.over = String(over);
		canvas.setAttribute('aria-label', `${frames.length} frames, ${over} over the budget of ${budget} ms`);
	}

	function render() {
		dirty = false;
		const nothing = !frames.length;
		empty.hidden = !nothing;
		body.hidden = nothing;
		emptyText.textContent = running ? `${running}: waiting for frame times...` : mac
			? 'No frame times yet. Run the app with timing output that matches the patterns, attach to a simulator, launch on a device or import a trace.'
			: 'No frame times yet. Debug an app with timing output or import an exported trace table or log.';
		renderSummary();
		if (nothing) return;
		renderLegend();
		renderTable();
		renderComparison();
		drawChart();
	}

	window.addEventListener('message', event => {
		const message = event.data;
		if (!message || typeof message !== 'object') return;
		if (message.type === 'reset') {
			capacity = message.capacity ?? capacity;
			frames = (message.frames ?? []).slice(-capacity);
			stats = message.stats;
			paused = !!message.paused;
			running = message.running;
			source = message.source;
			comparison = message.comparison;
			if (!frames.length) colors.clear();
			schedule();
		} else if (message.type === 'frames') {
			frames.push(...(message.frames ?? []));
			if (frames.length > capacity) frames.splice(0, frames.length - capacity);
			stats = message.stats;
			schedule();
		}
	});

	app.addEventListener('click', event => {
		const target = event.target.closest('button[data-action]');
		if (!target) return;
		const action = target.dataset.action;
		if (action === 'pause') {
			paused = !paused;
			host.postMessage({ type: 'pause', paused });
			schedule();
		} else {
			host.postMessage({ type: 'action', action });
		}
	});
	new ResizeObserver(() => schedule()).observe(chartBox);
	document.addEventListener('visibilitychange', () => dirty && schedule());
	schedule();
	host.postMessage({ type: 'ready' });
})();
