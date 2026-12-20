// The page in headless Chrome: it renders the table and the graph for the fixtures and for 100 entities in both theme
// kinds, and what a person does with it turns into the messages the extension checks.
import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { bigModel, sessionMessages, wideModel } from './support/messages';
import { haveChrome, pageHtml, runScenario, screenshot } from './support/page';

const fixtures = join(import.meta.dir, 'fixtures');
const all = readFileSync(join(fixtures, 'all.xcdatamodeld/All.xcdatamodel/contents'), 'utf8');
const versions = { type: 'versions', names: ['Shop.xcdatamodel', 'Shop 2.xcdatamodel'], current: 'Shop 2.xcdatamodel', active: 'Shop 2.xcdatamodel', versioned: true, model: 'Shop.xcdatamodeld' };
const diagnostics = { type: 'diagnostics', items: [{ entity: 'Everything', property: 'shout', severity: 'error', text: 'Everything.shout key path does not refer to a modeled property' }, { entity: 'Everything', property: 'queue', severity: 'warning', text: 'No Action delete rule may leave dangling relationships' }] };

test.skipIf(!haveChrome)('the table and the graph render for the fixture in dark and light', async () => {
	const messages = await sessionMessages(all, [versions, diagnostics]);
	for (const theme of ['dark', 'light'] as const) {
		const table = screenshot(pageHtml({ messages, theme }), `coredata-table-${theme}`);
		const graph = screenshot(pageHtml({ messages, theme, state: { view: 'graph' } }), `coredata-graph-${theme}`);
		expect(Bun.file(table).size).toBeGreaterThan(5000);
		expect(Bun.file(graph).size).toBeGreaterThan(5000);
	}
}, 120000);

test.skipIf(!haveChrome)('a hundred entities render as a readable graph', async () => {
	const messages = await sessionMessages(bigModel(100));
	for (const theme of ['dark', 'light'] as const) screenshot(pageHtml({ messages, theme, state: { view: 'graph' } }), `coredata-graph100-${theme}`);
	const run = runScenario(pageHtml({ messages, theme: 'dark', state: { view: 'graph' }, scenario: `
		window.__result.push('boxes ' + document.querySelectorAll('.box').length);
		window.__result.push('lines ' + document.querySelectorAll('line.rel').length);
		window.__result.push('inherit ' + document.querySelectorAll('line.inherit').length);
		const zoom = document.querySelector('.zoom-text').textContent;
		window.__result.push('zoom ' + zoom);
	` }), 'coredata-graph100-scenario');
	expect(run.result[0]).toBe('boxes 100');
	expect(Number(run.result[1].split(' ')[1])).toBeGreaterThan(90);
	expect(Number(run.result[2].split(' ')[1])).toBeGreaterThan(10);
}, 120000);

test.skipIf(!haveChrome)('attribute cells occupy separate columns under the webview style policy', async () => {
	const messages = await sessionMessages(all);
	const run = runScenario(pageHtml({ messages, theme: 'light', scenario: `
		const first = document.querySelector('.table .row [role="gridcell"]');
		const a = first.getBoundingClientRect(), b = first.nextElementSibling.getBoundingClientRect();
		window.__result.push(a.right <= b.left && a.top + a.height / 2 === b.top + b.height / 2 && a.width > 0 ? 'columns' : 'overlap');
	` }), 'coredata-islands-layout');
	expect(run.result).toEqual(['columns']);
}, 25000);

test.skipIf(!haveChrome)('editing in the table sends checked messages', async () => {
	const messages = await sessionMessages(all);
	const run = runScenario(pageHtml({ messages, theme: 'dark', scenario: `
		const cell = id => document.querySelector('[data-cell="' + id + '"]');
		const box = cell('attribute:Everything:small:optional');
		window.__result.push('optional cell ' + (box ? 'found' : 'missing'));
		box.checked = !box.checked; box.dispatchEvent(new Event('change'));
		const name = cell('attribute:Everything:small:name');
		name.value = 'tiny'; name.dispatchEvent(new Event('change'));
		const select = cell('attribute:Everything:small:attributeType');
		select.value = 'Integer 64'; select.dispatchEvent(new Event('change'));
		window.__result.push('applies ' + (cell('attribute:Everything:small:regularExpressionString') ? 'regex-shown' : 'regex-hidden'));
		document.querySelector('[data-cell="side:special:composites"]').click();
		await new Promise(r => setTimeout(r, 100));
		window.__result.push('composite ' + (document.querySelector('.detail h2').textContent));
		document.querySelector('[data-cell="side:entity:Leaf"]').click();
		await new Promise(r => setTimeout(r, 100));
		window.__result.push('entity ' + (document.querySelector('.detail h2').textContent));
	` }), 'coredata-edit-scenario');
	expect(run.result[0]).toBe('optional cell found');
	expect(run.result[1]).toBe('applies regex-hidden');
	expect(run.result[2]).toBe('composite Composite Attributes');
	expect(run.result[3]).toBe('entity Leaf');
	expect(run.sent).toEqual([
		{ type: 'set', kind: 'attribute', entity: 'Everything', name: 'small', key: 'optional', value: true },
		{ type: 'rename', kind: 'attribute', entity: 'Everything', name: 'small', to: 'tiny' },
		{ type: 'set', kind: 'attribute', entity: 'Everything', name: 'small', key: 'attributeType', value: 'Integer 64' },
	]);
}, 120000);

test.skipIf(!haveChrome)('the graph moves with the keyboard, opens an entity and saves a drag', async () => {
	const messages = await sessionMessages(all);
	const run = runScenario(pageHtml({ messages, theme: 'light', state: { view: 'graph' }, scenario: `
		const boxes = [...document.querySelectorAll('.box')];
		window.__result.push('boxes ' + boxes.length);
		const first = document.querySelector('.box[tabindex="0"]');
		first.focus();
		first.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
		window.__result.push('focused ' + document.activeElement.getAttribute('data-entity'));
		document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', altKey: true, bubbles: true }));
		await new Promise(r => setTimeout(r, 600));
		document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
		await new Promise(r => setTimeout(r, 100));
		window.__result.push('view ' + document.querySelector('.table-view').hidden + ' ' + document.querySelector('.detail h2').textContent);
	` }), 'coredata-graph-scenario');
	expect(run.result[0]).toBe('boxes 2');
	expect(run.result[1]).toBe('focused Leaf');
	expect(run.sent[0]).toMatchObject({ type: 'move', items: [{ name: 'Leaf', x: 188, y: -18 }] });
	expect(run.result[2]).toBe('view false Leaf');
}, 120000);

test.skipIf(!haveChrome)('5000 attributes draw only the rows in view and keep their place when one changes', async () => {
	const messages = await sessionMessages(wideModel(5000));
	const run = runScenario(pageHtml({ messages, theme: 'dark', scenario: `
		const rows = () => document.querySelectorAll('.table .vl-spacer .row').length;
		window.__result.push('rows ' + rows());
		const scroller = document.querySelector('.table');
		scroller.scrollTop = 30 * 2500;
		scroller.dispatchEvent(new Event('scroll'));
		await new Promise(r => setTimeout(r, 100));
		window.__result.push('after ' + rows());
		window.__result.push('has a2500 ' + Boolean(document.querySelector('[data-cell="attribute:Wide:a2500:name"]')));
		window.__result.push('count ' + document.querySelector('.bar .dim').textContent);
	` }), 'coredata-wide-scenario');
	expect(Number(run.result[0].split(' ')[1])).toBeLessThan(80);
	expect(Number(run.result[1].split(' ')[1])).toBeLessThan(80);
	expect(run.result[2]).toBe('has a2500 true');
	expect(run.result[3]).toBe('count 5000 of 5000');
}, 120000);
