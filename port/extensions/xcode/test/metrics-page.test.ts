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
		writeFileSync(file, metricsFixture({ dark: !summary, view: summary ? 'summary' : 'detail', scenario: `
			const app = document.querySelector('#app');
			const text = q => app.querySelector(q)?.textContent;
			const results = {};
			${scenario}
			document.body.textContent = JSON.stringify(results);
		` }));
		const result = spawnSync(chrome, ['--headless=new', '--disable-background-networking', '--no-first-run', '--disable-gpu', `--user-data-dir=${root}/profile`, summary ? '--window-size=260,256' : '--window-size=965,764', '--dump-dom', pathToFileURL(file).href], { encoding: 'utf8', timeout: 20000 });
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
		results.sparks = app.querySelectorAll('.spark path').length;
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
	expect(data.rows).toEqual(['cpu', 'memory', 'energy', 'disk', 'network']);
	expect(data.sparks).toBeGreaterThanOrEqual(5);
	expect(data.inBounds).toBe(true);
	expect(data.last).toEqual({ type: 'metric', id: 1, metric: 'disk' });
	expect(data.safe && data.fit).toBe(true);
	expect(data.zero).toBe('0%');
	expect(data.missing).toBe('N/A');
	expect(data.switch).toEqual({ type: 'session', id: 7 });
	expect(data.otherProcess).toBe('N/A');
}, 25000);

test.skipIf(!existsSync(chrome))('reports use a core-aware CPU scale, host memory, mW or wakeups, read/write and receive/send, gaps and actual sample times', () => {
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
	expect(data.energy).toMatch(/mW.*Wakeups/);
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
