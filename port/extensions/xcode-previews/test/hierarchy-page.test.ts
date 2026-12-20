import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const { readHierarchy } = require('../lib/hierarchy-model');
const chrome = process.env.CHROME ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

function runPage(model: unknown, script: string) {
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
${script}
</script>`);
		const result = spawnSync(chrome, ['--headless=new', '--no-first-run', '--disable-background-networking', '--disable-gpu', `--user-data-dir=${folder}/profile`, '--window-size=960,620', '--virtual-time-budget=1200', '--dump-dom', pathToFileURL(html).href], { encoding: 'utf8', timeout: 20000 });
		expect(result.status).toBe(0);
		return JSON.parse(/<body>([^<]+)<\/body>/.exec(result.stdout)?.[1] ?? 'null');
	} finally {
		rmSync(folder, { recursive: true, force: true });
	}
}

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
	const result = runPage(model, `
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
`);
	expect(result).toEqual(['Container', false, true, 'UILabel', 'Container', true, '', 'Child', 'Container', 'UILabel', 'Container']);
}, 25000);

test.skipIf(!existsSync(chrome))('fits visible layers at their projected bounds and keeps the angle when resetting zoom', () => {
	const windowFrame = [17, -22, 402, 874];
	const model = readHierarchy({ windows: [{ class: 'UIWindow', windowFrame, children: [{
		class: 'UIView', windowFrame, children: [{ class: 'UILabel', windowFrame: [-142, 345, 95, 110] }],
	}, { class: 'Hidden', hidden: true, windowFrame: [1000, -600, 30, 80] }] }] });
	const result = runPage(model, `
const view = one('#view');
const bounds = () => {
	const boxes = [...view.querySelectorAll('.layer')].map(el => el.getBoundingClientRect());
	const box = view.getBoundingClientRect();
	const left = Math.min(...boxes.map(b => b.left)) - box.left;
	const top = Math.min(...boxes.map(b => b.top)) - box.top;
	const right = box.right - Math.max(...boxes.map(b => b.right));
	const bottom = box.bottom - Math.max(...boxes.map(b => b.bottom));
	const gap = Math.min(left, top, right, bottom);
	return gap >= 8 && gap <= 32 && Math.abs(left - right) < 2 && Math.abs(top - bottom) < 2;
};
const result = { initial: bounds() };
pick('button', '2D');
result.flat = bounds();
const filter = one('input[type=search]');
filter.value = 'UIWindow';
filter.dispatchEvent(new Event('input'));
const target = one('[data-id="2"]').getBoundingClientRect();
const pointer = { pointerId: 1, clientX: target.left + target.width / 2, clientY: target.top + target.height / 2 };
view.dispatchEvent(new PointerEvent('pointerdown', pointer));
view.dispatchEvent(new PointerEvent('pointerup', pointer));
result.picked = selected() === 'UILabel' && !filter.value;
pick('button', 'Reset View');
const spacing = one('input[type=range]');
spacing.value = '120';
spacing.dispatchEvent(new Event('input'));
view.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight' }));
result.rotated = bounds();
const before = one('.layer').getBoundingClientRect().width;
view.dispatchEvent(new WheelEvent('wheel', { deltaY: -10 }));
result.zoom = one('.layer').getBoundingClientRect().width > before;
pick('button', 'Fit');
result.restored = bounds() && Math.abs(one('.layer').getBoundingClientRect().width - before) < 0.1;
const hidden = one('input[type=checkbox]');
hidden.checked = true;
hidden.dispatchEvent(new Event('input'));
result.hidden = bounds() && view.querySelectorAll('.layer').length === 4;
hidden.checked = false;
hidden.dispatchEvent(new Event('input'));
const height = view.clientHeight;
const layerHeight = one('.layer').getBoundingClientRect().height;
view.parentElement.style.height = '330px';
const resize = new ResizeObserver(() => {
	resize.disconnect();
	result.resize = view.clientHeight < height && one('.layer').getBoundingClientRect().height < layerHeight && bounds();
	document.body.textContent = JSON.stringify(result);
});
resize.observe(view);
`);
	expect(result).toEqual({ initial: true, flat: true, picked: true, rotated: true, zoom: true, restored: true, hidden: true, resize: true });
}, 25000);

test.skipIf(!existsSync(chrome))('keeps compact SwiftUI rows searchable by their original class and readable name', () => {
	const host = '_TtGC7SwiftUI14_UIHostingViewV4Demo11ContentView_';
	const internal = '_TtC7SwiftUIP33_' + 'A'.repeat(32) + '12DrawingGroup';
	const bad = '_TtC7SwiftUI99Bogus';
	const model = readHierarchy({ windows: [{ class: host, children: [
		{ class: internal, children: [{ kind: 'accessibility', class: 'SwiftUI.AccessibilityNode', accessibilityLabel: 'Groups' }] },
		{ class: bad, accessibilityId: 'screen'.repeat(30) },
		...Array.from({ length: 32 }, (_, n) => ({ class: 'Cell' + n })),
	] }] });
	const result = runPage(model, `
const tree = one('#tree');
const filter = one('input[type=search]');
const result = { fits: tree.scrollWidth <= tree.clientWidth };
pick('.row', 'Groups');
result.accessibility = selected();
pick('.row', 'DrawingGroup');
result.internal = selected();
pick('.row', '99Bogus');
result.bad = selected();
for (let n = 0; n < 32; n++) tree.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown' }));
result.active = selected() === 'Cell31' && tree.getAttribute('aria-activedescendant') === one('.row.selected').id;
function find(name) {
	filter.value = name;
	filter.dispatchEvent(new Event('input'));
	return one('.row')?.title.includes(model.nodes[0].class);
}
result.raw = find(model.nodes[0].class);
result.friendly = find('SwiftUI._UIHostingView');
one('.row')?.click();
result.name = selected();
result.inspector = one('#props dd')?.title === model.nodes[0].class && one('#props dd')?.textContent === 'SwiftUI._UIHostingView';
document.body.textContent = JSON.stringify(result);
`);
	expect(result).toEqual({ fits: true, accessibility: 'Groups', internal: 'DrawingGroup', bad, active: true, raw: true, friendly: true, name: '_UIHostingView', inspector: true });
}, 25000);
