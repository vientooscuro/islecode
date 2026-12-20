import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const chrome = process.env.CHROME ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

test.skipIf(!existsSync(chrome))('a tall preview fits a short split without distortion and keeps its touch coordinates', () => {
	const folder = mkdtempSync(join(tmpdir(), 'preview-page-'));
	try {
		const source = pathToFileURL(join(import.meta.dir, '../webview/preview')).href;
		const html = join(folder, 'index.html');
		writeFileSync(html, `<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="${source}.css"><div id="app"></div>
<script>
const sent = [];
const acquireVsCodeApi = () => ({ postMessage: message => sent.push(message) });
const post = data => window.dispatchEvent(new MessageEvent('message', {data}));
</script><script src="${source}.js"></script>
<script>
post({type:'state',status:'Building…',previews:[]});
const pending = document.querySelector('.empty').textContent;
post({type:'frame',width:420,height:900,format:'png',data:'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M/wHwAF/gL+Xwz8VwAAAABJRU5ErkJggg=='});
const frame = document.getElementById('frame');
const bounds = frame.getBoundingClientRect();
const stage = document.getElementById('stage');
stage.setPointerCapture = () => {};
const point = {bubbles:true,clientX:bounds.x+bounds.width/2,clientY:bounds.y+bounds.height/4};
for (const sequence of [['pointerdown', 'mousedown', 'pointerup', 'mouseup'], ['mousedown', 'pointerup', 'mouseup']]) {
	for (const name of sequence) frame.dispatchEvent(name.startsWith('pointer') ? new PointerEvent(name, point) : new MouseEvent(name, point));
}
const touches = sent.filter(m => m.type === 'touch');
document.body.textContent = JSON.stringify([pending,Math.abs(bounds.width/bounds.height-420/900)<0.001,bounds.bottom<window.innerHeight,
	touches.map(m => m.phase), Math.round(touches[0].x), Math.round(touches[0].y),
	// MouseEvent rounds clientX/Y to a CSS pixel, PointerEvent preserves fractions.
	touches.every(m => Math.abs(m.x - 210) < 420 / bounds.width && Math.abs(m.y - 225) < 900 / bounds.height)]);
</script>`);
		const result = spawnSync(chrome, ['--headless=new', '--no-first-run', '--disable-gpu', `--user-data-dir=${folder}/profile`, '--window-size=550,500', '--dump-dom', pathToFileURL(html).href], { encoding: 'utf8', timeout: 20000 });
		expect(result.status).toBe(0);
		expect(JSON.parse(/<body>([^<]+)<\/body>/.exec(result.stdout)?.[1] ?? 'null')).toEqual(['Building…', true, true, ['down', 'up', 'down', 'up'], 210, 225, true]);
	} finally {
		rmSync(folder, { recursive: true, force: true });
	}
}, 25000);
