import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
const { Explorer } = require('../lib/explorer');
const chrome = process.env.CHROME ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

test.skipIf(!existsSync(chrome))('the graph fits the viewport, preserves pointer anchors and navigates references without exposing markup', () => {
	const folder = mkdtempSync(join(tmpdir(), 'memory-graph-page-'));
	try {
		const scripts = pathToFileURL(join(import.meta.dir, '../webview')).href;
		const file = join(folder, 'index.html');
		const explorer = new Explorer({
			source: 'apple', partial: true, selected: 1,
			nodes: [
				{ type: 'Global References', kind: 'group', root: true },
				{ type: 'Alarm', kind: 'object', address: '0x123' },
				{ type: '<img src=x>', kind: 'closure', address: '0x124' },
				...Array.from({ length: 2000 }, (_, id) => ({ type: 'Fixture' + id, address: '@' + id, kind: 'object' })),
			],
			edges: [
				{ from: 0, to: 1, label: 'instance', strength: 'strong' },
				{ from: 1, to: 2, label: 'timer', strength: 'strong' },
				{ from: 2, to: 1, label: '[capture]', strength: 'weak' },
			],
		});
		const json = (value: unknown) => JSON.stringify(value).replaceAll('<', '\\u003c');
		const html = `<!doctype html><meta charset="utf-8">
		<link rel="stylesheet" href="${scripts}/memory-graph.css"><div id="app"></div>
		<script>
			const sent = [], frames = [];
			const acquireVsCodeApi = () => ({ postMessage: m => sent.push(m) });
			window.requestAnimationFrame = f => frames.push(f);
			function flush() { while (frames.length) frames.shift()(performance.now() + 1000); }
		</script>
		${['glyphs', 'canvas', 'memory-graph'].map(name => '<script src="' + scripts + '/' + name + '.js"></script>').join('')}
		<script>
			const message = data => window.dispatchEvent(new MessageEvent('message', { data }));
			const one = q => document.querySelector(q), vp = one('.viewport'), world = one('.world');
			const state = () => { flush(); return new DOMMatrix(world.style.transform); };
			const near = (a, b) => Math.abs(a - b) < .02;
			message(${json(explorer.view())});
			const first = state(), bounds = vp.getBoundingClientRect();
			const results = { ready: sent.shift().type, small: document.querySelectorAll('[role=treeitem]').length < 100, partial: !one('.partial').hidden };
			results.nodes = document.querySelectorAll('.object-node').length;
			results.safe = !one('img') && world.textContent.includes('<img src=x>');
			results.weak = !!one('.wires g.weak');
			results.fit = [...world.querySelectorAll('button')].every(el => {
				const r = el.getBoundingClientRect();
				return r.left >= bounds.left && r.right <= bounds.right && r.top >= bounds.top && r.bottom <= bounds.bottom;
			});
			const pointer = { clientX: Math.round(bounds.left + 150), clientY: Math.round(bounds.top + 160) };
			const at = m => [(pointer.clientX - bounds.left - m.e) / m.a, (pointer.clientY - bounds.top - m.f) / m.a];
			vp.dispatchEvent(new WheelEvent('wheel', { ...pointer, deltaX: 15, deltaY: -22 }));
			const pan = state();
			results.pan = near(pan.e, first.e - 15) && near(pan.f, first.f + 22);
			vp.dispatchEvent(new WheelEvent('wheel', { ...pointer, ctrlKey: true, deltaY: -45 }));
			const next = state();
			results.anchor = next.a > pan.a && at(next).every((v, i) => near(v, at(pan)[i]));
			for (const [type, scale] of [['gesturestart', 1], ['gesturechange', 1.5], ['gestureend', 1.5]]) {
				const e = new MouseEvent(type, { ...pointer, cancelable: true });
				Object.defineProperty(e, 'scale', { value: scale });
				vp.dispatchEvent(e);
			}
			const pinch = state();
			results.pinch = near(pinch.a, next.a * 1.5) && at(pinch).every((v, i) => near(v, at(next)[i]));
			results.overview = !!one('.overview:not([hidden]) .visible-rect');
			document.dispatchEvent(new KeyboardEvent('keydown', { key: '0' }));
			results.reset = near(state().a, first.a) && one('.overview').hasAttribute('hidden');
			one('.object-node[aria-current=true]').click();
			results.inspector = !one('#details').hidden;
			one('.switch button:last-child').click();
			one('.ref').click();
			results.open = sent.at(-1);
			const nav = one('[aria-label="Toggle Object Navigator"]');
			nav.click();
			message(${json(explorer.request({ type: 'select', id: 1234 }))});
			nav.click();
			results.revealed = one('.row[aria-selected=true]')?.textContent.includes('@1231');
			one('#tree').dispatchEvent(new KeyboardEvent('keydown', { key: 'End' }));
			results.end = sent.at(-1);
			const search = one('input[type=search]');
			search.focus();
			search.value = '@1999';
			search.dispatchEvent(new Event('input'));
			search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
			results.query = sent.at(-1);
			message(${json(explorer.request({ type: 'filter', text: '@1999', cycles: false }))});
			results.match = sent.at(-1);
			results.focus = document.activeElement === vp;
			document.body.textContent = JSON.stringify(results);
		</script>`;
		writeFileSync(file, html);
		const result = spawnSync(chrome, ['--headless=new', '--no-first-run', '--disable-background-networking', '--disable-gpu',
			'--user-data-dir=' + join(folder, 'profile'), '--window-size=1100,640', '--dump-dom', pathToFileURL(file).href], { encoding: 'utf8', timeout: 20000 });
		expect(result.status).toBe(0);
		expect(JSON.parse(/<body>([^<]+)<\/body>/.exec(result.stdout)?.[1] ?? 'null')).toEqual({
			ready: 'ready', small: true, partial: true, nodes: 3, safe: true, weak: true, fit: true, pan: true, anchor: true, pinch: true, overview: true, reset: true,
			inspector: true, open: { type: 'select', id: 2 }, revealed: true, end: { type: 'rows', start: expect.any(Number), limit: 160 },
			query: { type: 'filter', text: '@1999', cycles: false }, match: { type: 'select', id: 2002 }, focus: true,
		});
	} finally {
		rmSync(folder, { recursive: true, force: true });
	}
}, 25000);
