// The real page with its nonce script in an isolated headless browser, fed the messages the host sends.
import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const { page } = require('../lib/page');
const chrome = process.env.CHROME ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

function check(scenario: string) {
	const root = mkdtempSync(join(tmpdir(), 'frame-budget-page-'));
	try {
		const nonce = 'testFrameBudgetPage';
		const uri = (file: string) => pathToFileURL(join(import.meta.dir, '../webview', file)).href;
		const html = page({ nonce, cspSource: 'file:', scriptUri: uri('frame-budget.js'), styleUri: uri('frame-budget.css') });
		const setup = `<script nonce="${nonce}">
			const sent = [];
			const acquireVsCodeApi = () => ({ postMessage: m => sent.push(m) });
			document.body.className = 'vscode-dark';
			// Headless Chrome without a display draws no frames, so animation frames run as tasks.
			window.requestAnimationFrame = callback => setTimeout(() => callback(performance.now()), 0);
			let draws = 0;
			const getContext = HTMLCanvasElement.prototype.getContext;
			HTMLCanvasElement.prototype.getContext = function (...args) { draws++; return getContext.apply(this, args); };
			let hidden = false;
			Object.defineProperty(document, 'visibilityState', { get: () => (hidden ? 'hidden' : 'visible') });
		</script>`;
		const run = `<script nonce="${nonce}">
			const message = data => window.dispatchEvent(new MessageEvent('message', { data }));
			const frame = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
			const app = document.querySelector('#app');
			const click = selector => app.querySelector(selector).click();
			const cells = selector => [...app.querySelectorAll(selector)].map(row => [...row.children].map(cell => cell.textContent));
			const stage = (name, p50, share) => ({ name, count: 300, p50, p90: p50 + 1, p99: p50 + 2, max: p50 + 3, mean: p50, share });
			const stats = (over, frames = 300) => ({
				frames, budgetMs: 33.3, fps: 29.97, over, sessionFrames: frames, sessionOver: over, samples: frames * 3,
				stages: [stage('detector', 10, 0.3), stage('<b>inference</b>', 12, 0.36), stage('other', 9, 0.27)],
				total: { name: 'Frame', count: frames, p50: 31, p90: 32, p99: 36, max: 40, mean: 31, share: 0.93 },
				verdict: { pass: true, text: 'Within Budget' },
			});
			const frames = (from, count) => Array.from({ length: count }, (_, index) => {
				const seq = from + index;
				const over = seq % 50 === 0;
				const parts = [['detector', 10], ['<b>inference</b>', over ? 20 : 12], ['other', 9]];
				const total = parts.reduce((sum, [, ms]) => sum + ms, 0);
				return { seq, t: seq * 33, parts, total, over: total > 33.3 };
			});
			const results = {};
			(async () => {
				try { ${scenario} } catch (error) { results.error = String(error.stack || error); }
				document.body.textContent = JSON.stringify(results);
				document.title = 'done';
			})();
		</script>`;
		writeFileSync(join(root, 'index.html'), html.replace('<script nonce=', setup + '<script nonce=').replace('</body>', run + '</body>'));
		const result = spawnSync(chrome, ['--headless=new', '--disable-background-networking', '--no-first-run', '--disable-gpu', '--allow-file-access-from-files', `--user-data-dir=${root}/profile`, '--window-size=1200,500', '--virtual-time-budget=10000', '--dump-dom', pathToFileURL(join(root, 'index.html')).href], { encoding: 'utf8', timeout: 30000 });
		expect(result.status).toBe(0);
		const body = /<body[^>]*>([^<]+)<\/body>/.exec(result.stdout)?.[1] ?? 'null';
		const entities: Record<string, string> = { '&lt;': '<', '&gt;': '>', '&quot;': '"', '&nbsp;': '\u00a0', '&amp;': '&' };
		const parsed = JSON.parse(body.replace(/&(?:lt|gt|quot|nbsp|amp);/g, entity => entities[entity]));
		expect(parsed?.error).toBeUndefined();
		return parsed;
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

test.skipIf(!existsSync(chrome))('300 frames draw as stacked bars with the over-budget ones marked, and the stages as a table of text', () => {
	const results = check(`
		results.ready = sent[0];
		await frame();
		results.empty = app.querySelector('.empty p').textContent;
		results.emptyShown = !app.querySelector('.empty').hidden;
		message({ type: 'reset', frames: frames(1, 300), stats: stats(6), capacity: 300, paused: false, source: { label: 'Run Output', device: 'Simulator U1' } });
		await frame();
		const canvas = app.querySelector('canvas');
		results.bars = canvas.dataset.bars;
		results.over = canvas.dataset.over;
		results.label = canvas.getAttribute('aria-label');
		results.width = canvas.width > 0 && canvas.height > 0;
		results.summary = [...app.querySelectorAll('.metric')].map(item => item.textContent);
		results.source = app.querySelector('.source').textContent;
		results.rows = cells('table.stages tbody tr');
		results.legend = [...app.querySelectorAll('.legend .item')].map(item => item.textContent);
		results.markup = app.querySelectorAll('b').length;
		results.emptyHidden = app.querySelector('.empty').hidden;
	`);
	expect(results.ready).toEqual({ type: 'ready' });
	expect(results.empty).toStartWith('No frame times yet.');
	expect(results.emptyShown).toBe(true);
	expect(results).toMatchObject({ bars: '300', over: '6', label: '300 frames, 6 over the budget of 33.3 ms', width: true, markup: 0, emptyHidden: true, source: 'Run Output · Simulator U1' });
	expect(results.summary).toEqual(['FPS30.0', 'Frames300', 'Over Budget6 (2.0%)', 'Budget33.30 ms', 'VerdictWithin Budget']);
	expect(results.rows).toEqual([
		['detector', '10.00', '11.00', '12.00', '13.00', '30.0%'],
		['<b>inference</b>', '12.00', '13.00', '14.00', '15.00', '36.0%'],
		['other', '9.00', '10.00', '11.00', '12.00', '27.0%'],
		['Frame', '31.00', '32.00', '36.00', '40.00', '93.0%'],
	]);
	expect(results.legend).toEqual(['detector', '<b>inference</b>', 'other']);
}, 30000);

test.skipIf(!existsSync(chrome))('a burst of batches redraws once per animation frame, nothing while hidden, and the window keeps the newest frames', () => {
	const results = check(`
		message({ type: 'reset', frames: frames(1, 10), stats: stats(0, 10), capacity: 100, paused: false });
		await frame();
		const start = draws;
		for (let index = 0; index < 20; index++) message({ type: 'frames', frames: frames(11 + index * 10, 10), stats: stats(4, 100) });
		await frame();
		results.burst = draws - start;
		results.bars = app.querySelector('canvas').dataset.bars;
		results.over = app.querySelector('canvas').dataset.over;
		hidden = true;
		const hiddenStart = draws;
		message({ type: 'frames', frames: frames(300, 5), stats: stats(4, 100) });
		await frame();
		results.hidden = draws - hiddenStart;
		hidden = false;
		document.dispatchEvent(new Event('visibilitychange'));
		await frame();
		results.shown = draws - hiddenStart;
	`);
	expect(results).toEqual({ burst: 1, bars: '100', over: '2', hidden: 0, shown: 1 });
}, 30000);

test.skipIf(!existsSync(chrome))('the buttons ask the host, Pause toggles, and a comparison shows each stage\'s change', () => {
	const results = check(`
		message({ type: 'reset', frames: frames(1, 30), stats: stats(0, 30), capacity: 300, paused: false, running: 'Simulator Signposts: Probe', comparison: {
			baseline: { name: 'Before', frames: 300 }, frames: 30,
			stages: [
				{ name: 'detector', before: 12, after: 10, delta: -2, percent: -16.7, ci: { low: -2.5, high: -1.5 }, p: 0.0001, verdict: 'faster' },
				{ name: 'gone', missing: 'now' },
			],
			total: { name: 'Frame', before: 33, after: 31, delta: -2, percent: -6.1, ci: { low: -3, high: 0.5 }, p: 0.2, verdict: 'unclear' },
		} });
		await frame();
		results.source = app.querySelector('.source').textContent;
		results.compare = cells('table.compare tbody tr');
		results.title = app.querySelector('.comparison-head .title').textContent;
		for (const action of ['clear', 'saveBaseline', 'compare', 'exportReport', 'clearComparison']) click('[data-action="' + action + '"]');
		click('[data-action="pause"]');
		await frame();
		results.pause = app.querySelector('[data-action="pause"]').textContent;
		results.sent = sent.slice(1);
	`);
	expect(results.source).toBe('● Simulator Signposts: Probe');
	expect(results.title).toBe('Compared with Before (300 frames)');
	expect(results.compare).toEqual([
		['detector', '12.00', '10.00', '−2.00 (−16.7%)', '−2.50 … −1.50', '< 0.001', 'Faster'],
		['gone', 'Only in the baseline'],
		['Frame', '33.00', '31.00', '−2.00 (−6.1%)', '−3.00 … +0.50', '0.200', 'No Clear Change'],
	]);
	expect(results.pause).toBe('Resume');
	expect(results.sent).toEqual([
		{ type: 'action', action: 'clear' }, { type: 'action', action: 'saveBaseline' }, { type: 'action', action: 'compare' },
		{ type: 'action', action: 'exportReport' }, { type: 'action', action: 'clearComparison' }, { type: 'pause', paused: true },
	]);
}, 30000);
