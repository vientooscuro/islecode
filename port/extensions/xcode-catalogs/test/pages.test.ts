import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const chrome = process.env.CHROME ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

function run(name: string, script: string) {
	const folder = mkdtempSync(join(tmpdir(), 'catalog-page-'));
	try {
		const url = (file: string) => pathToFileURL(join(import.meta.dir, '../webview', file)).href;
		const html = join(folder, 'index.html');
		writeFileSync(html, `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src file:; script-src file: 'nonce-page'">
<link rel="stylesheet" href="${url(name + '.css')}"><body>
<script nonce="page">
const sent = [];
const acquireVsCodeApi = () => ({ postMessage: value => sent.push(value), getState() {}, setState() {} });
const post = data => window.dispatchEvent(new MessageEvent('message', {data}));
</script>
<script src="${url('model.js')}"></script><script src="${url(name + '.js')}"></script>
<script nonce="page">${script}</script>`);
		const result = spawnSync(chrome, ['--headless=new', '--no-first-run', '--disable-gpu', `--user-data-dir=${folder}/profile`, '--window-size=667,820', '--dump-dom', pathToFileURL(html).href], { encoding: 'utf8', timeout: 20000 });
		expect(result.status).toBe(0);
		return JSON.parse(/<body>([^<]+)<\/body>/.exec(result.stdout)?.[1] ?? 'null');
	} finally {
		rmSync(folder, { recursive: true, force: true });
	}
}

test.skipIf(!existsSync(chrome))('a wide catalog keeps the sticky language columns aligned and edits the selected language', () => {
	expect(run('xcstrings', `
post({type:'init',source:'en',languages:['en','fr','ja','de','it']});
post({type:'rows',rows:[{k:'Save',l:{fr:{u:[{p:[],s:'new',v:'Éditer'}]}}}]});
const grid = document.querySelector('[role="grid"]');
grid.dispatchEvent(new KeyboardEvent('keydown', {key:'ArrowDown'}));
grid.scrollLeft = 220;
const cells = el => [...document.querySelectorAll(el)].map(item => item.getBoundingClientRect().left);
const input = document.querySelector('[aria-label="fr Value"]');
input.value = 'Enregistrer';
input.dispatchEvent(new Event('change'));
document.body.textContent = JSON.stringify([grid.scrollLeft, cells('.head .cell').length, cells('.head .cell').every((x,i) => x === cells('.selected .cell')[i]), sent.at(-1)]);
`)).toEqual([220, 8, true, { type: 'setValue', key: 'Save', lang: 'fr', path: [], value: 'Enregistrer' }]);
}, 25000);

test.skipIf(!existsSync(chrome))('a color edit stays on the dark variant when the document refreshes', () => {
	expect(run('assets', `
const view = {kind:'colorset',name:'Brand',colors:[[],['dark']].map((ap,i) => ({i,ap,space:'srgb',comps:{red:1,green:0,blue:0,alpha:1},hex:'#FF0000'}))};
post({type:'model',view});
const hex = document.querySelectorAll('[aria-label="Hex"]')[1];
hex.focus();
hex.value = '#0f0';
hex.dispatchEvent(new Event('change'));
post({type:'model',view});
document.body.textContent = JSON.stringify([document.querySelector('h1').textContent,document.activeElement === document.querySelectorAll('[aria-label="Hex"]')[1],sent.at(-1)]);
`)).toEqual(['Brand', true, { type: 'setColor', index: 1, space: 'srgb', comps: { red: 0, green: 1, blue: 0, alpha: 1 } }]);
}, 25000);
