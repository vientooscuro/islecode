import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const { readHierarchy } = require('../lib/hierarchy-model');
const chrome = process.env.CHROME ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

test.skipIf(!existsSync(chrome))('inspector links reveal owners, guide views and conflicting bounds across a filter', () => {
	const width = { first: 'UILabel 0x3', firstAttribute: 7, second: '-', secondAttribute: 0, multiplier: 1, relation: 0, priority: 1000, active: true };
	const model = readHierarchy({ windows: [{ class: 'UIWindow', address: '0x1', windowRootView: '0x2', children: [{
		class: 'Container', address: '0x2', controller: 'RootController 0x10', isControllerView: true,
		constraints: [
			{ ...width, address: '0x50', constant: 20, relation: 1, identifier: 'Minimum' },
			{ ...width, address: '0x51', constant: -10, second: 'UILayoutGuide 0x5', secondAttribute: 7, secondGuideOwner: '0x4' },
		],
		children: [
			{ class: 'UILabel', address: '0x3', constraints: [{ ...width, address: '0x52', constant: 10, identifier: '<img src=x>' }] },
			{ class: 'Child', address: '0x4', controller: 'ChildController 0x11', isControllerView: true, parentControllerView: '0x2' },
		],
	}] }] });
	const folder = mkdtempSync(join(tmpdir(), 'hierarchy-page-'));
	try {
		const source = pathToFileURL(join(import.meta.dir, '../webview/hierarchy')).href;
		const html = join(folder, 'index.html');
		writeFileSync(html, `<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="${source}.css"><div id="app"></div>
<script>const acquireVsCodeApi = () => ({postMessage() {}})</script><script src="${source}.js"></script>
<script>
const model = JSON.parse(atob('${Buffer.from(JSON.stringify(model)).toString('base64')}'));
window.dispatchEvent(new MessageEvent('message', { data: { type: 'hierarchy', model } }));
const one = selector => document.querySelector(selector);
const pick = (selector, text) => [...document.querySelectorAll(selector)].find(el => el.textContent.includes(text))?.click();
const selected = () => one('.row.selected span:nth-child(2)')?.textContent;
pick('.row', 'UIWindow');
pick('#props dd button', 'RootController');
const result = [selected()];
const filter = one('input[type=search]');
filter.value = 'UILabel';
filter.dispatchEvent(new Event('input'));
pick('.row', 'UILabel');
result.push(!!one('#props img'), one('.constraint')?.textContent.includes('width = 10'));
pick('.constraint button', 'Minimum');
result.push(filter.value, selected(), document.activeElement?.classList.contains('conflict'));
pick('.constraint button', 'UILayoutGuide');
result.push(filter.value, selected());
pick('#props dd button', 'RootController');
result.push(selected());
pick('.constraint button', 'UILabel');
result.push(selected());
pick('#props dd button', 'RootController');
result.push(selected());
document.body.textContent = JSON.stringify(result);
</script>`);
		const result = spawnSync(chrome, ['--headless=new', '--no-first-run', '--disable-background-networking', '--disable-gpu', `--user-data-dir=${folder}/profile`, '--window-size=960,620', '--dump-dom', pathToFileURL(html).href], { encoding: 'utf8', timeout: 20000 });
		expect(result.status).toBe(0);
		expect(JSON.parse(/<body>([^<]+)<\/body>/.exec(result.stdout)?.[1] ?? 'null')).toEqual(['Container', false, true, 'UILabel', 'Container', true, '', 'Child', 'Container', 'UILabel', 'Container']);
	} finally {
		rmSync(folder, { recursive: true, force: true });
	}
}, 25000);
