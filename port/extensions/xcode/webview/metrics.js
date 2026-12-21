'use strict';
// Both surfaces use the same units, gap rules and host-issued session keys. Webviews
// own only presentation state. All measurements arrive from the selected sampler.
(() => {
	const host = acquireVsCodeApi();
	const app = document.querySelector('#app');
	const metrics = {
		cpu: { label: 'CPU', title: 'CPU Usage', unit: '%', key: 'cpuPercent', icon: 'M4 4H16V16H4ZM7 7H13V13H7ZM7 2V4M13 2V4M7 16V18M13 16V18M2 7H4M2 13H4M16 7H18M16 13H18' },
		memory: { label: 'Memory', title: 'Memory Footprint', unit: 'B', key: 'footprintBytes', icon: 'M3 5H17Q18 5 18 6V14H2V6Q2 5 3 5ZM5 8V11M8 8V11M12 8V11M15 8V11M5 14V16M8 14V16M12 14V16M15 14V16' },
		energy: { label: 'Energy', summaryLabel: 'Energy Impact', title: 'Relative Impact', unit: 'pts', key: 'relativeImpact', icon: 'M12 1L3 12H9L8 19L17 8H11Z' },
		disk: { label: 'Disk', title: 'Disk Throughput', unit: 'B/s', pair: [['Read', 'diskReadBps'], ['Write', 'diskWriteBps']], icon: 'M2 12L4 5Q4 4 6 4H14Q16 4 16 5L18 12M4 11H16Q18 11 18 13V14Q18 16 16 16H4Q2 16 2 14V13Q2 11 4 11ZM14 13.5H15' },
		network: { label: 'Network', title: 'Network Throughput', unit: 'B/s', pair: [['Received', 'networkInBps'], ['Sent', 'networkOutBps']], icon: 'M18 10A8 8 0 1 1 2 10A8 8 0 1 1 18 10M2 10H18M10 2C5 6 5 14 10 18C15 14 15 6 10 2Z' },
	};
	const power = { title: 'Power', unit: 'mW', key: 'powerMilliwatts' };
	const score = { title: 'Device Power Score', label: 'Score', summaryLabel: 'Power Score', unit: '', key: 'powerScore' };
	const wakes = { title: 'Wakeups', unit: '/s', key: 'wakeupsPerSec' };
	const overhead = { title: 'Wake Overhead', unit: 'pts' };
	const counters = [metrics.energy, score, power, wakes];
	const channels = [...counters, metrics.cpu];
	const platforms = { macOS: 'macOS', macCatalyst: 'Mac Catalyst', simulator: 'iOS Simulator', iPhone: 'iPhone' };
	const mac = 'M3 3H17Q18 3 18 4V13Q18 14 17 14H3Q2 14 2 13V4Q2 3 3 3ZM7 17H13M10 14V17';
	const phone = 'M7 2H13Q15 2 15 4V16Q15 18 13 18H7Q5 18 5 16V4Q5 2 7 2ZM9 4H11M9 16H11';
	const device = () => session.platform === 'iPhone';
	const number = Number.isFinite;
	const clock = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' });
	let state, ui, session;
	let seconds = 60;
	let cursor, channel;
	const message = (type, extra = {}) => host.postMessage({ type, id: state.selected, ...extra });

	function node(tag, className, ...children) {
		const element = document.createElement(tag);
		if (className) element.className = className;
		element.append(...children);
		return element;
	}

	function svg(tag, attributes, ...children) {
		const element = document.createElementNS('http://www.w3.org/2000/svg', tag);
		for (const [key, value] of Object.entries(attributes)) element.setAttribute(key, value);
		element.append(...children);
		return element;
	}

	const icon = d => svg('svg', { class: 'icon', viewBox: '0 0 20 20', 'aria-hidden': true }, svg('path', { d }));
	const span = (cls, text) => node('span', cls, text);
	const label = (el, title) => { el.setAttribute('aria-label', title); return el; };
	const toggle = (el, active) => el.setAttribute('aria-pressed', String(active));

	function units(value, unit) {
		if (!number(value)) return [device() ? 'Unavailable' : 'N/A', ''];
		let i = 0;
		if (unit.startsWith('B')) {
			while (value >= 1000 && i < 4) { value /= 1000; i++; }
			unit = ['', 'K', 'M', 'G', 'T'][i] + unit;
		}
		const digits = value < 10 ? 2 : value < 100 || unit === 'pts' ? 1 : 0;
		const text = value > 0 && value < .01 ? '<0.01' : String(Number(value.toFixed(digits)));
		return [text, unit];
	}

	function format(value, unit) {
		const [amount, suffix] = units(value, unit);
		return amount + (suffix && !['%', '/s'].includes(suffix) ? ' ' : '') + suffix;
	}

	function valueOf(sample, metric) {
		if (!sample) return;
		if (metric === overhead) return number(sample.relativeImpact) && number(sample.cpuPercent) ? Math.max(0, sample.relativeImpact - sample.cpuPercent) : null;
		if (metric.key) return sample[metric.key];
		const [a, b] = metric.pair.map(([, key]) => sample[key]);
		return number(a) && number(b) ? a + b : undefined;
	}

	function niceMax(values) {
		const peak = Math.max(...values.filter(number));
		if (!(peak > 0)) return 1;
		const power = 10 ** Math.floor(Math.log10(peak));
		return [1, 1.25, 1.5, 2, 2.5, 5, 7.5, 10].find(multiplier => multiplier * power >= peak) * power;
	}

	function impactLevel(value) {
		if (!number(value)) return 'Unavailable';
		if (value === 0) return 'Zero';
		if (value < 10) return 'Low';
		if (value < 50) return 'Moderate';
		return value < 100 ? 'High' : 'Very High';
	}

	function buttons(summary) {
		const container = node('div', summary ? 'rows' : 'tabs');
		container.setAttribute('role', summary ? 'group' : 'tablist');
		label(container, 'Process Metrics');
		const buttons = [];
		for (const [key, spec] of Object.entries(metrics)) {
			const button = node('button', 'metric', icon(spec.icon), span('label', spec.label));
			button.dataset.metric = key;
			if (spec === metrics.energy) ui.energyButton = button;
			if (summary) {
				button.append(svg('svg', { class: 'spark', viewBox: '0 0 100 100', preserveAspectRatio: 'none', 'aria-hidden': true }), span('value', ''));
			} else {
				button.setAttribute('role', 'tab');
				button.setAttribute('aria-controls', 'report');
				button.id = 'tab-' + key;
				button.onkeydown = event => {
					const i = buttons.indexOf(button);
					const index = { ArrowLeft: i - 1, ArrowRight: i + 1, Home: 0, End: buttons.length - 1 }[event.key];
					if (!number(index)) return;
					event.preventDefault();
					const next = buttons[(index + buttons.length) % buttons.length];
					next.focus();
					next.click();
				};
			}
			button.onclick = () => message('metric', { metric: key });
			container.append(button);
			buttons.push(button);
		}
		ui.buttons = buttons;
		return container;
	}

	function mount(summary) {
		ui = { summary };
		app.className = summary ? 'summary' : 'detail';
		ui.name = span('process-name', '');
		ui.pid = span('pid', '');
		ui.select = label(node('select'), 'Debug Process');
		ui.select.onchange = () => message('session', { id: Number(ui.select.value) });
		ui.status = span('status', '');
		ui.status.setAttribute('role', 'status');
		ui.time = node('time');
		ui.badge = icon(mac);
		ui.platform = span('platform', '');
		ui.graph = label(node('button', 'quiet graph', icon('M7 4a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0M18 10a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0M7 16a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0M7 5l6 4M7 15l6-4')), 'Capture Memory Graph');
		ui.graph.onclick = () => message('memoryGraph');
		const process = node('div', 'process', ui.badge, ui.name, ui.pid, ui.platform, ui.select, ui.graph);
		ui.retry = node('button', 'secondary retry', 'Retry');
		ui.retry.onclick = () => message('retry');
		const live = node('div', 'live', ui.status, ui.time, ui.retry);
		const header = node('header', '', process, live);
		app.replaceChildren(header);
		if (summary) {
			app.append(buttons(true));
			return;
		}
		const instruments = node('button', 'secondary instruments', 'Open Instruments', icon('M5 15L15 5M6 5H15V14'));
		instruments.title = 'Open Instruments without starting a recording';
		instruments.onclick = () => message('instruments');
		header.append(instruments);
		ui.meter = node('section', 'meter');
		ui.comparison = node('section', 'comparison');
		ui.period = node('div', 'period');
		for (const count of [15, 30, 60]) {
			const button = node('button', '', count + ' s');
			button.onclick = () => { seconds = count; cursor = undefined; render(); };
			button.dataset.seconds = count;
			ui.period.append(button);
		}
		ui.chartTitle = node('h2');
		ui.channels = label(node('div', 'period channels'), 'Energy History');
		ui.channels.setAttribute('role', 'group');
		for (const spec of channels) {
			const button = node('button', '', spec === metrics.energy ? 'Impact' : spec.label ?? spec.title);
			button.onclick = () => { channel = spec; cursor = undefined; render(); };
			button.dataset.series = spec.key;
			ui.channels.append(button);
		}
		ui.legend = node('div', 'legend');
		ui.plot = node('div', 'plot');
		ui.plot.tabIndex = 0;
		ui.plot.setAttribute('role', 'slider');
		label(ui.plot, 'Inspect Sample');
		ui.plot.onpointermove = hover;
		ui.plot.onpointerleave = () => { cursor = undefined; showCursor(); };
		ui.plot.onkeydown = navigate;
		ui.plot.onblur = ui.plot.onpointerleave;
		ui.axis = node('div', 'scale');
		ui.times = node('div', 'times');
		ui.stats = node('div', 'stats');
		const top = node('div', 'chart-title', ui.chartTitle, ui.channels, ui.period);
		ui.diagnostics = diagnostics();
		const history = node('section', 'history', top, ui.legend, node('div', 'graph', ui.axis, ui.plot, ui.times), ui.stats, ui.diagnostics);
		ui.report = node('div', 'report', node('div', 'usage', ui.meter, ui.comparison), history);
		ui.report.id = 'report';
		ui.report.setAttribute('role', 'tabpanel');
		app.append(buttons(false), ui.report);
	}

	function processHeader() {
		const options = state.sessions.map(({ id, name, pid, platform, deviceIndex }) => {
			const label = deviceIndex ? platforms[platform] + ' (' + deviceIndex + ')' : platforms[platform];
			return [id, [name, label, 'PID ' + pid].filter(Boolean).join(' · ')];
		});
		const multiple = options.length > 1;
		const platform = platforms[session.platform] ?? '';
		ui.platform.textContent = platform;
		ui.platform.hidden = multiple || !platform;
		ui.graph.hidden = session.graph === false || (!ui.summary && state.metric !== 'memory');
		ui.graph.title = session.graph === 'frame' ? 'Show Frame Memory Graph'
			: device() ? 'Show Frame Memory Graph or Open an Xcode Snapshot' : 'Capture Memory Graph';
		label(ui.graph, ui.graph.title);
		ui.badge.firstChild.setAttribute('d', device() || session.platform === 'simulator' ? phone : mac);
		ui.select.hidden = !multiple;
		ui.name.hidden = ui.pid.hidden = multiple;
		ui.name.textContent = session.name;
		ui.name.title = options.find(([id]) => id === state.selected)[1];
		ui.pid.textContent = 'PID ' + session.pid;
		if (multiple && JSON.stringify(options) !== ui.options) {
			ui.options = JSON.stringify(options);
			ui.select.replaceChildren(...options.map(([id, text]) => new Option(text, id)));
		}
		if (ui.select.value !== String(state.selected)) ui.select.value = String(state.selected);
	}

	function freshness(last) {
		const status = { waiting: 'Connecting', live: 'Live', stale: 'No recent samples', unavailable: 'Counters unavailable' }[state.status] ?? 'Waiting';
		const time = last ? clock.format(last.time) : '';
		app.dataset.status = state.status;
		ui.retry.hidden = state.status !== 'unavailable';
		ui.retry.title = device() ? 'Connect the paired iPhone and check Developer Mode in Xcode, then retry.' : 'Reconnect to this process.';
		ui.status.title = time ? `${status} · Last sample at ${time}` : status;
		if (ui.status.textContent !== status) ui.status.textContent = status;
		ui.time.textContent = time;
	}


	function gauge(spec, last, values) {
		const value = valueOf(last, spec);
		const cores = last?.logicalCores;
		const capacity = spec === metrics.cpu ? cores * 100 : spec === metrics.memory ? last?.totalMemoryBytes : null;
		const fixed = capacity > 0 && !(value > capacity);
		const max = fixed ? capacity : niceMax(values);
		const arc = { d: 'M18 108 A92 92 0 0 1 202 108', pathLength: 100 };
		const dial = svg('svg', { viewBox: '0 0 220 115', 'aria-hidden': true }, svg('path', { ...arc, class: 'track' }));
		for (let i = 0; i <= 20; i++) {
			dial.append(svg('line', { x1: 30, y1: 108, x2: i % 5 ? 33 : 37, y2: 108, transform: `rotate(${i * 9} 110 108)` }));
		}
		if (number(value)) {
			const fraction = value / max;
			if (fraction > 0) dial.append(svg('path', { ...arc, class: 'fill', 'stroke-dasharray': `${fraction * 100} 100` }));
			dial.append(svg('circle', { cx: 18, cy: 108, r: 5, transform: `rotate(${fraction * 180} 110 108)` }));
		}
		const [amount, unit] = units(value, spec.unit);
		const reading = node('div', 'reading', span(number(value) ? 'amount' : 'amount missing', amount), span('unit', unit));
		const measured = fixed || values.length;
		const ends = node('div', 'ends', span('', measured ? '0' : ''), span('', measured ? format(max, spec.unit) : ''));
		const memory = device() ? 'Device physical memory' : 'Host physical memory';
		const caption = fixed ? (spec === metrics.cpu ? '100% per logical core' : memory) : values.length ? 'Scale based on visible samples' : 'No measurement available';
		ui.meter.replaceChildren(node('h2', '', spec.title), node('div', 'dial', dial, reading), ends, span('hint', caption));
	}

	function row(title, content, tone = '') {
		return node('div', 'row ' + tone, span('text', title), node('strong', '', content));
	}

	function breakdown(spec, last) {
		const cpu = spec === metrics.cpu;
		const total = cpu ? last?.logicalCores * 100 : last?.totalMemoryBytes;
		const busy = cpu ? last?.systemCpuPercent * last?.logicalCores : null;
		const appValue = valueOf(last, spec);
		const parts = cpu ? [appValue, busy - appValue, total - busy] : [appValue, last?.otherMemoryBytes, last?.freeMemoryBytes];
		const title = node('h2', '', device() ? 'Device Usage' : 'Host Usage');
		if (!(total > 0) || (cpu && !number(last.systemCpuPercent)) || !parts.every(value => number(value) && value >= 0)) {
			ui.comparison.replaceChildren(title, node('p', 'hint', device() ? 'Device comparison unavailable.' : 'No host comparison available.'));
			return;
		}
		const donut = svg('svg', { viewBox: '0 0 110 110', class: 'donut', 'aria-hidden': true });
		const rows = node('div', 'list');
		let position = 0;
		for (const [i, value] of parts.entries()) {
			const length = value / total * 100;
			const tone = ['primary', 'other', 'free'][i];
			donut.append(svg('circle', { cx: 55, cy: 55, r: 45, transform: 'rotate(-90 55 55)', class: tone, pathLength: 100,
				'stroke-dasharray': `${length} 100`, 'stroke-dashoffset': -position }));
			rows.append(row([session.name, 'Other Use', 'Free'][i], format(value, spec.unit), tone));
			position += length;
		}
		const center = cpu ? (last.logicalCores === 1 ? '1 Core' : last.logicalCores + ' Cores') : format(total, 'B');
		ui.comparison.replaceChildren(title, node('div', 'breakdown', node('div', 'ring', donut, span('', center)), rows));
	}

	function diagnostics() {
		ui.nap = node('strong');
		ui.idle = node('strong');
		ui.napText = node('p', 'hint');
		ui.activityTitle = node('h3');
		ui.idleTitle = node('h3');
		const line = (title, state, note) => node('div', 'diagnosis', title, state, note);
		const timers = node('button', 'secondary', 'Find Timers');
		const polling = node('button', 'secondary', 'Find Polling');
		timers.dataset.search = 'findTimers';
		polling.dataset.search = 'findPolling';
		timers.onclick = () => message('findTimers');
		polling.onclick = () => message('findPolling');
		const note = node('p', 'hint', 'Search workspace sources for timer and polling calls that may keep the CPU awake.');
		const idle = line(ui.idleTitle, ui.idle, note);
		idle.append(node('div', 'searches', timers, polling));
		return node('section', 'diagnostics', line(ui.activityTitle, ui.nap, ui.napText), idle);
	}

	function showDiagnostics(sample) {
		if (device()) {
			ui.activityTitle.textContent = 'Interrupt Wakeups';
			ui.nap.textContent = format(sample?.wakeupsPerSec, '/s');
			ui.napText.textContent = 'Interrupts that woke a thread in this app. Compare changes during activity and at rest.';
			ui.idleTitle.textContent = 'Idle Wakeups';
			ui.idle.textContent = format(sample?.idleWakeupsPerSec, '/s');
			ui.idle.title = 'Wakeups that interrupted processor idle time';
			return;
		}
		ui.activityTitle.textContent = 'App Nap';
		ui.idleTitle.textContent = 'Idle Prevention';
		const napping = sample?.appNap;
		const assertion = sample?.idlePrevention;
		ui.nap.textContent = ['Not Napping', 'Napping'][napping] ?? 'Unavailable';
		ui.napText.textContent = 'macOS can reduce CPU priority and limit timers while a process naps.';
		ui.idle.textContent = ['No Sleep Assertion', 'Sleep Assertion Active'][assertion] ?? 'Unavailable';
		ui.idle.title = 'System or display sleep assertions held by this process';
	}

	function impactGauge(last) {
		const impact = last?.relativeImpact;
		const available = number(impact);
		const arc = { d: 'M18 108 A92 92 0 0 1 202 108', pathLength: 100 };
		const dial = svg('svg', { viewBox: '0 0 220 118', class: 'impact-dial', 'aria-hidden': true });
		if (available) {
			for (const [tone, start, end] of [['low', 0, 10], ['moderate', 10, 50], ['high', 50, 100]]) {
				dial.append(svg('path', { ...arc, class: tone, 'stroke-dasharray': (end - start - .7) + ' 100', 'stroke-dashoffset': -start }));
			}
			dial.append(svg('path', { class: 'needle', d: 'M3 107L110 103V113L3 109Z', transform: 'rotate(' + Math.min(100, impact) * 1.8 + ' 110 108)' }));
		} else dial.append(svg('path', arc));
		const level = span('level', impactLevel(impact));
		level.dataset.level = level.textContent;
		const reading = node('div', 'rating', level, span('hint', available ? format(impact, 'pts') : ''));
		const indicator = node('div', 'indicator', dial, reading);
		indicator.title = 'IsleCode scale in points · Low below 10 · Moderate from 10 · High from 50 · Very High from 100';
		const source = available ? 'Relative estimate · Apple top POWER model' : 'Estimate requires CPU and idle wakeups.';
		const formula = node('div', 'hint estimate', source);
		formula.title = 'CPU % plus 0.05 points per idle wakeup per second. Xcode uses its own Energy Impact scale.';
		ui.meter.replaceChildren(node('h2', '', 'Energy Impact'), indicator, formula);
	}

	function energyUsage(last, samples) {
		if (device() && number(last?.powerScore) && !number(last?.relativeImpact)) {
			const high = Math.max(...samples.map(s => s.powerScore).filter(number), last.powerScore);
			const dial = svg('svg', { viewBox: '0 0 220 118', class: 'impact-dial', 'aria-hidden': true });
			const arc = { d: 'M18 108 A92 92 0 0 1 202 108', pathLength: 100 };
			const percent = high ? 100 * last.powerScore / high : 0;
			dial.append(svg('path', arc), svg('path', { ...arc, class: 'moderate', 'stroke-dasharray': percent + ' 100' }));
			const level = span('level', format(last.powerScore, ''));
			const reading = node('div', 'rating', level, span('hint', 'Peak ' + format(high, '')));
			const indicator = node('div', 'indicator score', dial, reading);
			ui.meter.replaceChildren(node('h2', '', 'Device Power Score'), indicator, node('div', 'hint estimate', 'Compared with the peak in this interval'));
		} else {
			impactGauge(last);
		}
		const rates = samples.map(s => s.wakeupsPerSec).filter(number);
		const average = rates.length ? 'Average ' + format(mean(rates), '/s') : '';
		const rate = node('div', 'wake-rate', span('hint', 'Wakeups'), span(number(last?.wakeupsPerSec) ? 'amount' : 'amount missing', format(last?.wakeupsPerSec, '/s')), span('hint', average));
		rate.title = 'Interrupt wakeups per second · Average over the selected interval';
		const rows = node('div', 'list activity', row('CPU', format(last?.cpuPercent, '%'), 'utilization'));
		if (!device() || number(last?.powerMilliwatts)) rows.append(row('Power', format(last?.powerMilliwatts, 'mW'), 'primary'));
		rows.append(row('Idle Wakeups', format(last?.idleWakeupsPerSec, '/s'), 'overhead'));
		if (samples.some(s => number(s.powerScore))) rows.append(row('Power Score', format(last?.powerScore, ''), 'secondary'));
		ui.comparison.replaceChildren(node('h2', '', 'Wakes and CPU'), node('div', 'energy-activity', rate, rows));
	}

	function detail(spec, last) {
		if (spec === metrics.cpu || spec === metrics.memory) return breakdown(spec, last);
		const [first, second] = spec.pair;
		const a = last?.[first[1]], b = last?.[second[1]];
		const split = node('div', 'list directions', row(first[0], format(a, spec.unit), 'primary'), row(second[0], format(b, spec.unit), 'secondary'));
		const total = valueOf(last, spec);
		const bar = svg('svg', { class: 'split', viewBox: '0 0 100 1', preserveAspectRatio: 'none', 'aria-hidden': true });
		if (total > 0) {
			const width = a / total * 100;
			bar.append(svg('rect', { class: 'primary', width, height: 1 }), svg('rect', { class: 'secondary', x: width, width: 100 - width, height: 1 }));
		}
		ui.comparison.replaceChildren(node('h2', '', 'Current Throughput'), split, bar);
	}

	const mean = values => values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : undefined;
	const xPos = (time, end, period) => 100 * (1 - (end - time) / (period * 1000));

	// Keep the sample timestamps on the time axis, including gaps after suspension.
	function trace(samples, spec, scale, period, tone) {
		let line = '', area = '', active = false, prior;
		const end = samples.at(-1)?.time;
		const dots = [];
		for (const sample of samples) {
			const value = valueOf(sample, spec);
			const x = xPos(sample.time, end, period);
			if (active && (!number(value) || sample.restart || sample.time - prior.time > 2500)) {
				area += `L${prior.x} 100Z`;
				active = false;
			}
			if (!number(value) || x < 0) continue;
			const y = 100 * (1 - value / scale);
			const point = `${x.toFixed(2)} ${y.toFixed(2)}`;
			line += (active ? 'L' : 'M') + point;
			area += (active ? 'L' : `M${x} 100L`) + point;
			if (!active) dots.push('M' + point + 'l0 0');
			prior = { x, time: sample.time };
			active = true;
		}
		if (active) area += `L${prior.x} 100Z`;
		return svg('g', { class: tone }, svg('path', { class: 'area', d: area }), svg('path', { class: 'line', d: line }),
			svg('path', { class: 'markers', d: dots.join('') }));
	}

	function summary(last, energy) {
		const recent = state.samples.filter(s => last.time - s.time <= 20000);
		for (const button of ui.buttons) {
			const id = button.dataset.metric;
			const spec = id === 'energy' ? energy : metrics[id];
			const estimated = spec === metrics.energy && number(last?.relativeImpact);
			const value = estimated ? '≈ ' + impactLevel(last.relativeImpact) : format(valueOf(last, spec), spec.unit);
			if (id === 'energy') button.querySelector('.label').textContent = spec.summaryLabel ?? spec.title;
			const scale = niceMax(recent.map(s => valueOf(s, spec)));
			button.querySelector('.spark').replaceChildren(trace(recent, spec, scale, 20, 'primary'));
			button.querySelector('.value').textContent = value;
			button.title = estimated ? 'Relative Energy Impact · ' + format(last.relativeImpact, 'pts') + ' · Apple top POWER' : spec.title + ' · ' + value;
			label(button, `${metrics[id].label} Report, ${spec.title}, ${value}`);
			toggle(button, state.open && state.metric === id);
		}
	}

	function energyChannel(samples) {
		const available = channels.filter(spec => samples.some(s => number(valueOf(s, spec))));
		const selected = available.includes(channel) ? channel : available[0] ?? metrics.energy;
		for (const [index, spec] of channels.entries()) {
			const button = ui.channels.children[index];
			button.hidden = spec === score && !available.includes(spec);
			button.disabled = !available.includes(spec);
			toggle(button, spec === selected);
		}
		return selected;
	}

	// Inset the outer bars by half a sample. Gaps keep their place on the same time axis.
	const chartX = (time, end) => {
		const x = xPos(time, end, seconds);
		return ui.bars ? (seconds * x + 50) / (seconds + 1) : x;
	};

	function impactChart(graph, samples, scale) {
		const end = samples.at(-1)?.time;
		const bands = [
			['CPU ≥ 50%', 'cpuPercent', 50], ['App Nap', 'appNap', 1],
			['Idle Prevention', 'idlePrevention', 1], ['Idle Wakeups', 'idleWakeupsPerSec', 0],
		];
		ui.axis.append(node('div', 'scores', span('', format(scale, 'pts')), span('', format(scale / 2, 'pts'))));
		for (const [label] of bands) ui.axis.append(span('', label));
		for (const y of [0, 25, 50, 62.5, 75, 87.5, 100]) graph.append(svg('line', { x1: 0, x2: 100, y1: y, y2: y }));
		const paths = { utilization: '', overhead: '', inactive: '', active: '' };
		for (const sample of samples) {
			const center = chartX(sample.time, end);
			const rect = (tone, top, bottom, fraction) => {
				if (top >= bottom) return;
				const half = 50 * fraction / (seconds + 1);
				const left = (center - half).toFixed(3);
				const right = (center + half).toFixed(3);
				paths[tone] += 'M' + left + ' ' + top.toFixed(3) + 'H' + right + 'V' + bottom.toFixed(3) + 'H' + left + 'Z';
			};
			if (number(sample.relativeImpact) && number(sample.cpuPercent)) {
				const boundary = 50 * (1 - sample.cpuPercent / scale);
				rect('utilization', boundary, 50, .62);
				rect('overhead', 50 * (1 - sample.relativeImpact / scale), boundary, .62);
			}
			for (const [i, [, key, threshold]] of bands.entries()) {
				if (!number(sample[key])) continue;
				const y = 50 + i * 12.5;
				const active = threshold ? sample[key] >= threshold : sample[key] > 0;
				rect(active ? 'active' : 'inactive', y + .6, y + 11.9, .9);
			}
		}
		for (const [tone, d] of Object.entries(paths)) graph.append(svg('path', { class: tone, d }));
	}

	function history(spec, samples, values) {
		ui.bars = spec === metrics.energy;
		ui.plot.parentElement.classList.toggle('impact-chart', ui.bars);
		ui.chartTitle.textContent = spec.title + ' Over Time';
		for (const button of ui.period.children) toggle(button, Number(button.dataset.seconds) === seconds);
		const series = ui.bars ? [metrics.cpu, overhead, metrics.energy] : spec.pair?.map(([title, key]) => ({ title, key, unit: spec.unit })) ?? [spec];
		const points = spec.pair ? series.flatMap(s => samples.map(sample => valueOf(sample, s))).filter(number) : values;
		const scale = niceMax(points);
		const graph = svg('svg', { viewBox: '0 0 100 100', preserveAspectRatio: 'none', 'aria-hidden': true });
		ui.axis.replaceChildren();
		if (ui.bars && points.length) {
			impactChart(graph, samples, scale);
		} else {
			for (let y = 0; y <= 100; y += 25) {
				graph.append(svg('line', { x1: 0, x2: 100, y1: y, y2: y }));
				if (points.length) ui.axis.append(span('', format(scale * (1 - y / 100), spec.unit)));
			}
			for (let x = 0; x <= 100; x += 25) graph.append(svg('line', { x1: x, x2: x, y1: 0, y2: 100 }));
			if (!ui.bars) {
				for (const [i, item] of series.entries()) graph.append(trace(samples, item, scale, seconds, i ? 'secondary' : 'primary'));
			}
		}
		ui.plot.replaceChildren(graph);
		if (!points.length) {
			const text = state.status === 'waiting' || state.samples.length === 1 && state.status === 'live' ? 'Waiting for samples…' : 'No data available for this interval.';
			ui.plot.append(span('hint', text));
		}
		ui.times.replaceChildren(span('', '−' + seconds + ' s'), span('', '−' + seconds / 2 + ' s'), span('', 'Latest'));
		ui.cursor = svg('line', { class: 'cursor', y1: 0, y2: 100 });
		graph.append(ui.cursor);
		ui.series = series;
		ui.samples = samples;
		showCursor();
		if (state.metric === 'energy') return;
		const stat = (title, value) => node('div', '', span('hint', spec.pair ? title + ' Total' : title), node('strong', '', format(value, spec.unit)));
		ui.stats.replaceChildren(stat('Average', mean(values)), stat('Peak', values.length ? Math.max(...values) : undefined),
			stat('Low', values.length ? Math.min(...values) : undefined));
	}

	function showCursor() {
		const samples = ui.samples;
		const end = samples.at(-1)?.time;
		if (cursor < samples[0]?.time) cursor = undefined;
		const index = cursor === undefined ? samples.length - 1 : samples.findIndex(s => s.time >= cursor);
		const sample = samples[index];
		const x = cursor === undefined || !sample ? -1 : chartX(sample.time, end);
		ui.cursor.setAttribute('x1', x);
		ui.cursor.setAttribute('x2', x);
		ui.legend.replaceChildren();
		for (const [i, series] of ui.series.entries()) {
			const tone = ui.bars ? ['utilization', 'overhead', 'total'][i] : i ? 'secondary' : 'primary';
			ui.legend.append(row(series.title, format(valueOf(sample, series), series.unit), tone));
		}
		if (sample && cursor !== undefined) ui.legend.append(node('time', '', clock.format(sample.time)));
		ui.plot.setAttribute('aria-valuemin', '0');
		ui.plot.setAttribute('aria-valuemax', Math.max(0, samples.length - 1));
		ui.plot.setAttribute('aria-valuenow', Math.max(0, index));
		const description = [...ui.legend.children].map(row => [...row.childNodes].map(n => n.textContent).join(' '));
		if (state.metric === 'energy') {
			showDiagnostics(sample);
			description.push(ui.activityTitle.textContent + ' ' + ui.nap.textContent, ui.idleTitle.textContent + ' ' + ui.idle.textContent);
			if (!device()) description.push('Idle Wakeups ' + format(sample?.idleWakeupsPerSec, '/s'));
		}
		ui.plot.setAttribute('aria-valuetext', description.join(', '));
	}

	function hover(event) {
		if (!ui.samples.length) return;
		const bounds = ui.plot.getBoundingClientRect();
		const fraction = (event.clientX - bounds.left) / bounds.width;
		const age = ui.bars ? (seconds + 1) * (1 - fraction) - .5 : seconds * (1 - fraction);
		const time = ui.samples.at(-1).time - age * 1000;
		const point = ui.samples.reduce((a, b) => Math.abs(b.time - time) < Math.abs(a.time - time) ? b : a);
		if (cursor !== point.time) { cursor = point.time; showCursor(); }
	}

	function navigate(event) {
		const samples = ui.samples;
		if (!samples.length) return;
		const index = cursor === undefined ? samples.length - 1 : samples.findIndex(s => s.time === cursor);
		const target = { ArrowLeft: index - 1, ArrowRight: index + 1, Home: 0, End: samples.length - 1 }[event.key];
		if (!number(target)) return;
		event.preventDefault();
		cursor = samples[Math.min(samples.length - 1, Math.max(0, target))].time;
		showCursor();
	}

	function render() {
		session = state.sessions.find(s => s.id === state.selected);
		if (!session) {
			app.replaceChildren();
			ui = undefined;
			return;
		}
		if (!ui) mount(state.view === 'summary');
		const last = state.samples.at(-1);
		processHeader();
		freshness(last);
		// The compact counter can fall back to Wakeups independently of the selected history.
		const counter = counters.find(item => number(valueOf(last, item))) ?? metrics.energy;
		if (ui.energyButton.dataset.channel !== counter.key) ui.energyButton.dataset.channel = counter.key;
		if (ui.summary) return summary(last, counter);
		for (const button of ui.buttons) {
			const active = button.dataset.metric === state.metric;
			button.setAttribute('aria-selected', String(active));
			button.tabIndex = active ? 0 : -1;
		}
		ui.report.setAttribute('aria-labelledby', 'tab-' + state.metric);
		ui.report.dataset.metric = state.metric;
		const samples = state.samples.filter(s => last.time - s.time <= seconds * 1000);
		const energy = state.metric === 'energy';
		ui.channels.hidden = ui.diagnostics.hidden = !energy;
		const spec = energy ? energyChannel(samples) : metrics[state.metric];
		const key = energy ? spec.key : '';
		if (ui.report.dataset.channel !== key) ui.report.dataset.channel = key;
		const values = samples.map(s => valueOf(s, spec)).filter(number);
		if (energy) energyUsage(last, samples);
		else {
			gauge(spec, last, values);
			detail(spec, last);
		}
		history(spec, samples, values);
	}

	window.addEventListener('message', ({ data }) => {
		if (data?.type === 'state') {
			if (state?.selected !== data.selected || state?.metric !== data.metric) cursor = channel = undefined;
			state = data;
		} else if (data?.type === 'sample' && state && data.id === state.selected) {
			state.status = 'live';
			state.samples.push(data.value);
			while (state.samples.length > 61 || state.samples[0].time < data.value.time - 60000) state.samples.shift();
		} else return;
		render();
	});
	host.postMessage({ type: 'ready' });
})();
