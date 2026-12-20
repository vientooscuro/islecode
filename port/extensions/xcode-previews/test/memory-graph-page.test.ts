import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const chrome = process.env.CHROME ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

test.skipIf(!existsSync(chrome))('a bounded memory tree links parents and children and searches beyond collapsed branches', () => {
	const folder = mkdtempSync(join(tmpdir(), 'memory-graph-page-'));
	try {
		const source = pathToFileURL(join(import.meta.dir, '../webview/memory-graph')).href;
		const file = join(folder, 'index.html');
		writeFileSync(file, `<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="${source}.css"><div id="app"></div>
<script>
const sent = [];
const acquireVsCodeApi = () => ({postMessage: message => sent.push(message.type)});
</script><script src="${source}.js"></script>
<script>
const nodes = [
	{type:'Global References',kind:'group',parent:-1},
	{type:'Branch',kind:'region',address:'0x22',parent:0,size:24},
	{type:'Needle',address:'0x23',parent:1,size:16},
	{type:'<img src=x>',address:'0x24',parent:1,size:16},
	...Array.from({ length:2000 }, (_, i) => ({ type:'Root', address:'0xd'+i, parent:-1, size:80 })),
];
window.dispatchEvent(new MessageEvent('message', {data:{type:'memoryGraph',model:{ nodes, partial:true }}}));
const one = selector => document.querySelector(selector);
const pick = text => [...document.querySelectorAll('#details button')].find(el => el.textContent.includes(text))?.click();
const selected = () => one('[aria-selected=true]')?.textContent;
const result = [sent.join(''),document.querySelectorAll('[role=treeitem]').length<100,one('#app').textContent.includes('Partial')];
result.push(!one('#app').textContent.includes('undefined'));
one('#tree').dispatchEvent(new KeyboardEvent('keydown', {key:'End'}));
result.push(selected()?.includes('0xd1999'));
const search = text => {
	const box = one('input[type=search]');
	box.value = text;
	box.dispatchEvent(new Event('input'));
};
search('needle');
result.push(selected()?.includes('Needle'), document.querySelectorAll('[role=treeitem]').length);
pick('Branch');
result.push(selected()?.includes('Branch'),one('#details').textContent.includes('Virtual span'));
pick('0x24');
result.push(selected()?.includes('0x24'), !!one('img'), one('input[type=search]').value);
search('0x23');
result.push(selected()?.includes('Needle'));
search('does not exist');
result.push(document.querySelectorAll('[role=treeitem]').length,one('#app').textContent.includes('No matches'));
document.body.textContent = JSON.stringify(result);
</script>`);
		const result = spawnSync(chrome, ['--headless=new', '--no-first-run', '--disable-background-networking', '--disable-gpu', `--user-data-dir=${folder}/profile`, '--window-size=820,580', '--dump-dom', pathToFileURL(file).href], { encoding: 'utf8', timeout: 20000 });
		expect(result.status).toBe(0);
		expect(JSON.parse(/<body>([^<]+)<\/body>/.exec(result.stdout)?.[1] ?? 'null')).toEqual(['ready', true, true, true, true, true, 3, true, true, true, false, '', true, 0, true]);
	} finally {
		rmSync(folder, { recursive: true, force: true });
	}
}, 25000);
