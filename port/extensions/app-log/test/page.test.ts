// The real page with its nonce scripts in an isolated headless browser, fed the messages the host sends.
import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const { page } = require('../lib/page');
const chrome = process.env.CHROME ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

function check(scenario: string) {
	const root = mkdtempSync(join(tmpdir(), 'app-log-page-'));
	try {
		const nonce = 'testAppLogPage';
		const uri = (file: string) => pathToFileURL(join(import.meta.dir, '../webview', file)).href;
		const html = page({ nonce, cspSource: 'file:', coreUri: uri('core.js'), scriptUri: uri('app-log.js'), styleUri: uri('app-log.css') });
		const setup = `<script nonce="${nonce}">
			const sent = [];
			const acquireVsCodeApi = () => ({ postMessage: m => sent.push(m) });
			document.body.className = 'vscode-dark';
			// Headless Chrome without a display draws no frames, so animation frames run as tasks.
			window.requestAnimationFrame = callback => setTimeout(() => callback(performance.now()), 0);
		</script>`;
		const run = `<script nonce="${nonce}">
			const message = data => window.dispatchEvent(new MessageEvent('message', { data }));
			const frame = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
			const app = document.querySelector('#app');
			const rows = () => [...app.querySelectorAll('.row:not([hidden])')];
			const texts = () => rows().sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top).map(row => row.querySelector('.text').textContent);
			const events = () => [...app.querySelectorAll('.event-list .event')].map(row => row.querySelector('.name').textContent + '=' + row.querySelector('.count').textContent);
			const click = selector => app.querySelector(selector).click();
			const results = {};
			(async () => {
				try { ${scenario} } catch (error) { results.error = String(error.stack || error); }
				// Counts follow the system's locale; compare them with English group separators.
				document.body.textContent = JSON.stringify(results).replace(/(\\d)[\\u00a0\\u202f .](?=\\d{3}\\b)/g, '$1,');
				document.title = 'done';
			})();
		</script>`;
		writeFileSync(join(root, 'index.html'), html.replace('<script nonce=', setup + '<script nonce=').replace('</body>', run + '</body>'));
		const result = spawnSync(chrome, ['--headless=new', '--disable-background-networking', '--no-first-run', '--disable-gpu', '--allow-file-access-from-files', `--user-data-dir=${root}/profile`, '--window-size=1000,600', '--virtual-time-budget=10000', '--dump-dom', pathToFileURL(join(root, 'index.html')).href], { encoding: 'utf8', timeout: 30000 });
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

const records = `Array.from({ length: 20000 }, (_, index) => ({
	seq: index + 1, time: 1767261600000 + index, source: index % 3 ? 'run' : 'debug', stream: index % 7 ? 'stdout' : 'stderr',
	event: index % 4 === 0 ? 'heartbeat' : index % 4 === 1 ? 'screen_view' : index % 400 === 2 ? 'purchase' : null,
	text: index % 4 === 0 ? '[Analytics] heartbeat' : index % 4 === 1 ? '[Analytics] screen_view' : index % 400 === 2 ? '[Analytics] purchase' : 'line ' + index,
}))`;

test.skipIf(!existsSync(chrome))('20000 lines draw only the rows in view, counted per event, newest at the bottom', () => {
	const results = check(`
		message({ type: 'reset', records: ${records}, maxLines: 20000, paused: false, errors: [], filters: { hidden: [], shown: [], hideNew: false, mode: 'all', order: 'count' } });
		await frame();
		results.ready = sent[0];
		results.rows = rows().length;
		results.status = app.querySelector('.status').textContent;
		results.events = events();
		results.other = app.querySelector('.event.other .count').textContent;
		results.last = texts().at(-1);
	`);
	expect(results.ready).toEqual({ type: 'ready' });
	expect(results.rows).toBeLessThan(80);
	expect(results.status).toBe('20,000 of 20,000 Lines');
	expect(results.events).toEqual(['heartbeat=5,000', 'screen_view=5,000', 'purchase=50']);
	expect(results.other).toBe('9,950');
	expect(results.last).toBe('line 19999');
});

test.skipIf(!existsSync(chrome))('Only This, Hide All, Show All, the mode, a search with an exclusion and Copy Visible change the lines shown and save the filters', () => {
	const results = check(`
		message({ type: 'reset', records: ${records}, maxLines: 20000, paused: false, errors: [], filters: { hidden: [], shown: [], hideNew: false, mode: 'all', order: 'name' } });
		await frame();
		results.byName = events();
		app.querySelector('.event-list .event[data-name="purchase"] [data-action="only"]').click();
		await frame();
		results.only = app.querySelector('.status').textContent;
		results.saved = sent.at(-1);
		click('[data-action="show-all"]');
		await frame();
		app.querySelector('.event-list .event[data-name="heartbeat"] input').click();
		await frame();
		results.withoutHeartbeat = app.querySelector('.status').textContent;
		click('[data-action="mode-events"]');
		await frame();
		results.eventsOnly = app.querySelector('.status').textContent;
		click('[data-action="mode-all"]');
		click('[data-action="hide-all"]');
		await frame();
		results.hideAll = app.querySelector('.status').textContent;
		message({ type: 'append', records: [{ seq: 20001, time: 1767261620000, source: 'stream', stream: 'stdout', event: 'new_event', text: '[Analytics] new_event' }], dropped: 0 });
		await frame();
		results.newHidden = app.querySelector('.status').textContent;
		click('[data-action="show-all"]');
		const search = app.querySelector('.search');
		search.value = 'line 1999, !line 19990';
		search.dispatchEvent(new Event('input'));
		await new Promise(resolve => setTimeout(resolve, 300));
		await frame();
		results.search = texts();
		click('[data-action="copy"]');
		results.copy = sent.at(-1);
	`);
	expect(results.byName).toEqual(['heartbeat=5,000', 'purchase=50', 'screen_view=5,000']);
	expect(results.only).toBe('50 of 20,000 Lines');
	expect(results.saved).toEqual({ type: 'filters', hidden: [''], shown: ['purchase'], hideNew: true, mode: 'all', order: 'name' });
	expect(results.withoutHeartbeat).toBe('15,000 of 20,000 Lines');
	expect(results.eventsOnly).toBe('5,050 of 20,000 Lines');
	expect(results.hideAll).toBe('9,950 of 20,000 Lines');
	// The oldest line left for the new one.
	expect(results.newHidden).toBe('9,950 of 20,000 Lines');
	expect(results.search).toEqual(['line 1999', 'line 19991', 'line 19994', 'line 19995', 'line 19998', 'line 19999']);
	expect(results.copy.type).toBe('copy');
	expect(results.copy.text.split('\n').filter(Boolean).map((line: string) => line.slice(13))).toEqual(results.search);
});

test.skipIf(!existsSync(chrome))('app output is shown as text, never as markup, and pattern errors link to the settings', () => {
	const results = check(`
		message({ type: 'reset', records: [{ seq: 1, time: 0, source: 'run', stream: 'stderr', event: '<b>x</b>', text: '<img src=x onerror="window.hacked=1">' }], maxLines: 1000, paused: true, errors: ['Broken: Unterminated group'] });
		await frame();
		results.text = app.querySelector('.row .text').textContent;
		results.images = app.querySelectorAll('img, b').length;
		results.hacked = window.hacked === 1;
		results.stderr = app.querySelector('.row').classList.contains('stderr');
		results.pause = app.querySelector('[data-action="pause"]').textContent;
		results.notice = app.querySelector('.notice').textContent;
		click('.notice [data-action="settings"]');
		results.settings = sent.at(-1);
		click('[data-action="pause"]');
		results.resume = sent.at(-1);
	`);
	expect(results).toEqual({
		text: '<img src=x onerror="window.hacked=1">', images: 0, hacked: false, stderr: true, pause: 'Resume',
		notice: 'An event pattern does not compile: Broken: Unterminated group Open Settings', settings: { type: 'settings' }, resume: { type: 'pause', paused: false },
	});
});

test.skipIf(!existsSync(chrome))('continuation lines that arrive later extend their event, which the text filter then shows, and go into Copy Visible', () => {
	const results = check(`
		message({ type: 'reset', records: [
			{ seq: 1, time: 0, source: 'run', stream: 'stdout', event: 'purchase', text: 'EVENT purchase', body: '{' },
			{ seq: 2, time: 1, source: 'run', stream: 'stdout', event: null, text: 'gold line' },
		], maxLines: 1000, paused: false, errors: [] });
		const search = app.querySelector('.search');
		search.value = 'gold';
		search.dispatchEvent(new Event('input'));
		await new Promise(resolve => setTimeout(resolve, 300));
		await frame();
		results.before = texts();
		message({ type: 'append', records: [], bodies: [{ seq: 1, body: '{\\n"sku": "gold"\\n}' }, { seq: 99, body: 'gone' }], dropped: 0 });
		await frame();
		results.after = texts();
		results.grouped = app.querySelector('.row.grouped .text').textContent;
		click('[data-action="copy"]');
		results.copy = sent.at(-1).text.split('\\n').map(line => line.replace(/^\\d\\d:\\d\\d:\\d\\d.\\d{3} /, ''));
		results.counts = app.querySelector('.event-list .event .count').textContent;
	`);
	expect(results.before).toEqual(['gold line']);
	expect(results.after).toEqual(['EVENT purchase', 'gold line']);
	expect(results.grouped).toBe('EVENT purchase');
	expect(results.copy).toEqual(['EVENT purchase', '{', '"sku": "gold"', '}', 'gold line', '']);
	expect(results.counts).toBe('1');
});
