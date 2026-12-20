import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
	for (const selector of ['.cv-v[data-id="Ttl-lb-001"]', '.cv-v[data-id="Ttl-lb-001"] .cv-handle']) {
		const node = document.querySelector(selector);
		node.dispatchEvent(new PointerEvent('pointerdown', {bubbles:true,button:0,clientX:10,clientY:10}));
		canvas.dispatchEvent(new PointerEvent('pointermove', {clientX:25,clientY:25}));
		canvas.dispatchEvent(new PointerEvent('pointerup'));
	}
	const drawing = () => document.querySelector('[aria-label="Drawing"]').value;
	const modes = [drawing()];
	document.getElementById('tab-size').click();
	const constant = document.querySelector('[data-id="Cn1-01-yza"] [aria-label="Constant"]');
	constant.value = '30';
	constant.dispatchEvent(new Event('change'));
	modes.push(drawing());
	const scene = window.__SB.messages.find(m => m.type === 'scenes').scenes[1];
	const view = scene.objects[0].children.find(v => v.id === 'Hvw-01-abc');
	view.constraints[0].constant = 30;
	window.dispatchEvent(new MessageEvent('message', { data: { type: 'patch', scenes: [scene], remove: [] } }));
	const label = () => document.querySelector('.cv-v[data-id="Ttl-lb-001"]');
	const portrait = label().style.top;
	document.querySelector('[title="Portrait or landscape"]').click();
	document.title = JSON.stringify([modes, portrait, label().style.width, label().style.top, window.__sent.filter(item => item.type.startsWith('set'))]);
}, 800));`);
		const result = spawnSync(chrome, ['--headless=new', '--no-first-run', '--disable-gpu', `--user-data-dir=${folder}/profile`, '--window-size=1200,860', '--virtual-time-budget=1500', '--dump-dom', pathToFileURL(file).href], { encoding: 'utf8', timeout: 20000 });
		expect(result.status).toBe(0);
		const [modes, portrait, width, top, commands] = JSON.parse(/<title>(.*?)<\/title>/.exec(result.stdout)?.[1] ?? 'null');
		expect(modes).toEqual(['frames', 'approx']);
		expect([portrait, width, top]).toEqual(['133px', '702px', '62px']);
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

test.skipIf(!existsSync(chrome))('uses the matching image and color and scopes overrides to a size class', async () => {
	const folder = mkdtempSync(join(tmpdir(), 'storyboard-traits-'));
	try {
		const document = join(folder, 'test.storyboard');
		const source = readFileSync(join(import.meta.dir, 'fixtures/Main.storyboard'), 'utf8');
		writeFileSync(document, source.replace('<subviews>', '<subviews><imageView id="im" image="Coast" contentMode="scaleAspectFit"><rect key="frame" x="20" y="450" width="120" height="64"/><color key="backgroundColor" name="Sea"/></imageView>')
			.replace('id="Ttl-lb-001">', 'id="Ttl-lb-001"><variation key="widthClass=regular" hidden="YES"/>'));
		const file = await build(document, folder, 'dark', { pick: 'Hello, Storyboard', tab: 'traits' });
		appendFileSync(join(folder, 'stub.js'), `
window.addEventListener('load', () => setTimeout(() => {
	const light = 'data:image/png;base64,AA==';
	const dark = 'data:image/png;base64,AQ==';
	window.dispatchEvent(new MessageEvent('message', { data: { type: 'assets', images: [{ name: 'Coast', light, dark, scale: 2 }], colors: [{ name: 'Sea', light: [1,1,1,1], dark: [0,0,0,1] }] } }));
	const initial = document.querySelector('.cv-v[data-id="im"] img').src === light;
	document.querySelector('[title="Light or dark appearance"]').click();
	const node = document.querySelector('.cv-v[data-id="im"]');
	const image = node.querySelector('img');
	const traits = document.querySelector('[aria-label="Size Class"]');
	traits.value = 'widthClass=regular';
	traits.dispatchEvent(new Event('change'));
	document.querySelector('[aria-label="Reset Hidden"]').click();
	const field = document.querySelector('[data-id="Cn1-01-yza"] [aria-label="Constant"]');
	field.value = '29';
	field.dispatchEvent(new Event('change'));
	document.title = JSON.stringify([initial, image.src === dark, image.style.objectFit, node.style.backgroundColor, ...window.__sent.filter(m => ['traits', 'removeVariation', 'setVariation'].includes(m.type)).slice(-3)]);
}, 800));`);
		const result = spawnSync(chrome, ['--headless=new', '--no-first-run', '--disable-gpu', `--user-data-dir=${folder}/profile`, '--window-size=1220,900', '--virtual-time-budget=1500', '--dump-dom', pathToFileURL(file).href], { encoding: 'utf8', timeout: 20000 });
		expect(result.status).toBe(0);
		expect(JSON.parse(/<title>(.*?)<\/title>/.exec(result.stdout)?.[1] ?? 'null')).toEqual([
			true, true, 'contain', 'rgb(0, 0, 0)',
			{ type: 'traits', widthClass: 'regular', heightClass: 'any' },
			{ type: 'removeVariation', id: 'Ttl-lb-001', key: 'widthClass=regular', field: 'hidden' },
			{ type: 'setVariation', id: 'Cn1-01-yza', key: 'widthClass=regular', field: 'constant', value: 29 },
		]);
	} finally {
		rmSync(folder, { recursive: true, force: true });
	}
}, 25000);

test.skipIf(!existsSync(chrome))('the object library searches UIKit names, places a view at canvas coordinates and can add a scene by keyboard', async () => {
	const folder = mkdtempSync(join(tmpdir(), 'storyboard-library-'));
	try {
		const file = await build(join(import.meta.dir, 'fixtures/Main.storyboard'), folder, 'dark', { pick: 'Hello, Storyboard' });
		appendFileSync(join(folder, 'stub.js'), `
window.addEventListener('load', () => setTimeout(() => {
	const search = document.querySelector('[aria-label="Search Library"]');
	const open = text => {
		document.querySelector('.add-object').click();
		search.value = text;
		search.dispatchEvent(new Event('input'));
	};
	open('UISwitch');
	const button = document.querySelector('[data-kind="switch"]');
	const parent = document.querySelector('.cv-v[data-id="Ttl-lb-001"]').parentElement;
	const bounds = parent.getBoundingClientRect();
	const point = { clientX: bounds.left + bounds.width * 0.5, clientY: bounds.top + bounds.height * 0.5 };
	const visible = button.getBoundingClientRect().height <= 40;
	button.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, clientX: 80, clientY: 80 }));
	document.dispatchEvent(new PointerEvent('pointermove', point));
	document.dispatchEvent(new PointerEvent('pointerup', point));
	open('Navigation Controller');
	search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
	const [view, scene] = window.__sent.filter(item => item.type.startsWith('add'));
	document.title = JSON.stringify([visible, view?.parent === parent.dataset.id, view?.x === Math.round(parent.offsetWidth / 2), view?.y === Math.round(parent.offsetHeight / 2), view?.kind, scene]);
}, 800));`);
		const result = spawnSync(chrome, ['--headless=new', '--no-first-run', '--disable-gpu', `--user-data-dir=${folder}/profile`, '--window-size=1220,900', '--virtual-time-budget=1500', '--dump-dom', pathToFileURL(file).href], { encoding: 'utf8', timeout: 20000 });
		expect(result.status).toBe(0);
		expect(JSON.parse(/<title>(.*?)<\/title>/.exec(result.stdout)?.[1] ?? 'null')).toEqual([true, true, true, true, 'switch', { type: 'addScene', kind: 'navigationController' }]);
	} finally {
		rmSync(folder, { recursive: true, force: true });
	}
}, 25000);

test.skipIf(!existsSync(chrome))('table mode changes use the host and zero-point system labels remain visible', async () => {
	const folder = mkdtempSync(join(tmpdir(), 'storyboard-table-'));
	try {
		const source = join(folder, 'Refresh.storyboard');
		const refresh = '<refreshControl key="refreshControl" id="Ref-01-abc"><rect key="frame" width="393" height="60" x="0" y="-60"/>' +
			'<attributedString key="attributedTitle"><fragment content="Pull to Refresh"/></attributedString></refreshControl>';
		writeFileSync(source, readFileSync(join(import.meta.dir, 'fixtures/Main.storyboard'), 'utf8').replace('</tableViewController>', refresh + '</tableViewController>'));
		const file = await build(source, folder, 'light');
		appendFileSync(join(folder, 'stub.js'), `
window.__SB.inspectors['Tbl-01-jkl'].revision = 3;
window.addEventListener('load', () => {
	setTimeout(() => [...document.querySelectorAll('.row .name')].find(name => name.textContent === 'Table View')?.click(), 500);
	setTimeout(() => {
		const label = document.querySelector('.cv-v[data-id="Cl1-01-mno"] .cv-t');
		const mode = document.getElementById('f-dataMode');
		if (!label || !mode) { document.title = 'Missing: ' + [!label, !mode, window.__sent.at(-1)?.id]; return; }
		const refresh = document.querySelector('.cv-v[data-id="Ref-01-abc"]');
		if (refresh?.textContent !== 'Pull to Refresh' || !refresh.querySelector('.cv-spinner') ||
			refresh.offsetHeight !== 60 || !refresh.dataset.managed || refresh.getBoundingClientRect().bottom > label.getBoundingClientRect().top + 1) {
			document.title = 'Refresh overlaps rows or lacks a title'; return;
		}
		const count = document.getElementById('f-prototypeCount');
		document.querySelector('[aria-label="Add to Prototypes"]')?.click();
		const append = window.__sent.at(-1);
		mode.value = 'static';
		mode.dispatchEvent(new Event('change'));
		const message = window.__sent.at(-1);
		document.title = [label.textContent, getComputedStyle(label).fontSize, message.type, message.id, message.mode, mode.value, count?.min, append.field, append.value, append.revision].join('|');
	}, 1000);
});`);
		const result = spawnSync(chrome, ['--headless=new', '--no-first-run', '--disable-gpu', `--user-data-dir=${folder}/profile`, '--window-size=1220,800', '--virtual-time-budget=1500', '--dump-dom', pathToFileURL(file).href], { encoding: 'utf8', timeout: 20000 });
		expect(result.status).toBe(0);
		expect(/<title>(.*?)<\/title>/.exec(result.stdout)?.[1]).toBe('Title|17px|changeTableMode|Tbl-01-jkl|static|prototypes|1|prototypeCount|2|3');
	} finally {
		rmSync(folder, { recursive: true, force: true });
	}
}, 25000);

test.skipIf(!existsSync(chrome))('Design previews list row text, a bounded label and the simulated keyboard', async () => {
	const folder = mkdtempSync(join(tmpdir(), 'storyboard-rows-'));
	try {
		const file = join(folder, 'rows.storyboard');
		const source = readFileSync(join(import.meta.dir, 'fixtures/Main.storyboard'), 'utf8');
		writeFileSync(file, source.replace('Hello, Storyboard', 'Storyboard '.repeat(30))
			.replace('adjustsFontSizeToFit="NO"', 'minimumScaleFactor="0.5"')
			.replace('<navigationController ', '<navigationController keyboardType="on" ')
			.replace('dataMode="prototypes"', 'dataMode="static"')
			.replace('<prototypes>', '<sections><tableViewSection id="Section-1"><cells>')
			.replace('</prototypes>', '</cells></tableViewSection></sections>')
			.replace(/<tableViewCell [^>]+>[\s\S]+?<\/tableViewCell>/, `<tableViewCell id="Cel-01-pqr" accessoryType="disclosureIndicator">
				<rect key="frame" x="0" y="0" width="393" height="58"/>
				<listContentConfiguration key="contentConfiguration" style="subtitleCell" text="Contact" secondaryText="Home &amp; Office" textToSecondaryTextVerticalPadding="3"/>
			</tableViewCell>`));
		const page = await build(file, folder, 'light');
		appendFileSync(join(folder, 'stub.js'), `
window.addEventListener('load', () => setTimeout(() => {
	const size = getComputedStyle(document.querySelector('.cv-v[data-id="Ttl-lb-001"] .cv-t')).fontSize;
	const keyboard = document.querySelector('.cv-keyboard')?.getBoundingClientRect().height > 0;
	[...document.querySelectorAll('.row .name')].find(name => name.textContent === 'Table View')?.click();
	setTimeout(() => {
		const content = document.querySelector('.cv-v[data-id="Cel-01-pqr"] .cv-list-copy');
		document.title = JSON.stringify([size, content && Array.from(content.children, child => child.textContent.replace('&', '+')),
			content && getComputedStyle(content).flexDirection, content?.lastElementChild.style.marginTop, keyboard]);
	}, 450);
}, 500));`);
		const result = spawnSync(chrome, ['--headless=new', '--no-first-run', '--disable-gpu', `--user-data-dir=${folder}/profile`, '--window-size=1480,900', '--virtual-time-budget=1500', '--dump-dom', pathToFileURL(page).href], { encoding: 'utf8', timeout: 20000 });
		expect(result.status).toBe(0);
		expect(JSON.parse(/<title>(.*?)<\/title>/.exec(result.stdout)?.[1] ?? 'null')).toEqual(['11px', ['Contact', 'Home + Office'], 'column', '3px', true]);
	} finally {
		rmSync(folder, { recursive: true, force: true });
	}
}, 25000);

test.skipIf(!existsSync(chrome))('a freeform controller paints rich runs and the active state, then respects a device override', async () => {
	const folder = mkdtempSync(join(tmpdir(), 'storyboard-runs-'));
	try {
		const document = join(folder, 'test.storyboard');
		const source = readFileSync(join(import.meta.dir, 'fixtures/Main.storyboard'), 'utf8');
		writeFileSync(document, source
			.replace('<view key="view"', '<freeformSimulatedSizeMetrics key="simulatedDestinationMetrics"/><size key="freeformSize" width="354" height="680"/><view key="view"')
			.replace('text="Hello, Storyboard"', 'usesAttributedText="YES"')
			.replace('id="Ttl-lb-001">', 'id="Ttl-lb-001"><attributedString key="attributedText"><fragment content="One"><attributes><font key="NSFont" name=".AppleSystemUIFont" size="19"/><color key="NSColor" red="1" green="0" blue="0" alpha="1" colorSpace="custom" customColorSpace="sRGB"/></attributes></fragment><fragment><string key="content"> &amp; &lt;div&gt;</string></fragment></attributedString>')
			.replace('id="Btn-01-xyz">', 'id="Btn-01-xyz" selected="YES">')
			.replace('<buttonConfiguration key="configuration" style="filled" title="Go"/>', '<state key="selected"><attributedString key="attributedTitle"><fragment content="Done"/></attributedString></state>'));
		const file = await build(document, folder, 'light');
		appendFileSync(join(folder, 'stub.js'), `
window.addEventListener('load', () => setTimeout(() => {
	const root = () => document.querySelector('[data-id="Hvw-01-abc"]');
	const label = document.querySelector('[data-id="Ttl-lb-001"].cv-v .cv-t');
	const first = label.querySelector('span');
	const values = [root().style.width, root().style.height, label.textContent.includes('<div>'), label.querySelector('div') === null,
		first && getComputedStyle(first).color, first && getComputedStyle(first).fontSize, document.querySelector('[data-id="Btn-01-xyz"].cv-v').textContent];
	const device = document.querySelector('[aria-label="Device"]');
	device.value = 'retina6_0';
	device.dispatchEvent(new Event('change'));
	document.title = JSON.stringify([...values, root().style.width, root().style.height]);
}, 800));`);
		const result = spawnSync(chrome, ['--headless=new', '--no-first-run', '--disable-gpu', `--user-data-dir=${folder}/profile`, '--window-size=1420,880', '--virtual-time-budget=1500', '--dump-dom', pathToFileURL(file).href], { encoding: 'utf8', timeout: 20000 });
		expect(result.status).toBe(0);
		expect(JSON.parse(/<title>(.*?)<\/title>/.exec(result.stdout)?.[1] ?? 'null')).toEqual(['354px', '680px', true, true, 'rgb(255, 0, 0)', '19px', 'Done', '390px', '844px']);
	} finally {
		rmSync(folder, { recursive: true, force: true });
	}
}, 25000);

test.skipIf(!existsSync(chrome))('Design reflects control values and lets the inspector select managed toolbar items', async () => {
	const folder = mkdtempSync(join(tmpdir(), 'storyboard-controls-'));
	try {
		const path = join(folder, 'controls.storyboard');
		const base = readFileSync(join(import.meta.dir, 'fixtures/Main.storyboard'), 'utf8');
		writeFileSync(path, base.replace('<subviews>', `<subviews>
			<colorWell id="well"><rect key="frame" x="256" y="340" width="32" height="32"/><color key="selectedColor" red="0.3" green="0.4" blue="0.2" alpha="1" colorSpace="custom" customColorSpace="displayP3"/></colorWell>
			<mtkView id="metal"><rect key="frame" x="20" y="752" width="160" height="70"/><color key="clearColor" red="0" green="1" blue="0" alpha="1" colorSpace="custom" customColorSpace="sRGB"/></mtkView>
			<stepper id="steps" minimumValue="1" maximumValue="3" value="3"><rect key="frame" x="16" y="340" width="94" height="32"/></stepper>
			<activityIndicatorView id="busy" animating="YES"><rect key="frame" x="150" y="340" width="20" height="20"/></activityIndicatorView>
			<datePicker id="picker" style="inline" datePickerMode="date" useCurrentDate="NO"><rect key="frame" x="20" y="390" width="353" height="262"/><date key="date" timeIntervalSinceReferenceDate="803260800"/></datePicker>
			<toolbar id="tools"><rect key="frame" x="12" y="690" width="350" height="44"/><items><barButtonItem id="save" title="Save" style="done"/></items></toolbar>
			<imageView id="star"><rect key="frame" x="214" y="340" width="30" height="30"/><imageReference key="image" image="star" catalog="system"/><color key="tintColor" red="1" green="0" blue="0" alpha="1" colorSpace="custom" customColorSpace="sRGB"/></imageView>`));
		const file = await build(path, folder, 'dark');
		appendFileSync(join(folder, 'stub.js'), `
window.addEventListener('load', () => setTimeout(() => {
	window.dispatchEvent(new MessageEvent('message', { data: { type: 'assets', images: [], colors: [], symbols: [{ name: 'star', width: 22, height: 21, png: 'iVBORw0KGgoAAAA' }] } }));
	const canvas = document.querySelector('.cv-root');
	canvas.setPointerCapture = () => {};
	const item = document.querySelector('.cv-item[data-id="save"]');
	item.dispatchEvent(new PointerEvent('pointerdown', {bubbles:true,button:0,clientX:10,clientY:10}));
	canvas.dispatchEvent(new PointerEvent('pointerup'));
	const symbol = document.querySelector('.cv-symbol');
	document.title = JSON.stringify([document.querySelector('.cv-stepper span:last-child').style.opacity,
		document.querySelectorAll('.cv-spinner span').length, document.querySelectorAll('.cv-weekday').length,
		symbol.style.maskImage.startsWith('url("data:image/png;base64,'), symbol.style.backgroundColor, item.textContent,
		window.__sent.some(item => item.type === 'select' && item.id === 'save'),
		document.querySelector('.cv-color-well i')?.style.backgroundColor,
		document.querySelector('.cv-v[data-id="metal"]')?.style.backgroundColor]);
}, 800));`);
		const result = spawnSync(chrome, ['--headless=new', '--no-first-run', '--disable-gpu', `--user-data-dir=${folder}/profile`, '--window-size=965,775', '--virtual-time-budget=1500', '--dump-dom', pathToFileURL(file).href], { encoding: 'utf8', timeout: 20000 });
		expect(result.status).toBe(0);
		expect(JSON.parse(/<title>(.*?)<\/title>/.exec(result.stdout)?.[1] ?? 'null')).toEqual(['0.3', 8, 7, true, 'rgb(255, 0, 0)', 'Save', true, 'color(display-p3 0.3 0.4 0.2)', 'rgb(0, 255, 0)']);
	} finally {
		rmSync(folder, { recursive: true, force: true });
	}
}, 25000);

test.skipIf(!existsSync(chrome))('inspectable fields use the typed values shared with Identity and reset just the override', async () => {
	const folder = mkdtempSync(join(tmpdir(), 'storyboard-class-'));
	try {
		const file = await build(join(import.meta.dir, 'fixtures/Main.storyboard'), folder, 'dark', { pick: 'Hello, Storyboard' });
		appendFileSync(join(folder, 'stub.js'), `
const data = window.__SB.inspectors['Ttl-lb-001'];
data.customClass = 'UI.RoundedLabel';
data.inspectables = [{ name: 'cornerRadius', type: 'number' }, { name: 'highlight', type: 'color' }, { name: 'bounds', type: 'rect' }, { name: 'enabled', type: 'boolean' }];
data.runtime.push({ keyPath: 'cornerRadius', type: 'number', value: 2.5, index: 1 });
data.revision = 17;
window.addEventListener('load', () => setTimeout(() => {
	const change = (el, value) => { el.value = value; el.dispatchEvent(new Event('change')); };
	const radius = document.getElementById('runtime-cornerRadius');
	const value = radius.value;
	change(radius, '7');
	change(document.querySelector('[aria-label="Bounds height"]'), '22');
	change(document.querySelector('[aria-label="Highlight kind"]'), 'rgb');
	change(document.getElementById('runtime-enabled'), 'no');
	document.querySelector('[aria-label="Reset cornerRadius"]').click();
	document.getElementById('tab-identity').click();
	change(document.getElementById('runtime-1'), '8.5');
	document.title = JSON.stringify([value, window.__sent.filter(item => item.type.endsWith('Runtime'))]);
}, 500));`);
		const result = spawnSync(chrome, ['--headless=new', '--no-first-run', '--disable-gpu', `--user-data-dir=${folder}/profile`, '--window-size=1120,820', '--virtual-time-budget=1400', '--dump-dom', pathToFileURL(file).href], { encoding: 'utf8', timeout: 20000 });
		expect(result.status).toBe(0);
		const [value, commands] = JSON.parse(/<title>(.*?)<\/title>/.exec(result.stdout)?.[1] ?? 'null');
		expect(value).toBe('2.5');
		const base = { id: 'Ttl-lb-001', revision: 17 };
		expect(commands).toEqual([
			{ ...base, type: 'setRuntime', index: 1, spec: { type: 'number', keyPath: 'cornerRadius', value: 7 } },
			{ ...base, type: 'addRuntime', spec: { type: 'rect', keyPath: 'bounds', value: { x: 0, y: 0, width: 0, height: 22 } } },
			{ ...base, type: 'addRuntime', spec: { type: 'color', keyPath: 'highlight', value: { kind: 'rgb', r: 0, g: 0, b: 0, a: 1 } } },
			{ ...base, type: 'addRuntime', spec: { type: 'boolean', keyPath: 'enabled', value: false } },
			{ ...base, type: 'removeRuntime', index: 1 },
			{ ...base, type: 'setRuntime', index: 1, spec: { type: 'number', keyPath: 'cornerRadius', value: 8.5 } },
		]);
	} finally {
		rmSync(folder, { recursive: true, force: true });
	}
}, 25000);

test.skipIf(!existsSync(chrome))('Design reserves simulated bars, renders grouped buttons and reads the layer radius from Xcode numeric children', async () => {
	const folder = mkdtempSync(join(tmpdir(), 'storyboard-bars-'));
	try {
		const fixture = join(folder, 'Bars.storyboard');
		let text = readFileSync(join(import.meta.dir, 'fixtures/Main.storyboard'), 'utf8');
		text = text.replace('title="Home" id="Nvi-01-wxy"/>', `title="Home" prompt="Summary" id="Nvi-01-wxy">
			<leftBarButtonItems><barButtonItem title="Back" id="Lft-01-btn"/><barButtonItem title="Edit" id="Lft-02-btn"/></leftBarButtonItems>
			<centerItemGroups><barButtonItemGroup id="Grp-01-bar">
				<barButtonItem key="representativeItem" id="Rep-01-bar" title="Format"/>
				<barButtonItems><barButtonItem title="Bold" id="Bld-01-bar"/><barButtonItem title="Italic" id="Ita-01-bar"/></barButtonItems>
			</barButtonItemGroup></centerItemGroups>
			<barButtonItem key="rightBarButtonItem" title="Done" id="Rgt-01-btn"/>
		</navigationItem>
		<toolbarItems><barButtonItem title="Save" id="Sav-00-btn"/></toolbarItems>
		<simulatedNavigationBarMetrics key="simulatedTopBarMetrics" prompted="YES" barStyle="black"/>
		<simulatedToolbarMetrics key="simulatedBottomBarMetrics"/>
		<simulatedStatusBarMetrics key="simulatedStatusBarMetrics" statusBarStyle="darkContent"/>`)
			.replace('</userDefinedRuntimeAttributes>', '<userDefinedRuntimeAttribute type="number" keyPath="layer.cornerRadius"><real key="value" value="3.5"/></userDefinedRuntimeAttribute></userDefinedRuntimeAttributes>');
		writeFileSync(fixture, text);
		const file = await build(fixture, folder, 'light', { pick: 'Hello, Storyboard' });
		appendFileSync(join(folder, 'stub.js'), `
window.addEventListener('load', () => setTimeout(() => {
	const screen = document.querySelector('[data-scene="Hsc-02-def"] .cv-screen');
	const title = value => screen.querySelector(value)?.textContent;
	const read = () => [...screen.querySelectorAll('.cv-actions')].map(group => group.textContent);
	const group = screen.querySelector('[data-id="Grp-01-bar"]');
	const visible = () => [...group.querySelectorAll('.cv-item')].filter(node => node.getBoundingClientRect().width > 0).map(node => node.textContent);
	const narrow = visible();
	group.closest('.cv-nav').style.width = '844px';
	const result = [read(), narrow, visible(), title('.cv-nav-prompt'), title('[data-id="Sav-00-btn"]'), title('.cv-status-bar'), screen.querySelector('[data-id="Ttl-lb-001"]').style.borderRadius];
	const mode = document.querySelector('[aria-label="Drawing"]');
	mode.value = 'frames'; mode.dispatchEvent(new Event('change'));
	document.title = JSON.stringify([...result, read()]);
}, 500));`);
		const result = spawnSync(chrome, ['--headless=new', '--no-first-run', '--disable-gpu', `--user-data-dir=${folder}/profile`, '--window-size=1200,820', '--virtual-time-budget=1300', '--dump-dom', pathToFileURL(file).href], { encoding: 'utf8', timeout: 20000 });
		expect(result.status).toBe(0);
		expect(JSON.parse(/<title>(.*?)<\/title>/.exec(result.stdout)?.[1] ?? 'null')).toEqual([['BackEdit', 'Done'], ['Format'], ['Bold', 'Italic'], 'Summary', 'Save', '9:41', '3.5px', []]);
	} finally {
		rmSync(folder, { recursive: true, force: true });
	}
}, 25000);

test.skipIf(!existsSync(chrome))('Connections expands one real segue, sends a typed edit, and reuses an existing selector', async () => {
	const folder = mkdtempSync(join(tmpdir(), 'storyboard-links-'));
	try {
		const file = await build(join(import.meta.dir, 'fixtures/Main.storyboard'), folder, 'light', { pick: 'Button - Go', tab: 'connections', link: 'Sg1-01-jkl' });
		appendFileSync(join(folder, 'stub.js'), `
window.addEventListener('load', () => setTimeout(() => {
	document.querySelector('[data-id="Sg1-01-jkl"] .link-summary').click();
	setTimeout(() => {
		const change = (id, value) => { const el = document.getElementById(id); el.value = value; el.dispatchEvent(new Event('change')); };
		change('link-Sg1-01-jkl-identifier', 'detail');
		change('link-mode', 'action');
		change('link-source', 'existing');
		change('link-name', 'bringToFront:');
		document.getElementById('link-name').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
		const pane = document.getElementById('inspector-panel');
		document.title = JSON.stringify([pane.scrollWidth <= pane.clientWidth, window.__sent.filter(item => ['setConnection','connect'].includes(item.type))]);
	}, 80);
}, 500));`);
		const result = spawnSync(chrome, ['--headless=new', '--no-first-run', '--disable-gpu', `--user-data-dir=${folder}/profile`, '--window-size=1090,830', '--virtual-time-budget=1400', '--dump-dom', pathToFileURL(file).href], { encoding: 'utf8', timeout: 20000 });
		expect(result.status).toBe(0);
		expect(JSON.parse(/<title>(.*?)<\/title>/.exec(result.stdout)?.[1] ?? 'null')).toEqual([true, [
			{ type: 'setConnection', id: 'Sg1-01-jkl', field: 'identifier', value: 'detail' },
			{ type: 'connect', source: 'Btn-01-xyz', controller: 'Hom-e1-vc1', name: 'bringToFront:', kind: 'action', existing: true, event: 'touchUpInside' },
		]]);
	} finally {
		rmSync(folder, { recursive: true, force: true });
	}
}, 25000);

test.skipIf(!existsSync(chrome))('changing opacity keeps exact color components and discards stale drafts after a document change', async () => {
	const folder = mkdtempSync(join(tmpdir(), 'storyboard-precision-'));
	try {
		const file = await build(join(import.meta.dir, 'fixtures/Main.storyboard'), folder, 'dark', { pick: 'Hello, Storyboard' });
		appendFileSync(join(folder, 'stub.js'), `
const before = window.__SB.inspectors['Ttl-lb-001'];
const field = (data, name) => data.sections.flatMap(section => section.fields).find(f => f.id === name);
before.revision = 11;
field(before, 'textColor').value = {kind:'rgb', r:0.3, g:0, b:0.2345678912345, a:1, space:'displayP3'};
window.addEventListener('load', () => setTimeout(() => {
	const alpha = document.querySelector('[data-field="textColor"] input[type="number"]');
	alpha.value = '0.45';
	alpha.dispatchEvent(new Event('change'));
	const text = document.getElementById('f-text');
	text.focus();
	text.value = 'Old draft';
	const after = JSON.parse(JSON.stringify(before));
	after.revision++;
	field(after, 'text').value = 'Updated on disk';
	window.dispatchEvent(new MessageEvent('message', { data: { type: 'inspect', id: after.id, data: after } }));
	const next = document.getElementById('f-text');
	const current = next.value;
	next.value = 'New draft';
	next.dispatchEvent(new Event('change'));
	const lines = document.getElementById('f-numberOfLines');
	lines.focus();
	lines.value = '27';
	const saved = structuredClone(after);
	saved.revision++;
	field(saved, 'text').value = 'New draft';
	window.dispatchEvent(new MessageEvent('message', { data: { type: 'inspect', id: saved.id, data: saved } }));
	lines.dispatchEvent(new Event('change'));
	const reset = field => window.dispatchEvent(new MessageEvent('message', { data: { type: 'inspect', id: saved.id, data: saved, reset: field } }));
	reset('text');
	const draft = document.getElementById('f-numberOfLines').value;
	reset('numberOfLines');
	const restored = document.getElementById('f-numberOfLines').value;
	document.title = JSON.stringify([current, window.__sent.filter(message => message.type === 'setField'), draft, restored, String(field(saved, 'numberOfLines').value ?? '')]);
}, 700));`);
		const result = spawnSync(chrome, ['--headless=new', '--no-first-run', '--disable-gpu', `--user-data-dir=${folder}/profile`, '--window-size=1340,890', '--virtual-time-budget=1500', '--dump-dom', pathToFileURL(file).href], { encoding: 'utf8', timeout: 20000 });
		expect(result.status).toBe(0);
		const [current, commands, draft, restored, expected] = JSON.parse(/<title>(.*?)<\/title>/.exec(result.stdout)?.[1] ?? 'null');
		expect(current).toBe('Updated on disk');
		expect(draft).toBe('27');
		expect(restored).toBe(expected);
		expect(restored).not.toBe('27');
		expect(commands).toEqual([
			{ type: 'setField', id: 'Ttl-lb-001', revision: 11, field: 'textColor', value: {kind: 'rgb', r: 0.3, g: 0, b: 0.2345678912345, a: 0.45} },
			{ type: 'setField', id: 'Ttl-lb-001', revision: 12, field: 'text', value: 'New draft' },
			{ type: 'setField', id: 'Ttl-lb-001', revision: 13, field: 'numberOfLines', value: 27 },
		]);
	} finally {
		rmSync(folder, { recursive: true, force: true });
	}
}, 25000);

test.skipIf(!existsSync(chrome))('custom navigation titles and bar button contents are selectable on the simulated bar', async () => {
	const folder = mkdtempSync(join(tmpdir(), 'storyboard-bar-views-'));
	try {
		const fixture = join(folder, 'Title.storyboard');
		const text = readFileSync(join(import.meta.dir, 'fixtures/Main.storyboard'), 'utf8').replace('title="Home" id="Nvi-01-wxy"/>', `title="Home" id="Nvi-01-wxy">
			<label key="titleView" text="Featured" id="Lbl-01-ttl"><rect key="frame" x="0" y="0" width="112" height="24"/></label>
			<barButtonItem key="rightBarButtonItem" title="Done" id="Rgt-01-btn">
				<label key="customView" text="Finish" id="Lbl-02-cst"><rect key="frame" x="0" y="0" width="60" height="24"/></label>
			</barButtonItem>
		</navigationItem><simulatedNavigationBarMetrics key="simulatedTopBarMetrics"/>`);
		writeFileSync(fixture, text);
		const file = await build(fixture, folder, 'light', { pick: 'Hello, Storyboard' });
		appendFileSync(join(folder, 'stub.js'), `
window.addEventListener('load', () => setTimeout(() => {
	const bar = document.querySelector('[data-scene="Hsc-02-def"] .cv-nav');
	const result = ['Lbl-01-ttl','Lbl-02-cst'].map(id => {
		const label = bar?.querySelector('[data-id="' + id + '"]');
		return [label?.textContent, label?.getBoundingClientRect().width > 0 && getComputedStyle(label).pointerEvents !== 'none', label?.dataset.managed];
	});
	document.title = JSON.stringify(result);
}, 600));`);
		const result = spawnSync(chrome, ['--headless=new', '--no-first-run', '--disable-gpu', `--user-data-dir=${folder}/profile`, '--window-size=1280,820', '--virtual-time-budget=1400', '--dump-dom', pathToFileURL(file).href], { encoding: 'utf8', timeout: 20000 });
		expect(result.status).toBe(0);
		expect(JSON.parse(/<title>(.*?)<\/title>/.exec(result.stdout)?.[1] ?? 'null')).toEqual([['Featured', true, 'true'], ['Finish', true, 'true']]);
	} finally {
		rmSync(folder, { recursive: true, force: true });
	}
}, 25000);

test.skipIf(!existsSync(chrome))('the keyboard guide follows the simulated keyboard and system-owned cell content stays protected', async () => {
	const folder = mkdtempSync(join(tmpdir(), 'storyboard-keyboard-'));
	try {
		const doc = join(folder, 'Keyboard.storyboard');
		const base = readFileSync(join(import.meta.dir, 'fixtures/Main.storyboard'), 'utf8');
		writeFileSync(doc, base.replace('<viewController ', '<viewController keyboardType="on" ')
			.replace('<viewLayoutGuide key="safeArea"', '<viewLayoutGuide key="keyboard" id="kb"/><viewLayoutGuide key="safeArea"')
			.replace('secondItem="Saf-01-vwx" secondAttribute="top" constant="16"', 'secondItem="kb" secondAttribute="top" constant="-50"'));
		const file = await build(doc, folder, 'dark', { pick: 'Hello, Storyboard', tab: 'size', constraint: 'Cn1-01-yza' });
		appendFileSync(join(folder, 'stub.js'), `
window.addEventListener('load', () => setTimeout(() => {
	document.querySelector('.equation[data-id="Cn1-01-yza"] .link-summary').click();
	setTimeout(() => {
		const bounds = selector => document.querySelector(selector)?.getBoundingClientRect();
		const guide = document.querySelector('.cv-equation');
		const near = Math.abs(bounds('.cv-keyboard').top - bounds('.cv-v[data-id="Ttl-lb-001"]').top - 50 * bounds('.cv-screen.sel, .cv-scene:has(.cv-v.sel) .cv-screen').width / 393) < 1;
		const expected = [guide?.dataset.second, near];
		const filter = document.getElementById('outline-filter');
		filter.value = 'Content View'; filter.dispatchEvent(new Event('input'));
		setTimeout(() => {
			[...document.querySelectorAll('.row .name')].find(name => name.textContent.includes('Content View')).click();
			const canvas = document.querySelector('.cv-root');
			canvas.dispatchEvent(new KeyboardEvent('keydown', { key: 'Backspace', bubbles: true }));
			document.title = JSON.stringify([...expected, document.querySelector('[aria-label="Edit Object"]').disabled, window.__sent.some(m => m.type === 'deleteObject')]);
		}, 180);
	}, 150);
}, 600));`);
		const result = spawnSync(chrome, ['--headless=new', '--no-first-run', '--disable-gpu', `--user-data-dir=${folder}/profile`, '--window-size=1300,950', '--virtual-time-budget=1600', '--dump-dom', pathToFileURL(file).href], { encoding: 'utf8', timeout: 20000 });
		expect(result.status).toBe(0);
		expect(JSON.parse(/<title>(.*?)<\/title>/.exec(result.stdout)?.[1] ?? 'null')).toEqual(['kb', true, true, false]);
	} finally {
		rmSync(folder, { recursive: true, force: true });
	}
}, 25000);

test.skipIf(!existsSync(chrome))('expanding a constraint exposes its compatible choices and default installation mask', async () => {
	const folder = mkdtempSync(join(tmpdir(), 'storyboard-equation-'));
	try {
		const document = join(folder, 'Equation.storyboard');
		const base = readFileSync(join(import.meta.dir, 'fixtures/Main.storyboard'), 'utf8');
		writeFileSync(document, base.replace('<mask key="constraints"/>', '<mask key="constraints"><exclude reference="Cn1-01-yza"/></mask>'));
		const file = await build(document, folder, 'dark', { pick: 'Hello, Storyboard', tab: 'size', constraint: 'Cn1-01-yza' });
		appendFileSync(join(folder, 'stub.js'), `
window.__SB.links['Ttl-lb-001'].revision = 4;
window.addEventListener('load', () => setTimeout(() => {
	const scope = '.equation[data-id="Cn1-01-yza"] ';
	document.querySelector(scope + '.link-summary').click();
	setTimeout(() => {
		const pick = document.querySelector(scope + '[aria-label="First Attribute"]');
		const installed = document.querySelector(scope + '[aria-label="Installed"]');
		const guide = document.querySelector('.cv-equation');
		const before = [installed.checked, pick.value, [...pick.options].some(o => o.value === 'width'),
			guide?.dataset.first, guide?.dataset.second, guide?.dataset.inactive, guide?.querySelector('text')?.textContent];
		pick.value = 'bottom'; pick.dispatchEvent(new Event('change'));
		installed.click();
		[...document.querySelectorAll(scope + 'button')].find(b => b.textContent === 'Swap Items').click();
		document.title = JSON.stringify([before, window.__sent.filter(m => m.type.startsWith('set'))]);
	}, 150);
}, 600));`);
		const result = spawnSync(chrome, ['--headless=new', '--no-first-run', '--disable-gpu', `--user-data-dir=${folder}/profile`, '--window-size=1300,950', '--virtual-time-budget=1600', '--dump-dom', pathToFileURL(file).href], { encoding: 'utf8', timeout: 20000 });
		expect(result.status).toBe(0);
		const [values, sent] = JSON.parse(/<title>(.*?)<\/title>/.exec(result.stdout)?.[1] ?? 'null');
		expect(values).toEqual([false, 'top', false, 'Ttl-lb-001', 'Saf-01-vwx', 'true', '16']);
		const equation = { revision: 4, id: 'Cn1-01-yza' };
		expect(sent).toEqual([
			{ ...equation, type: 'setConstraint', field: 'firstAttribute', value: 'bottom' },
			{ ...equation, type: 'setVariation', field: 'installed', key: 'default', value: true },
			{ ...equation, type: 'setConstraint', field: 'swapItems', value: true },
		]);
	} finally {
		rmSync(folder, { recursive: true, force: true });
	}
}, 25000);

test.skipIf(!existsSync(chrome))('Control-drag chooses a second view or another scene before committing an edit', async () => {
	const folder = mkdtempSync(join(tmpdir(), 'storyboard-relations-'));
	try {
		const file = await build(join(import.meta.dir, 'fixtures/Main.storyboard'), folder, 'light', { pick: 'Hello, Storyboard' });
		appendFileSync(join(folder, 'stub.js'), `
window.__SB.inspectors['Ttl-lb-001'].revision = 5;
window.addEventListener('load', () => setTimeout(() => {
	const canvas = document.querySelector('.cv-root');
	canvas.setPointerCapture = () => {};
	const center = element => {
		const rect = element.getBoundingClientRect();
		return { clientX: rect.left + rect.width/2, clientY: rect.top + rect.height/2, ctrlKey: true, bubbles: true };
	};
	const source = () => document.querySelector('.cv-v[data-id="Ttl-lb-001"]');
	const drag = dest => {
		source().dispatchEvent(new PointerEvent('pointerdown', center(source())));
		canvas.dispatchEvent(new PointerEvent('pointermove', center(dest)));
		canvas.dispatchEvent(new PointerEvent('pointerup', center(dest)));
	};
	const mutations = () => window.__sent.filter(m => ['addConstraint','addSegue','setFrame'].includes(m.type));
	drag(document.querySelector('.cv-v[data-id="Btn-01-xyz"]'));
	setTimeout(() => {
		const kind = document.getElementById('constraint-new-kind');
		const add = document.querySelector('.constraint-new .primary').getBoundingClientRect();
		const before = [kind?.value, document.activeElement?.id, mutations().length, !!document.querySelector('.cv-lead'),
			add.bottom <= document.getElementById('inspector-panel').getBoundingClientRect().bottom];
		kind.value = 'equal'; kind.dispatchEvent(new Event('change'));
		document.querySelector('.constraint-new .primary').click();
		document.querySelector('[title="Fit all scenes"]').click();
		drag(document.querySelector('[data-scene="Dsc-03-ghi"] .cv-title'));
		setTimeout(() => {
			before.push(document.getElementById('segue-to')?.value, mutations().length);
			[...document.querySelectorAll('button')].find(b => b.textContent === 'Add Segue')?.click();
			document.title = JSON.stringify([before, mutations()]);
		}, 120);
	}, 150);
}, 600));`);
		const result = spawnSync(chrome, ['--headless=new', '--no-first-run', '--disable-gpu', `--user-data-dir=${folder}/profile`, '--window-size=1420,950', '--virtual-time-budget=1700', '--dump-dom', pathToFileURL(file).href], { encoding: 'utf8', timeout: 20000 });
		expect(result.status).toBe(0);
		const [before, sent] = JSON.parse(/<title>(.*?)<\/title>/.exec(result.stdout)?.[1] ?? 'null');
		expect(before).toEqual(['align', 'constraint-new-kind', 0, false, true, 'Det-a1-vc2', 1]);
		expect(sent).toEqual([
			{ type: 'addConstraint', revision: 5, spec: { kind: 'equal', views: ['Ttl-lb-001', 'Btn-01-xyz'], attribute: 'width', constant: 0 } },
			{ type: 'addSegue', revision: 5, from: 'Ttl-lb-001', to: 'Det-a1-vc2', kind: 'show' },
		]);
	} finally {
		rmSync(folder, { recursive: true, force: true });
	}
}, 25000);

test.skipIf(!existsSync(chrome))('editing multiline strings keeps label, state title and XML property line endings', async () => {
	const folder = mkdtempSync(join(tmpdir(), 'storyboard-multiline-'));
	try {
		const doc = join(folder, 'Labels.storyboard');
		const source = readFileSync(join(import.meta.dir, 'fixtures/Main.storyboard'), 'utf8')
			.replace('text="Hello, Storyboard"', 'text="First&#10;Second" numberOfLines="0" userLabel="Hello, Storyboard" customNote="Note&#13;&#10;Two"')
			.replace('title="Button"', 'title="Next&#10;Step"')
			.replace('title="Go"', 'title="Click&#10;Here"');
		writeFileSync(doc, source);
		const file = await build(doc, folder, 'light', { pick: 'Hello, Storyboard' });
		appendFileSync(join(folder, 'stub.js'), `
window.addEventListener('load', () => setTimeout(() => {
	const edit = el => { el.value += '!'; el.dispatchEvent(new Event('change')); };
	edit(document.getElementById('f-text'));
	edit([...document.querySelectorAll('.field')].find(row => /Custom Note/i.test(row.querySelector('label').textContent)).querySelector('input, textarea'));
	const canvas = document.querySelector('.cv-root');
	canvas.setPointerCapture = () => {};
	// WKWebView skips pointerdown after closing a native select.
	document.querySelector('.cv-v[data-id="Btn-01-xyz"]').dispatchEvent(new MouseEvent('mousedown', {bubbles:true}));
	canvas.dispatchEvent(new PointerEvent('pointerup'));
	setTimeout(() => {
		edit(document.getElementById('f-title'));
		edit(document.getElementById('f-configurationTitle'));
		document.title = JSON.stringify(window.__sent.filter(m => m.type === 'setField').map(m => m.value));
	}, 100);
}, 600));`);
		const result = spawnSync(chrome, ['--headless=new', '--no-first-run', '--disable-gpu', `--user-data-dir=${folder}/profile`, '--window-size=1340,890', '--virtual-time-budget=1500', '--dump-dom', pathToFileURL(file).href], { encoding: 'utf8', timeout: 20000 });
		expect(result.status).toBe(0);
		const values = JSON.parse(/<title>(.*?)<\/title>/.exec(result.stdout)?.[1] ?? 'null');
		expect(values).toEqual(['First\nSecond!', 'Note\r\nTwo!', 'Next\nStep!', 'Click\nHere!']);
	} finally {
		rmSync(folder, { recursive: true, force: true });
	}
}, 25000);

test.skipIf(!existsSync(chrome))('the New Segue menu restricts a container slot to unowned scenes and restores presentation targets', async () => {
	const folder = mkdtempSync(join(tmpdir(), 'storyboard-role-'));
	try {
		const fixture = readFileSync(join(import.meta.dir, 'fixtures/Main.storyboard'), 'utf8');
		const document = join(folder, 'Root.storyboard');
		writeFileSync(document, fixture.replace('navigationController id=', 'navigationController userLabel="Books" id=').replace(/<segue .*relationship="rootViewController"[^>]*\/>/, ''));
		const file = await build(document, folder, 'dark', { pick: 'Books', tab: 'connections' });
		appendFileSync(join(folder, 'stub.js'), `
window.addEventListener('load', () => setTimeout(() => {
	const kind = document.getElementById('segue-kind');
	const to = document.getElementById('segue-to');
	const select = value => { kind.value = value; kind.dispatchEvent(new Event('change')); };
	select('rootViewController');
	to.value = 'Det-a1-vc2';
	[...document.querySelectorAll('button')].find(el => el.textContent === 'Add Segue').click();
	const add = [...document.querySelectorAll('button')].find(el => el.textContent === 'Add Segue');
	select('unwind');
	add.click();
	if (document.activeElement?.id !== 'segue-unwind' || !document.querySelector('[role="alert"]:not([hidden])')) return;
	document.getElementById('segue-unwind').value = 'close:';
	add.click();
	const noTarget = !to.getClientRects().length;
	select('custom');
	document.getElementById('segue-class').value = 'Slide';
	document.getElementById('segue-module').value = 'Demo';
	add.click();
	select('presentation');
	const restored = to.getClientRects().length && !document.getElementById('segue-unwind').getClientRects().length && !document.getElementById('segue-class').getClientRects().length;
	document.title = JSON.stringify([to.value, to.options.length, noTarget, restored, ...window.__sent.filter(item => item.type === 'addSegue')]);
}, 500));`);
		const result = spawnSync(chrome, ['--headless=new', '--no-first-run', '--disable-gpu', `--user-data-dir=${folder}/profile`, '--window-size=1090,830', '--virtual-time-budget=1400', '--dump-dom', pathToFileURL(file).href], { encoding: 'utf8', timeout: 20000 });
		expect(result.status).toBe(0);
		expect(JSON.parse(/<title>(.*?)<\/title>/.exec(result.stdout)?.[1] ?? 'null')).toEqual(['Det-a1-vc2', 2, true, true, {
			type: 'addSegue', from: 'Nv1-aB-c2d', to: 'Det-a1-vc2', kind: 'relationship', relationship: 'rootViewController',
		}, {
			type: 'addSegue', from: 'Nv1-aB-c2d', kind: 'unwind', unwindAction: 'close:',
		}, {
			type: 'addSegue', from: 'Nv1-aB-c2d', to: 'Det-a1-vc2', kind: 'custom', customClass: 'Slide', customModule: 'Demo',
		}]);
	} finally {
		rmSync(folder, { recursive: true, force: true });
	}
}, 25000);

test.skipIf(!existsSync(chrome))('margins distinguish physical and logical edges and expose a real reset', async () => {
	const folder = mkdtempSync(join(tmpdir(), 'storyboard-insets-'));
	try {
		const file = await build(join(import.meta.dir, 'fixtures/Main.storyboard'), folder, 'light', { pick: 'Button - Go', tab: 'size' });
		appendFileSync(join(folder, 'stub.js'), `
window.addEventListener('load', () => setTimeout(() => {
	const mode = document.getElementById('f-layoutMargins');
	const row = mode.closest('.field');
	const change = (el, value) => { el.value = value; el.dispatchEvent(new Event('change')); };
	const sides = () => [...row.querySelectorAll('label:not([hidden]) span')].map(el => el.textContent);
	change(mode,'fixed');
	const fixed = sides();
	change(row.querySelector('input[aria-label="Layout Margins Left"]'), '22');
	change(mode,'directional');
	const logical = sides();
	change(mode,'');
	document.title = JSON.stringify([fixed,logical,sides(),row.scrollWidth <= row.clientWidth,window.__sent.filter(m => m.field === 'layoutMargins').map(m => m.value)]);
}, 500));`);
		const result = spawnSync(chrome, ['--headless=new', '--no-first-run', '--disable-gpu', `--user-data-dir=${folder}/profile`, '--window-size=1090,830', '--virtual-time-budget=1400', '--dump-dom', pathToFileURL(file).href], { encoding: 'utf8', timeout: 20000 });
		expect(result.status).toBe(0);
		const fixed = { top: 0, leading: 0, bottom: 0, trailing: 0, mode: 'fixed' };
		expect(JSON.parse(/<title>(.*?)<\/title>/.exec(result.stdout)?.[1] ?? 'null')).toEqual([
			['Top', 'Left', 'Bottom', 'Right'], ['Top', 'Leading', 'Bottom', 'Trailing'], [], true,
			[fixed, { ...fixed, leading: 22 }, { ...fixed, leading: 22, mode: 'directional' }, ''],
		]);
	} finally {
		rmSync(folder, { recursive: true, force: true });
	}
}, 25000);

test.skipIf(!existsSync(chrome))('references use a compact nonresizable scene and specialized button previews reflect label and icon choices', async () => {
	const folder = mkdtempSync(join(tmpdir(), 'storyboard-reference-'));
	try {
		const original = readFileSync(join(import.meta.dir, 'fixtures/Main.storyboard'), 'utf8');
		const file = join(folder, 'References.storyboard');
		const button = (tag: string, attrs: string, id: string) => `<${tag} ${attrs} id="${id}"><rect key="frame" x="20" y="380" width="240" height="44"/></${tag}>`;
		const buttons = button('clLocationButton', 'label="shareMyCurrentLocation" icon="arrowOutline" fontSize="14" cornerRadius="18"', 'Loc-01-abc')
			+ button('pasteControl', 'displayMode="iconOnly" cornerStyle="capsule"', 'Pst-02-abc');
		writeFileSync(file, original.replace('<subviews>', '<subviews>' + buttons).replace('</scenes>', `<scene sceneID="Ref-01-abc"><objects>
			<viewControllerPlaceholder id="Ref-02-def" storyboardName="Shop" referencedIdentifier="Order" bundleIdentifier="org.example.shop" sceneMemberID="viewController"/>
		</objects><point key="canvasLocation" x="760" y="200"/></scene></scenes>`));
		const page = await build(file, folder);
		appendFileSync(join(folder, 'stub.js'), `
window.addEventListener('load', () => setTimeout(() => {
	const controls = [...document.querySelectorAll('.cv-system-button')].map(el => [el.textContent, !!el.querySelector('svg'), el.style.borderRadius]);
	const picker = document.querySelector('[aria-label="Scene"]');
	picker.value = 'Ref-01-abc';
	picker.dispatchEvent(new Event('change'));
	setTimeout(() => {
		const card = document.querySelector('.cv-reference');
		document.title = JSON.stringify([controls, card.textContent, card.offsetWidth, !!card.querySelector('.cv-handle'),
			[...document.querySelectorAll('select[aria-label="Edit Object"] option:enabled')].map(el => el.textContent)]);
	}, 100);
}, 500));`);
		const result = spawnSync(chrome, ['--headless=new', '--no-first-run', '--disable-gpu', `--user-data-dir=${folder}/profile`, '--window-size=1120,830', '--virtual-time-budget=1400', '--dump-dom', pathToFileURL(page).href], { encoding: 'utf8', timeout: 20000 });
		expect(result.status).toBe(0);
		expect(JSON.parse(/<title>(.*?)<\/title>/.exec(result.stdout)?.[1] ?? 'null')).toEqual([
			[['Share My Current Location', true, '18px'], ['', true, '1000px']], 'ShopOrderorg.example.shop', 290, false, ['Arrange', 'Delete'],
		]);
	} finally {
		rmSync(folder, { recursive: true, force: true });
	}
}, 25000);

test.skipIf(!existsSync(chrome))('bar controls switch the active appearance without editing another button state', async () => {
	const folder = mkdtempSync(join(tmpdir(), 'storyboard-bar-'));
	try {
		const bar = { mode: 'Compact Scroll Edge', part: 'Back', state: 'Highlighted' };
		const file = await build(join(import.meta.dir, 'fixtures/Main.storyboard'), folder, 'light', { pick: 'Navigation Bar', tab: 'attributes', bar });
		appendFileSync(join(folder, 'stub.js'), `
window.addEventListener('load', () => setTimeout(() => {
	const picker = document.querySelector('.appearance-picker');
	const state = document.getElementById('appearance-state');
	const pane = document.getElementById('inspector-panel');
	const matches = [...picker.querySelectorAll('select')].map(input => input.value);
	state.value = 'Focused';
	state.dispatchEvent(new Event('change'));
	document.title = JSON.stringify([matches, pane.scrollWidth <= pane.clientWidth, window.__sent.at(-1),
		!!document.getElementById('f-compactScrollEdgeAppearanceBackHighlightedTitleColor'), !!document.getElementById('f-standardAppearanceBlurStyle')]);
}, 500));`);
		const result = spawnSync(chrome, ['--headless=new', '--no-first-run', '--disable-gpu', `--user-data-dir=${folder}/profile`, '--window-size=1030,821', '--virtual-time-budget=1400', '--dump-dom', pathToFileURL(file).href], { encoding: 'utf8', timeout: 20000 });
		expect(result.status).toBe(0);
		expect(JSON.parse(/<title>(.*?)<\/title>/.exec(result.stdout)?.[1] ?? 'null')).toEqual([Object.values(bar), true,
			{ type: 'select', id: 'Nbr-01-xyz', bar: { ...bar, state: 'Focused' } }, true, false]);
	} finally {
		rmSync(folder, { recursive: true, force: true });
	}
}, 25000);

test.skipIf(!existsSync(chrome))('XIB library puts the window at the top level and keeps existing roots separate', async () => {
	const folder = mkdtempSync(join(tmpdir(), 'storyboard-nib-'));
	try {
		const doc = join(folder, 'Views.xib');
		const source = readFileSync(join(import.meta.dir, 'fixtures/Cell.xib'), 'utf8');
		writeFileSync(doc, source.replace('</objects>', `<viewController keyboardType="on" id="vc" userLabel="Account">
			<view key="view" id="profile"><rect key="frame" width="320" height="540"/>
				<subviews><label text="Profile" id="title"><rect key="frame" x="14" y="10" width="100" height="32"/></label></subviews>
			</view></viewController></objects>`));
		const file = await build(doc, folder, 'light', { pick: 'Account' });
		appendFileSync(join(folder, 'stub.js'), `
window.addEventListener('load', () => setTimeout(() => {
	document.querySelector('.add-object').click();
	const tabs = document.querySelectorAll('.library-scope button');
	const nested = tabs[0].getAttribute('aria-selected');
	tabs[1].click();
	const search = document.querySelector('[aria-label="Search Library"]');
	search.value = 'UIWindow';
	search.dispatchEvent(new Event('input'));
	search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
	const screens = [...document.querySelectorAll('.cv-screen')];
	const [a, b] = screens.map(s => s.getBoundingClientRect());
	const shown = screens[1].textContent.includes('Profile') && Boolean(screens[1].querySelector('.cv-keyboard'));
	document.title = JSON.stringify([nested, a.right < b.left, shown, window.__sent.find(m => m.type.startsWith('add'))]);
}, 730));`);
		const result = spawnSync(chrome, ['--headless=new', '--no-first-run', '--disable-gpu', `--user-data-dir=${folder}/profile`, '--window-size=1290,862', '--virtual-time-budget=1600', '--dump-dom', pathToFileURL(file).href], { encoding: 'utf8', timeout: 20000 });
		expect(result.status).toBe(0);
		expect(JSON.parse(/<title>(.*?)<\/title>/.exec(result.stdout)?.[1] ?? 'null')).toEqual(['true', true, true, { type: 'addTopLevel', kind: 'window' }]);
	} finally {
		rmSync(folder, { recursive: true, force: true });
	}
}, 25000);

test.skipIf(!existsSync(chrome))('Design applies an iPad sheet preference and split widths without changing Frames', async () => {
	const folder = mkdtempSync(join(tmpdir(), 'storyboard-sheet-'));
	try {
		const doc = join(folder, 'Sheet.storyboard');
		const source = readFileSync(join(import.meta.dir, 'fixtures/Main.storyboard'), 'utf8');
		writeFileSync(doc, source.replace('id="retina6_12"', 'id="ipad11_0"')
			.replace('<view key="view"', '<modalFormSheetSimulatedSizeMetrics key="simulatedDestinationMetrics"/><value key="contentSizeForViewInPopover" type="size" width="420" height="520"/><view key="view"')
			.replace('<tableView key="view"', '<splitViewDetailSimulatedSizeMetrics key="simulatedDestinationMetrics"/><tableView key="view"')
			.replace('<navigationBar key=', '<splitViewMasterSimulatedSizeMetrics key="simulatedDestinationMetrics"/><navigationBar key='));
		const file = await build(doc, folder, 'light', { pick: 'Hello, Storyboard' });
		appendFileSync(join(folder, 'stub.js'), `
window.addEventListener('load', () => setTimeout(() => {
	const bounds = () => Array.from(document.querySelectorAll('.cv-screen'), s => [s.offsetWidth, s.offsetHeight]);
	const before = bounds();
	const mode = document.querySelector('[aria-label="Drawing"]');
	mode.value = 'frames';
	mode.dispatchEvent(new Event('change'));
	const root = document.querySelector('.cv-root').getBoundingClientRect();
	const sheet = document.querySelectorAll('.cv-screen')[1].getBoundingClientRect();
	document.title = JSON.stringify([before, bounds(), sheet.top >= root.top && sheet.bottom <= root.bottom + 1]);
}, 600));`);
		const result = spawnSync(chrome, ['--headless=new', '--no-first-run', '--disable-gpu', `--user-data-dir=${folder}/profile`, '--window-size=1280,850', '--virtual-time-budget=1600', '--dump-dom', pathToFileURL(file).href], { encoding: 'utf8', timeout: 20000 });
		expect(result.status).toBe(0);
		const [before, after, fits] = JSON.parse(/<title>(.*?)<\/title>/.exec(result.stdout)?.[1] ?? 'null');
		expect(fits).toBe(true);
		expect(before[1]).toEqual([420, 520]);
		expect(before[0][0] + before[2][0]).toBe(834);
		expect(after).toEqual([[834, 1194], [834, 1194], [834, 1194]]);
	} finally {
		rmSync(folder, { recursive: true, force: true });
	}
}, 25000);

test.skipIf(!existsSync(chrome))('a main menu opens as a menu bar and command connections target First Responder', async () => {
	const folder = mkdtempSync(join(tmpdir(), 'storyboard-menu-'));
	try {
		const source = join(folder, 'Menus.storyboard');
		writeFileSync(source, `<document type="com.apple.InterfaceBuilder3.CocoaTouch.Storyboard.XIB" targetRuntime="iOS.CocoaTouch" initialMenu="Root">
			<scenes><scene sceneID="Scene"><objects>
				<menu isSystemItem="YES" title="Root" identifier="com.apple.menu.root" id="Root" sceneMemberID="viewController">
					<children><menu title="Explore" identifier="app.explore" id="Explore"><children>
						<command title="Focus &amp; Read" id="Focus" menuElementState="on"/>
					</children></menu>
					<menu isSystemItem="YES" title="File" identifier="com.apple.menu.file" id="File"/></children>
					<systemMenuChildDeletions><menuDeletion anchor="com.apple.menu.format"/></systemMenuChildDeletions>
				</menu><placeholder placeholderIdentifier="IBFirstResponder" id="First" sceneMemberID="firstResponder"/>
			</objects></scene></scenes></document>`);
		const page = await build(source, folder);
		appendFileSync(join(folder, 'stub.js'), `
window.addEventListener('load', () => setTimeout(() => {
	try {
		const titles = [...document.querySelectorAll('.cv-menu-bar button')].map(button => button.textContent);
		const row = document.querySelector('.cv-menu-popover [data-id="Focus"]');
		document.querySelector('[aria-label="Add Command to File"]').click();
		const add = window.__sent.find(m => m.type === 'addMenuCommand');
		const result = [titles.slice(1).join(' ') === 'Explore Application File Edit View Window Help', add.id === 'Root', add.field === 'menuFile', row.textContent.includes('Focus & Read'),
			!document.getElementById('f-menuFormat').checked, document.getElementById('f-initialMenu').checked];
		row.click();
		setTimeout(() => {
			document.getElementById('tab-connections').click();
			const name = document.getElementById('link-name');
			name.value = 'toggleFocus:';
			name.dispatchEvent(new KeyboardEvent('keydown', {key:'Enter'}));
			const msg = window.__sent.find(m => m.type === 'connect');
			document.title = JSON.stringify([...result, msg.kind, msg.source, msg.controller, msg.existing, msg.name]);
		}, 100);
	} catch(e) {document.title = String(e);}
}, 600));`);
		const result = spawnSync(chrome, ['--headless=new', '--no-first-run', '--disable-gpu', `--user-data-dir=${folder}/profile`, '--window-size=1340,800', '--virtual-time-budget=1200', '--dump-dom', pathToFileURL(page).href], { encoding: 'utf8', timeout: 20000 });
		expect(result.status).toBe(0);
		expect(/<title>(.*?)<\/title>/.exec(result.stdout)?.[1]).toBe(JSON.stringify([true, true, true, true, true, true, 'action', 'Focus', 'First', true, 'toggleFocus:']));
	} finally {
		rmSync(folder, { recursive: true, force: true });
	}
}, 25000);
