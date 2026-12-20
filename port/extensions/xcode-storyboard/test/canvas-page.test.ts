import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from './headless/harness.js';

const chrome = process.env.CHROME ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

test.skipIf(!existsSync(chrome))('the canvas lays out components when the webview blocks inline styles', async () => {
	const folder = mkdtempSync(join(tmpdir(), 'storyboard-layout-'));
	try {
		const file = await build(join(import.meta.dir, 'fixtures/Main.storyboard'), folder, 'light');
		appendFileSync(join(folder, 'stub.js'), `
window.addEventListener('load', () => setTimeout(() => {
	const canvas = document.querySelector('.cv-root');
	const label = document.querySelector('.cv-v[data-id="Ttl-lb-001"]');
	if (!canvas || !label) { document.title = 'missing'; return; }
	const bounds = label.getBoundingClientRect();
	const viewport = canvas.getBoundingClientRect();
	const visible = bounds.left >= viewport.left && bounds.top >= viewport.top && bounds.right <= viewport.right && bounds.bottom <= viewport.bottom;
	document.title = [visible, bounds.width > 20, bounds.height > 5, label.textContent.trim()].join('|');
}, 800));`);
		const result = spawnSync(chrome, ['--headless=new', '--no-first-run', '--disable-gpu', `--user-data-dir=${folder}/profile`, '--window-size=1460,950', '--virtual-time-budget=1200', '--dump-dom', pathToFileURL(file).href], { encoding: 'utf8', timeout: 20000 });
		expect(result.status).toBe(0);
		expect(/<title>(.*?)<\/title>/.exec(result.stdout)?.[1]).toBe('true|true|true|Hello, Storyboard');
	} finally {
		rmSync(folder, { recursive: true, force: true });
	}
}, 25000);

test.skipIf(!existsSync(chrome))('the same control can be renamed, moved and resized before editing its parent constraints', async () => {
	const folder = mkdtempSync(join(tmpdir(), 'storyboard-edit-'));
	try {
		const file = await build(join(import.meta.dir, 'fixtures/Main.storyboard'), folder, 'dark', { pick: 'Hello, Storyboard' });
		appendFileSync(join(folder, 'stub.js'), `
window.addEventListener('load', () => setTimeout(() => {
	const input = document.getElementById('f-text');
	input.value = 'Hello';
	input.dispatchEvent(new Event('change'));
	const canvas = document.querySelector('.cv-root');
	canvas.setPointerCapture = () => {};
	const label = document.querySelector('.cv-v[data-id="Ttl-lb-001"]');
	for (const node of [label, label.querySelector('.cv-handle')]) {
		node.dispatchEvent(new PointerEvent('pointerdown', {bubbles:true,button:0,clientX:10,clientY:10}));
		canvas.dispatchEvent(new PointerEvent('pointermove', {clientX:25,clientY:25}));
		canvas.dispatchEvent(new PointerEvent('pointerup'));
	}
	document.getElementById('tab-size').click();
	const constant = document.querySelector('[data-id="Cn1-01-yza"] [aria-label="Constant"]');
	constant.value = '30';
	constant.dispatchEvent(new Event('change'));
	document.title = JSON.stringify(window.__sent.filter(item => item.type.startsWith('set')));
}, 800));`);
		const result = spawnSync(chrome, ['--headless=new', '--no-first-run', '--disable-gpu', `--user-data-dir=${folder}/profile`, '--window-size=1200,860', '--virtual-time-budget=1500', '--dump-dom', pathToFileURL(file).href], { encoding: 'utf8', timeout: 20000 });
		expect(result.status).toBe(0);
		const commands = JSON.parse(/<title>(.*?)<\/title>/.exec(result.stdout)?.[1] ?? 'null');
		expect(commands).toEqual([
			{ type: 'setField', id: 'Ttl-lb-001', field: 'text', value: 'Hello' },
			{ type: 'setFrame', id: 'Ttl-lb-001', x: expect.any(Number), y: expect.any(Number) },
			{ type: 'setFrame', id: 'Ttl-lb-001', width: expect.any(Number), height: expect.any(Number) },
			{ type: 'setConstraint', id: 'Cn1-01-yza', field: 'constant', value: 30 },
		]);
	} finally {
		rmSync(folder, { recursive: true, force: true });
	}
}, 25000);
