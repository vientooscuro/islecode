// The real page with its nonce scripts in an isolated headless browser, fed the messages the host sends, as
// port/extensions/app-log/test/page.test.ts does.
import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { base64, encodePng, solid } from './png';

const { page } = require('../lib/page');
const chrome = process.env.CHROME ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

function check(scenario: string) {
	const root = mkdtempSync(join(tmpdir(), 'render-compare-page-'));
	try {
		const nonce = 'testRenderComparePage';
		const uri = (file: string) => pathToFileURL(join(import.meta.dir, '../webview', file)).href;
		const html = page({ nonce, cspSource: 'file:', coreUri: uri('core.js'), scriptUri: uri('render-compare.js'), styleUri: uri('render-compare.css') });
		const setup = `<script nonce="${nonce}">
			const sent = [];
			const failures = [];
			window.addEventListener('error', event => failures.push(String(event.error?.stack || event.message)));
			window.addEventListener('unhandledrejection', event => failures.push(String(event.reason?.stack || event.reason)));
			const acquireVsCodeApi = () => ({ postMessage: m => sent.push(m) });
			document.body.className = 'vscode-dark';
			// Headless Chrome without a display draws no frames, so animation frames run as tasks.
			window.requestAnimationFrame = callback => setTimeout(() => callback(performance.now()), 0);
		</script>`;
		const run = `<script nonce="${nonce}">
			const message = data => window.dispatchEvent(new MessageEvent('message', { data }));
			const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
			const settle = () => wait(200);
			// Decoding a picture takes real time, which virtual time skips over when the page waits on a timer: wait by
			// yielding through a message channel instead, which keeps virtual time still while the decoder works.
			const channel = new MessageChannel();
			const yieldTask = () => new Promise(resolve => { channel.port1.onmessage = resolve; channel.port2.postMessage(0); });
			const until = async (check, limit = 2000000) => { for (let i = 0; i < limit && !check(); i++) await yieldTask(); };
			const decoded = async count => { await until(() => Number(app.dataset.decoded ?? 0) >= count); await settle(); };
			const app = document.querySelector('#app');
			const click = selector => app.querySelector(selector).click();
			const canvases = () => [...app.querySelectorAll('.stage canvas')];
			const pixel = (canvas, x, y) => [...canvas.getContext('2d').getImageData(Math.round(x), Math.round(y), 1, 1).data];
			const center = canvas => [canvas.width / 2, canvas.height / 2];
			const sentOf = type => sent.filter(m => m.type === type);
			const results = {};
			(async () => {
				try { ${scenario} } catch (error) { results.error = String(error.stack || error); }
				if (failures.length) results.error = failures.join('\\n');
				document.body.textContent = JSON.stringify(results);
				document.title = 'done';
			})();
		</script>`;
		writeFileSync(join(root, 'index.html'), html.replace('<script nonce=', setup + '<script nonce=').replace('</body>', run + '</body>'));
		const result = spawnSync(chrome, ['--headless=new', '--disable-background-networking', '--no-first-run', '--disable-gpu', '--allow-file-access-from-files', `--user-data-dir=${root}/profile`, '--window-size=1000,700', '--force-device-scale-factor=1', '--virtual-time-budget=20000', '--dump-dom', pathToFileURL(join(root, 'index.html')).href], { encoding: 'utf8', timeout: 120000 });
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

const red = base64(encodePng(64, 48, solid(64, 48, [255, 0, 0])));
const blue = base64(encodePng(64, 48, solid(64, 48, [0, 0, 255])));
const green = base64(encodePng(32, 24, solid(32, 24, [0, 255, 0])));
const info = (name: string) => ({ name, path: `/fixtures/${name}`, width: 64, height: 48, format: 'PNG', colorSpace: 'kCGColorSpaceSRGB', bitsPerComponent: 8, alpha: false });
const pairMessage = (scale = 1) => `{ type: 'pair', a: ${JSON.stringify(info('a.png'))}, b: ${JSON.stringify(info('b.png'))}, notes: ['Formats differ (PNG and JPG).'], pixelThreshold: 2,
	preview: { scale: ${scale}, a: { width: 64, height: 48, png: '${red}' }, b: { width: 64, height: 48, png: '${blue}' } } }`;

test.skipIf(!existsSync(chrome))('side by side, swipe, onion skin, difference and blink draw A and B from the same view', () => {
	const results = check(`
		message({ type: 'init', view: 'pair', labels: { a: 'a.png', b: 'b.png' } });
		message(${pairMessage()});
		await decoded(1);
		results.ready = sent[0];
		results.notes = app.querySelector('.notes').textContent;
		results.zoom = app.querySelector('.zoom-label').textContent;
		let [left, right] = canvases();
		results.side = [pixel(left, ...center(left)), pixel(right, ...center(right))];
		click('[data-mode="swipe"]');
		await settle();
		const [one] = canvases();
		results.swipeCanvases = canvases().length;
		results.swipe = [pixel(one, one.width / 2 - 8, one.height / 2), pixel(one, one.width / 2 + 8, one.height / 2)];
		// Drag the divider to 40% of the pane: the 10% of the picture between is now B.
		const divider = app.querySelector('.divider');
		const box = one.getBoundingClientRect();
		divider.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, clientX: box.left + box.width / 2, clientY: 100, pointerId: 1 }));
		divider.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientX: box.left + box.width * 0.4, clientY: 100, pointerId: 1 }));
		divider.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 1 }));
		await settle();
		results.dividerLeft = divider.style.left;
		results.afterDrag = pixel(one, one.width / 2 - 8, one.height / 2);
		click('[data-mode="onion"]');
		await settle();
		results.onion = pixel(canvases()[0], ...center(canvases()[0]));
		const opacity = app.querySelector('.opacity');
		opacity.value = '1';
		opacity.dispatchEvent(new Event('input'));
		await settle();
		results.onionFull = pixel(canvases()[0], ...center(canvases()[0]));
		click('[data-mode="difference"]');
		await settle();
		results.differenceLuma = pixel(canvases()[0], ...center(canvases()[0]));
		const gain = app.querySelector('.gain');
		gain.value = '1';
		gain.dispatchEvent(new Event('input'));
		await settle();
		results.differenceGain1 = pixel(canvases()[0], ...center(canvases()[0]));
		results.heat64 = [...RenderCompareCore.heat(64 / 255), 255];
		const mode = app.querySelector('.diff-mode');
		mode.value = 'channels';
		mode.dispatchEvent(new Event('change'));
		await settle();
		results.differenceChannels = pixel(canvases()[0], ...center(canvases()[0]));
		const threshold = app.querySelector('.threshold');
		threshold.value = '255';
		threshold.dispatchEvent(new Event('input'));
		await settle();
		results.differenceThreshold = pixel(canvases()[0], ...center(canvases()[0]));
		click('[data-mode="blink"]');
		await settle();
		click('[data-action="blink-pause"]');
		const tag = () => app.querySelector('.pane .tag').textContent;
		results.blink = [tag(), pixel(canvases()[0], ...center(canvases()[0]))];
		click('[data-action="blink-swap"]');
		await settle();
		results.blinkSwapped = [tag(), pixel(canvases()[0], ...center(canvases()[0]))];
		results.pressed = [...app.querySelectorAll('[data-action="mode"][aria-pressed="true"]')].map(node => node.dataset.mode);
	`);
	expect(results.ready).toEqual({ type: 'ready' });
	expect(results.notes).toBe('Formats differ (PNG and JPG).');
	expect(results.zoom).toBe('100%');
	expect(results.side).toEqual([[255, 0, 0, 255], [0, 0, 255, 255]]);
	expect(results.swipeCanvases).toBe(1);
	expect(results.swipe).toEqual([[255, 0, 0, 255], [0, 0, 255, 255]]);
	expect(results.dividerLeft).toBe('40%');
	expect(results.afterDrag).toEqual([0, 0, 255, 255]);
	expect(results.onion[0]).toBeGreaterThanOrEqual(126);
	expect(results.onion[0]).toBeLessThanOrEqual(129);
	expect(results.onion[2]).toBeGreaterThanOrEqual(126);
	expect(results.onionFull).toEqual([0, 0, 255, 255]);
	// Red against blue: |ΔY'| = (0.2126 − 0.0722) × 255 ≈ 35.8, but a chroma change shows at a quarter of its channel
	// difference, 255 / 4 ≈ 64: × gain 4 is the top of the heat map (white), × gain 1 is 64 on it.
	expect(results.differenceLuma).toEqual([255, 255, 255, 255]);
	expect(results.differenceGain1).toEqual(results.heat64);
	expect(results.heat64).toEqual([106, 27, 122, 255]);
	expect(results.differenceChannels).toEqual([255, 0, 255, 255]);
	expect(results.differenceThreshold).toEqual([0, 0, 0, 255]);
	expect(results.blink).toEqual(['A: a.png', [255, 0, 0, 255]]);
	expect(results.blinkSwapped).toEqual(['B: b.png', [0, 0, 255, 255]]);
	expect(results.pressed).toEqual(['blink']);
}, 150000);

test.skipIf(!existsSync(chrome))('zoom asks for the region in view at full resolution and draws it; the probe and Jump to Max Difference ask for exact values', () => {
	const results = check(`
		message({ type: 'init', view: 'pair', labels: { a: 'a.png', b: 'b.png' } });
		// A 128 × 96 pair previewed at half size: at 100% the page needs the region.
		message({ ...${pairMessage(0.5)}, a: { ...${JSON.stringify(info('a.png'))}, width: 128, height: 96 }, b: { ...${JSON.stringify(info('b.png'))}, width: 128, height: 96 } });
		await decoded(1);
		await until(() => sentOf('region').length > 0);
		results.region = sentOf('region').at(-1);
		const region = results.region;
		message({ type: 'region', seq: region.seq, a: { x: 48, y: 36, w: 32, h: 24, level: 1, width: 32, height: 24, png: '${green}' }, b: { x: 48, y: 36, w: 32, h: 24, level: 1, width: 32, height: 24, png: '${blue}' } });
		await decoded(2);
		const [left] = canvases();
		results.detail = pixel(left, ...center(left));
		results.outside = pixel(left, left.width / 2 - 40, left.height / 2);
		const box = left.getBoundingClientRect();
		left.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientX: box.left + box.width / 2 + 0.5, clientY: box.top + box.height / 2 + 0.5 }));
		await settle();
		results.probe = sentOf('probe').at(-1);
		message({ type: 'probe', x: 64, y: 48, a: [0, 255, 0, 255], b: [0, 0, 255, 255] });
		await settle();
		results.readout = app.querySelector('.probe').textContent.replace(/\\s+/g, ' ');
		message({ type: 'metrics', result: { maxAbs: 255, maxAt: [10, 20], meanAbs: 170, psnr: 4.77, ssim: 0.1, overShare: 1, identical: false }, verdict: { status: 'fail', reasons: ['PSNR 4.77 dB < 40'] } });
		await settle();
		results.badge = app.querySelector('.badge').textContent;
		results.metrics = app.querySelector('.metrics').textContent.replace(/\\s+/g, ' ');
		click('[data-action="jump-max"]');
		await settle();
		results.jumpZoom = app.querySelector('.zoom-label').textContent;
		results.jumpProbe = sentOf('probe').at(-1);
		results.lastRegion = sentOf('region').at(-1);
		click('[data-action="fit"]');
		await settle();
		results.fitZoom = app.querySelector('.zoom-label').textContent;
	`);
	expect(results.region).toMatchObject({ type: 'region', level: 1, x: 0, y: 0, w: 128, h: 96 });
	expect(results.detail).toEqual([0, 255, 0, 255]);
	expect(results.outside).toEqual([255, 0, 0, 255]);
	expect(results.probe).toEqual({ type: 'probe', x: 64, y: 48 });
	expect(results.readout).toBe('x 64, y 48 A 0 255 0 255 B 0 0 255 255 Δ 0 255 255 0');
	expect(results.badge).toBe('Fail');
	expect(results.metrics).toBe('Max 255 Mean 170 PSNR 4.77 dB SSIM 0.10000 Different 100.00% (> 2) — PSNR 4.77 dB < 40');
	expect(results.jumpZoom).toBe('800%');
	expect(results.jumpProbe).toEqual({ type: 'probe', x: 10, y: 20 });
	expect(results.lastRegion).toMatchObject({ level: 1 });
	expect(results.fitZoom).toBe('100%');
}, 150000);

test.skipIf(!existsSync(chrome))('a video pair steps and scrubs frame by frame, graphs the metrics and jumps to the worst frames', () => {
	const results = check(`
		message({ type: 'init', view: 'video', labels: { a: 'a.mov', b: 'b.mov' } });
		message({ type: 'video', a: { name: 'a.mov', width: 64, height: 48, frames: 4, codec: 'hvc1', transfer: 'PQ', bitDepth: 10 }, b: { name: 'b.mov', width: 64, height: 48, frames: 3, codec: 'avc1', transfer: 'SDR' },
			times: [[0, 0], [0.033, 0.04], [0.067, 0.08], [0.1, 0.08]], notes: ['Frame rates differ: A 30 fps, B 25 fps. Frames are paired by presentation time.'], pixelThreshold: 2 });
		await settle();
		results.first = sentOf('frame').at(-1);
		message({ type: 'frame', index: 0, scale: 1, a: { width: 64, height: 48, fullWidth: 64, fullHeight: 48, png: '${red}', doc: 1 }, b: { width: 64, height: 48, fullWidth: 64, fullHeight: 48, png: '${blue}', doc: 2 } });
		await decoded(1);
		results.frame = app.dataset.frame;
		const [left] = canvases();
		results.drawn = pixel(left, ...center(left));
		message({ type: 'frameMetrics', frames: [
			{ frame: 0, ssim: 1, psnr: null, identical: true, maxAbs: 0, meanAbs: 0, overShare: 0, flicker: null },
			{ frame: 1, ssim: 0.97, psnr: 38, maxAbs: 9, meanAbs: 1, overShare: 0.01, flicker: 0.5 },
			{ frame: 2, ssim: 0.9, psnr: 30, maxAbs: 30, meanAbs: 4, overShare: 0.2, flicker: 2 },
		] });
		await settle();
		results.worst = [...app.querySelectorAll('.worst [data-frame]')].map(node => node.textContent);
		click('.videobar [data-action="next"]');
		results.next = sentOf('frame').at(-1);
		results.label = app.querySelector('.frame-label').textContent.replace(/\\s+/g, ' ');
		const slider = app.querySelector('.slider');
		slider.value = '3';
		slider.dispatchEvent(new Event('input'));
		results.scrub = sentOf('frame').at(-1);
		app.querySelector('.worst [data-frame="2"]').click();
		results.jump = sentOf('frame').at(-1);
		message({ type: 'videoSummary', result: { frames: 4, ssim: 0.9, psnr: 30, maxAbs: 30, meanAbs: 1.25, overShare: 0.2, flicker: 2, worst: [2, 1] }, verdict: { status: 'fail', reasons: ['SSIM 0.90000 < 0.99'] } });
		await settle();
		results.summary = app.querySelector('.metrics').textContent.replace(/\\s+/g, ' ');
		results.tags = app.querySelector('.notes').title;
		document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
		results.key = sentOf('frame').at(-1);
	`);
	expect(results.first).toEqual({ type: 'frame', index: 0 });
	expect(results.frame).toBe('0');
	expect(results.drawn).toEqual([255, 0, 0, 255]);
	expect(results.worst).toEqual(['3', '2']);
	expect(results.next).toEqual({ type: 'frame', index: 1 });
	expect(results.label).toBe('Frame 2 of 4 A 0.033 s · B 0.040 s SSIM 0.97000 PSNR 38.00');
	expect(results.scrub).toEqual({ type: 'frame', index: 3 });
	expect(results.jump).toEqual({ type: 'frame', index: 2 });
	expect(results.summary).toBe('Worst of 4 frames: Max 30 Mean 1.250 PSNR 30.00 dB SSIM 0.90000 Different 20.00% (> 2) Flicker 2 — SSIM 0.90000 < 0.99');
	expect(results.tags).toContain('PQ (Shown Tone-Mapped)');
	expect(results.key).toEqual({ type: 'frame', index: 1 });
}, 150000);

test.skipIf(!existsSync(chrome))('a folder table sorts by metric, shows pass and fail, opens a pair and exports; file names are text, never markup', () => {
	const results = check(`
		message({ type: 'init', view: 'folder', labels: { a: '/a', b: '/b' } });
		const row = (index, name, result, status) => ({ index, name, kind: 'image', a: name, b: name, by: 'path', result, verdict: status ? { status, reasons: status === 'fail' ? ['SSIM low'] : [] } : undefined });
		message({ type: 'folder', labelA: '/a', labelB: '/b', onlyA: ['<b>only</b>.png'], onlyB: [], thresholds: {}, rows: [
			row(0, 'one.png', { maxAbs: 0, meanAbs: 0, psnr: null, identical: true, ssim: 1, overShare: 0 }, 'pass'),
			row(1, '<img src=x onerror="window.hacked=1">.png', { maxAbs: 40, meanAbs: 3, psnr: 31, ssim: 0.95, overShare: 0.3 }, 'fail'),
			row(2, 'three.png', undefined, undefined),
		] });
		await settle();
		const names = () => [...app.querySelectorAll('tbody tr')].map(tr => tr.firstChild.textContent);
		results.byStatus = names();
		app.querySelector('th[data-sort="ssim"]').click();
		results.bySsim = names();
		app.querySelector('th[data-sort="ssim"]').click();
		results.bySsimDown = names();
		results.sort = app.querySelector('th[data-sort="ssim"]').getAttribute('aria-sort');
		message({ type: 'pairResult', index: 2, name: 'three.png', kind: 'image', a: 'three.png', b: 'three.png', result: { error: 'three.png is not a picture ImageIO can decode.' }, verdict: { status: 'error', reasons: ['three.png is not a picture ImageIO can decode.'] } });
		await settle();
		results.counts = app.querySelector('.counts').textContent;
		results.psnr = [...app.querySelectorAll('tbody td.psnr')].map(td => td.textContent);
		app.querySelector('tbody [data-open="1"]').click();
		results.open = sent.at(-1);
		click('[data-action="export"]');
		results.export = sent.at(-1);
		results.hacked = window.hacked === 1;
		results.images = app.querySelectorAll('tbody img, .unmatched b').length;
		results.unmatched = app.querySelector('.unmatched summary').textContent;
	`);
	expect(results.byStatus).toEqual(['<img src=x onerror="window.hacked=1">.png', 'one.png', 'three.png']);
	expect(results.bySsim).toEqual(['<img src=x onerror="window.hacked=1">.png', 'one.png', 'three.png']);
	expect(results.bySsimDown).toEqual(['one.png', '<img src=x onerror="window.hacked=1">.png', 'three.png']);
	expect(results.sort).toBe('descending');
	expect(results.counts).toBe('3 pairs: 1 passed, 1 failed, 1 errors');
	expect(results.psnr).toEqual(['∞', '31.00', '—']);
	expect(results.open).toEqual({ type: 'openPair', index: 1 });
	expect(results.export).toEqual({ type: 'export' });
	expect(results.hacked).toBe(false);
	expect(results.images).toBe(0);
	expect(results.unmatched).toBe('Only in A: 1');
}, 150000);
