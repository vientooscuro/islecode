import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { metricsFixture } from './metrics-fixture';

const chrome = process.env.CHROME ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

function check(scenario: string, summary = false) {
	const root = mkdtempSync(join(tmpdir(), 'xcode-metrics-'));
	try {
		const file = join(root, 'index.html');
		writeFileSync(file, metricsFixture({ dark: true, view: summary ? 'summary' : 'detail', scenario: `
			const app = document.querySelector('#app');
			const text = q => app.querySelector(q)?.textContent;
			const results = {};
			${scenario}
			document.body.textContent = JSON.stringify(results);
		` }));
		const result = spawnSync(chrome, ['--headless=new', '--force-dark-mode', '--disable-background-networking', '--no-first-run', '--disable-gpu', `--user-data-dir=${root}/profile`, summary ? '--window-size=260,256' : '--window-size=965,764', '--dump-dom', pathToFileURL(file).href], { encoding: 'utf8', timeout: 20000 });
		expect(result.status).toBe(0);
		return JSON.parse(/<body[^>]*>([^<]+)<\/body>/.exec(result.stdout)?.[1] ?? 'null');
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

test.skipIf(!existsSync(chrome))('the compact view links all five metrics, keeps zero distinct from missing, and escapes names', () => {
	const data = check(`
		app.style.maxWidth = '260px';
		results.rows = [...app.querySelectorAll('[data-metric]')].map(row => row.dataset.metric);
		results.edges = [...app.querySelectorAll('.spark')].map(svg => {
			const { left, right } = svg.getBoundingClientRect();
			return [left, right];
		});
		results.sparks = app.querySelectorAll('.spark path').length;
		results.energy = text('[data-metric="energy"]');
		results.platform = text('.platform');
		app.querySelector('.graph').click();
		results.capture = sent.at(-1);
		results.inBounds = [...app.querySelectorAll('.spark')].every(svg => {
			const bounds = svg.querySelector('.line').getBBox();
			return bounds.y >= 0 && bounds.y + bounds.height <= svg.viewBox.baseVal.height + .01;
		});
		app.querySelector('[data-metric="disk"]').click();
		results.last = sent.at(-1);
		message({ ...initial, sessions:[{ id:1, pid:1, name:'<img src=x>' }], samples:[{ time:100, cpuPercent:0 }] });
		results.safe = !app.querySelector('img') && app.textContent.includes('<img src=x>');
		results.zero = text('[data-metric="cpu"] .value');
		results.missing = text('[data-metric="network"] .value');
		results.fit = app.scrollWidth <= 260;
		message({ ...initial, sessions:[...initial.sessions, { id:7, pid:108, name:'Other' }], samples:[], status:'waiting' });
		const choice = app.querySelector('select');
		choice.value = '7';
		choice.dispatchEvent(new Event('change'));
		results.switch = sent.at(-1);
		message({ type:'sample', id:7, value:{ time:1000, cpuPercent:57 } });
		results.otherProcess = text('[data-metric="cpu"] .value');
	`, true);
	expect(data.edges).toHaveLength(5);
	const [left, right] = data.edges[0];
	expect(right).toBeGreaterThan(left);
	for (const edges of data.edges) expect(edges).toEqual([left, right]);
	expect(data.rows).toEqual(['cpu', 'memory', 'energy', 'disk', 'network']);
	expect(data.sparks).toBeGreaterThanOrEqual(5);
	expect(data.energy).toMatch(/Energy Impact.*≈ Moderate/);
	expect(data.platform).toBe('Mac Catalyst');
	expect(data.capture).toEqual({ type: 'memoryGraph', id: 1 });
	expect(data.inBounds).toBe(true);
	expect(data.last).toEqual({ type: 'metric', id: 1, metric: 'disk' });
	expect(data.safe && data.fit).toBe(true);
	expect(data.zero).toBe('0%');
	expect(data.missing).toBe('N/A');
	expect(data.switch).toEqual({ type: 'session', id: 7 });
	expect(data.otherProcess).toBe('N/A');
}, 25000);

test.skipIf(!existsSync(chrome))('Glass Light keeps metric colors consistent across selections, charts and legends', () => {
	const light = `
		document.body.className = 'vscode-light';
		document.body.dataset.vscodeThemeId = 'IsleCode Glass Light';
		const style = (selector, pseudo) => getComputedStyle(app.querySelector(selector), pseudo);
		const show = metric => message({ ...initial, metric });
	`;
	const detail = check(light + `
		const trace = () => style('.plot .primary .line').stroke;
		const marker = selector => style(selector, '::before').backgroundColor;
		const series = key => {
			app.querySelector('[data-series="' + key + '"]').click();
			return [trace(), marker('.legend .primary')];
		};
		results.cpu = trace();
		show('disk');
		results.disk = trace();
		show('energy');
		results.cpuSeries = series('cpuPercent');
		results.wakes = style('.wake-rate .amount').color;
		results.wakeSeries = series('wakeupsPerSec');
		show('disk');
		results.returned = trace();
		message({ ...initial, metric: 'energy', samples: [{ time: 1000, powerMilliwatts: 75, powerScore: 10 }] });
		results.power = marker('.activity .primary');
		results.score = marker('.activity .secondary');
		results.powerSeries = series('powerMilliwatts');
		results.scoreSeries = series('powerScore');
	`);
	const compact = check(light + `
		const line = metric => style('[data-metric="' + metric + '"] .line').stroke;
		results.disk = line('disk');
		show('disk');
		results.selected = [line('disk'), style('[data-metric="disk"] .icon').color];
		message({ ...initial, metric: 'energy', samples: [
			{ time: 1000, wakeupsPerSec: 9, footprintBytes: 50000000 },
			{ time: 2000, wakeupsPerSec: 12, footprintBytes: 52000000 }
		] });
		results.wakes = line('energy');
		results.memory = line('memory');
		show('energy');
		results.restored = line('energy');
	`, true);
	expect(detail.cpu).not.toBe(detail.disk);
	expect(detail.returned).toBe(detail.disk);
	expect([compact.disk, ...compact.selected]).toEqual([detail.disk, detail.disk, detail.disk]);
	expect(detail.cpuSeries).toEqual([detail.cpu, detail.cpu]);
	expect(detail.wakeSeries).toEqual([detail.wakes, detail.wakes]);
	expect(compact.wakes).toBe(detail.wakes);
	expect(compact.wakes).not.toBe(compact.memory);
	expect(compact.restored).toBe(detail.power);
	expect(detail.power).not.toBe(detail.score);
	expect(detail.powerSeries).toEqual([detail.power, detail.power]);
	expect(detail.scoreSeries).toEqual([detail.score, detail.score]);
}, 25000);

test.skipIf(!existsSync(chrome))('only the Memory report adds a memory graph button to the process header', () => {
	const data = check(`
		const visible = () => app.querySelector('.graph').offsetWidth > 0;
		message({ ...initial, metric: 'memory' });
		results.visible = visible();
		app.querySelector('.graph').click();
		results.capture = sent.at(-1);
		const script = { id: 1, name: 'main.py', pid: 99, platform: 'macOS' };
		message({ ...initial, metric: 'memory', sessions: [{ ...script, graph: false }] });
		results.running = visible();
		message({ ...initial, metric: 'memory', sessions: [{ ...script, graph: 'frame' }] });
		results.frame = visible() && app.querySelector('.graph').getAttribute('aria-label');
		message({ ...initial, metric: 'cpu' });
		results.hidden = !visible();
	`);
	expect(data).toEqual({ visible: true, hidden: true, running: false, frame: 'Show Frame Memory Graph', capture: { type: 'memoryGraph', id: 1 } });
}, 25000);

test.skipIf(!existsSync(chrome))('the compact energy row names the available counter as telemetry changes', () => {
	const data = check(`
		const row = app.querySelector('[data-metric="energy"]');
		const reading = () => [row.querySelector('.label').textContent, row.querySelector('.value').textContent];
		message({ type: 'sample', id: 1, value: { time: samples.at(-1).time + 1000, idleWakeupsPerSec: null, relativeImpact: null, wakeupsPerSec: 36 } });
		results.wakes = reading();
		row.click();
		results.report = sent.at(-1);
		message({ ...initial, sessions: [{ id: 1, pid: 42, name: 'Example', platform: 'iPhone' }], samples: [{time: 1000, powerMilliwatts: 25}] });
		results.power = reading();
		message({ type: 'sample', id: 1, value: { time: 2000, powerMilliwatts: 30, powerScore: 7.5 } });
		results.score = reading();
		message({ type: 'sample', id: 1, value: { time: 3000, powerScore: 8, relativeImpact: 0 } });
		results.impact = reading();
		message({ type: 'sample', id: 1, value: { time: 4000 } });
		results.missing = reading();
	`, true);
	expect(data.wakes).toEqual(['Wakeups', '36/s']);
	expect(data.report).toEqual({ type: 'metric', id: 1, metric: 'energy' });
	expect(data.power).toEqual(['Power', '25 mW']);
	expect(data.score).toEqual(['Power Score', '7.5']);
	expect(data.impact).toEqual(['Energy Impact', '≈ Zero']);
	expect(data.missing).toEqual(['Energy Impact', 'Unavailable']);
}, 25000);

test.skipIf(!existsSync(chrome))('reports use a core-aware CPU scale, host memory, power and wakeups, read/write and receive/send, gaps and actual sample times', () => {
	const data = check(`
		const report = (metric, samples) => message({ ...initial, metric, samples });
		const one = { ...samples.at(-1), cpuPercent: 125, systemCpuPercent: 25 };
		report('cpu', [one]);
		results.cpu = text('.comparison');
		results.gauge = text('.meter');
		report('memory', samples);
		results.ring = app.querySelectorAll('.donut circle').length;
		results.memory = text('.comparison');
		report('energy', samples);
		results.energy = text('.usage');
		report('energy', [{ ...one, powerMilliwatts:null, wakeupsPerSec:9 }]);
		results.missing = text('.usage');
		report('disk', samples);
		results.disk = text('.comparison');
		report('network', samples);
		results.network = text('.comparison');
		report('cpu', [samples[0],samples[1],samples[50],samples[51]]);
		results.gaps = app.querySelector('.history .line')?.getAttribute('d')?.split('M').length;
		app.querySelector('[data-seconds="15"]').click();
		results.short = text('.times');
		app.querySelector('.plot').dispatchEvent(new KeyboardEvent('keydown', { key:'Home' }));
		results.inspect = text('.legend');
		message({ ...initial, status:'stale', metric:'memory', samples:[] });
		results.noData = [text('.status'), text('.reading'), text('.scale')];
		results.fit = app.scrollWidth <= innerWidth && !app.outerHTML.includes('NaN');
		app.querySelector('[data-metric="energy"]').click();
		results.last = sent.at(-1);
		app.querySelector('.instruments').click();
		results.open = sent.at(-1);
	`);
	expect(data.cpu).toMatch(/125%.*75%.*600%/);
	expect(data.gauge).toMatch(/125.*800%/);
	expect(data.ring).toBeGreaterThanOrEqual(3);
	expect(data.memory).toContain('4 GB');
	expect(data.energy).toMatch(/Wakeups.*CPU.*Power.*mW/);
	expect(data.missing).toMatch(/Wakeups.*9.*Power.*N\/A/);
	expect(data.disk).toMatch(/Read.*Write/);
	expect(data.network).toMatch(/Received.*Sent/);
	expect(data.gaps).toBe(3);
	expect(data.short).toContain('15 s');
	expect(data.inspect).toContain('25.2%');
	expect(data.noData).toEqual(['No recent samples', 'N/A', '']);
	expect(data.fit).toBe(true);
	expect(data.last).toEqual({ type: 'metric', id: 1, metric: 'energy' });
	expect(data.open).toEqual({ type: 'instruments', id: 1 });
}, 25000);

test.skipIf(!existsSync(chrome))('energy report separates relative impact from power, inspects activity and searches only by session', () => {
	const data = check(`
		const select = key => app.querySelector('[data-series="' + key + '"]')?.click();
		const sample = { time: 2000, relativeImpact: 125.5, idleWakeupsPerSec: 10, wakeupsPerSec: 27, cpuPercent: 125, powerMilliwatts: 85, appNap: 0, idlePrevention: 1 };
		const quiet = { ...sample, time: 1000, cpuPercent: 0, relativeImpact: 0, idleWakeupsPerSec: 0, wakeupsPerSec: 0, appNap: 1, idlePrevention: 0 };
		message({ ...initial, metric: 'energy', samples: [quiet, sample] });
		results.reading = text('.meter');
		results.activity = text('.comparison');
		results.bands = text('.scale');
		results.peak = text('.legend');
		results.live = text('.diagnostics');
		results.bars = ['.utilization', '.overhead'].every(cls => app.querySelector('.plot ' + cls)?.getAttribute('d'));
		const plot = app.querySelector('.plot');
		plot.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home' }));
		results.napping = text('.diagnostics');
		results.inspected = plot.getAttribute('aria-valuetext');
		select('powerMilliwatts');
		results.power = text('.legend');
		select('wakeupsPerSec');
		results.wakes = text('.legend');
		select('relativeImpact');
		const timers = app.querySelector('[data-search="findTimers"]');
		timers?.focus();
		timers?.click();
		message({ type: 'sample', id: 1, value: { ...sample, time: 3000 } });
		results.focus = document.activeElement === timers;
		app.querySelector('[data-search="findPolling"]')?.click();
		results.actions = sent.slice(-2);
		results.fit = app.scrollWidth <= innerWidth && !app.outerHTML.includes('NaN');
		message({ ...initial, metric: 'energy', status:'waiting', samples: [] });
		results.empty = [text('.meter'), text('.diagnostics')];
		message({ ...initial, metric: 'disk' });
		results.hidden = !app.querySelector('.diagnostics')?.offsetHeight;
	`);
	expect(data.reading).toMatch(/Energy Impact.*Very High.*125.5.*[Rr]elative.*top/);
	expect(data.activity).toMatch(/Wakeups.*27.*13.5.*125%.*85 mW/);
	expect(data.bands).toMatch(/CPU.*App Nap.*Idle Prevention.*Idle Wakeups/);
	expect(data.peak).toMatch(/125%.*0.5.*125.5/);
	expect(data.bars).toBe(true);
	expect(data.live).toMatch(/Not Napping.*Sleep Assertion Active/);
	expect(data.napping).toMatch(/Napping.*No Sleep Assertion/);
	expect(data.inspected).toMatch(/CPU.*0%.*App Nap.*Napping/);
	expect(data.power).toContain('85 mW');
	expect(data.wakes).toContain('27/s');
	expect(data.focus && data.fit && data.hidden).toBe(true);
	expect(data.actions).toEqual([{ type: 'findTimers', id: 1 }, { type: 'findPolling', id: 1 }]);
	expect(data.empty[0]).toContain('Unavailable');
	expect(data.empty[1]).not.toContain('No Sleep Assertion');
}, 25000);

test.skipIf(!existsSync(chrome))('the process picker distinguishes identical apps on two phones', () => {
	const data = check(`
		const sessions = [1, 2].map(id => ({ id, deviceIndex: id, name: 'Trip', pid: 41, platform: 'iPhone' }));
		message({ ...initial, sessions });
		results.names = Array.from(document.querySelectorAll('header select option'), item => item.textContent);
	`, true);
	expect(data.names).toEqual(['Trip · iPhone (1) · PID 41', 'Trip · iPhone (2) · PID 41']);
}, 25000);

test.skipIf(!existsSync(chrome))('iPhone report uses device counters and shows unavailable data without borrowing Mac telemetry', () => {
	const data = check(`
		const report = (metric, values) => message({ ...initial, sessions: [{ id: 1, name: 'Phone App', pid: 84, platform: 'iPhone' }], metric, samples: [{time: 1000, ...values}] });
		report('energy', {cpuPercent: 12});
		results.header = text('header');
		results.reading = text('.meter');
		results.live = text('.comparison');
		results.history = text('.legend');
		results.info = text('.diagnostics');
		results.fit = app.scrollWidth <= innerWidth && !app.outerHTML.includes('NaN');
		report('energy', {powerMilliwatts: 123});
		results.power = text('.legend');
		report('energy', {powerScore: 7.5, powerMilliwatts: 133});
		results.score = text('.legend');
		results.scoreMeter = text('.meter');
		results.scoreData = text('.comparison');
		results.noEstimate = app.querySelector('[data-series="relativeImpact"]')?.disabled;
		report('energy', {powerScore: 10, relativeImpact: 0, cpuPercent: 0, wakeupsPerSec: 0, idleWakeupsPerSec: 0});
		results.idle = text('.meter');
		app.querySelector('[data-series="powerScore"]')?.click();
		results.selectedScore = text('.legend');
		report('memory', {footprintBytes: 23000000, totalMemoryBytes: 8000000000});
		results.memory = text('.usage');
		report('cpu', {cpuPercent: 12, logicalCores: 6, systemCpuPercent: 22});
		results.cpu = text('.usage');
		report('network', {});
		results.offline = text('.usage');
	`);
	expect(data.header).toContain('iPhone');
	expect(data.reading).toContain('Unavailable');
	expect(data.live).toMatch(/Unavailable.*12%/);
	expect(data.history).toContain('12%');
	expect(data.info).toMatch(/Interrupt Wakeups.*Unavailable.*Idle Wakeups.*Unavailable/);
	expect(data.fit).toBe(true);
	expect(data.power).toContain('123 mW');
	expect(data.score).toContain('Device Power Score7.5');
	expect(data.score).not.toContain('mW');
	expect(data.scoreMeter).toContain('Device Power Score7.5');
	expect(data.scoreData).toMatch(/133 mW.*Power Score7.5/);
	expect(data.noEstimate).toBe(true);
	expect(data.idle).toMatch(/Zero.*0 pts/);
	expect(data.selectedScore).toContain('Device Power Score10');
	expect(data.memory).toContain('23');
	expect(data.cpu).toContain('Device Usage');
	expect(data.memory + data.cpu).not.toMatch(/host/i);
	expect(data.offline).toContain('Unavailable');
}, 25000);
