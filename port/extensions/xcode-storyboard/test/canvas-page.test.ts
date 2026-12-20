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
	document.title = [getComputedStyle(canvas).position, bounds.width > 20, bounds.height > 5, label.textContent.trim()].join('|');
}, 800));`);
		const result = spawnSync(chrome, ['--headless=new', '--no-first-run', '--disable-gpu', `--user-data-dir=${folder}/profile`, '--window-size=1460,950', '--virtual-time-budget=1200', '--dump-dom', pathToFileURL(file).href], { encoding: 'utf8', timeout: 20000 });
		expect(result.status).toBe(0);
		expect(/<title>(.*?)<\/title>/.exec(result.stdout)?.[1]).toBe('absolute|true|true|Hello, Storyboard');
	} finally {
		rmSync(folder, { recursive: true, force: true });
	}
}, 25000);
