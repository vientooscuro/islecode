import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const chrome = process.env.CHROME ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

function runPage(scenario: string) {
	const folder = mkdtempSync(join(tmpdir(), 'target-settings-'));
	try {
		const script = readFileSync(join(import.meta.dir, '../webview/target-settings.js'), 'utf8');
		const html = join(folder, 'index.html');
		writeFileSync(html, `<!doctype html><div id="app"></div>
<script>
const sent = [];
const acquireVsCodeApi = () => ({ postMessage: message => sent.push(message) });
${script}
${scenario}
</script>`);
		const result = spawnSync(chrome, ['--headless=new', '--no-first-run', '--disable-gpu', `--user-data-dir=${folder}/profile`, '--dump-dom', pathToFileURL(html).href], { encoding: 'utf8', timeout: 20000 });
		expect(result.status).toBe(0);
		return JSON.parse(/<body>([^<]+)<\/body>/.exec(result.stdout)?.[1] ?? 'null');
	} finally {
		rmSync(folder, { recursive: true, force: true });
	}
}

test.skipIf(!existsSync(chrome))('General and Capabilities render editable fields and retain existing values', () => {
	expect(runPage(`
window.dispatchEvent(new MessageEvent('message', { data: { type: 'state', state: {
	target: { name: 'App', productType: 'Application' }, configurations: ['Debug'], teams: ['FIRST'],
	fields: [{ id: 'team', label: 'Team', value: 'FIRST', sources: {} }],
	capabilityFiles: {}, capabilities: [{ id: 'groups', label: 'App Groups', enabled: true, values: ['group.example'] }]
} } }));
const team = document.querySelector('input[list="teams"]');
const initial = [team?.value, team?.list?.options[0]?.value];
if (team) { team.value = 'SECOND'; team.dispatchEvent(new Event('change')); }
document.querySelector('#tab-capabilities').click();
const text = document.querySelector('textarea');
document.querySelector('.cap-values button')?.click();
document.body.textContent = JSON.stringify([...initial, text?.value, sent.slice(1)]);
`)).toEqual([
		'FIRST', 'FIRST', 'group.example', [
			{ type: 'setField', id: 'team', value: 'SECOND' },
			{ type: 'setCapability', id: 'groups', enabled: true, values: ['group.example'] },
		],
	]);
}, 25000);

test.skipIf(!existsSync(chrome))('Info edits dictionary entries inside arrays using their typed paths and displayed revision', () => {
	expect(runPage(`
const state = {
	target: { name: 'App', productType: 'Application' }, configurations: ['Debug'], fields: [],
	info: { mode: 'file', file: 'Info.plist', revision: 12, rows: [
		{ key: 'Links', kind: 'array', editable: true, children: [
			{ key: 0, kind: 'dict', editable: true, children: [
				{ key: 'Enabled', kind: 'bool', editable: true, value: 'false' },
				{ key: 'Stamp', kind: 'date', editable: false, value: '2025-01-01' },
			] }
		] }
	] }
};
window.dispatchEvent(new MessageEvent('message', { data: { type: 'state', state } }));
document.querySelector('#tab-info').click();
const click = label => document.querySelector('[aria-label="' + label + '"]')?.click();
click('Expand Links');
click('Expand Links / 0');
const input = document.querySelector('[aria-label="Value of Links / 0 / Enabled"]');
if (input) { input.value = 'true'; input.dispatchEvent(new Event('change')); }
click('Remove Links / 0 / Stamp');
click('Add to Links');
const type = document.querySelector('[aria-label="New item type"]');
if (type) { type.value = 'dict'; type.dispatchEvent(new Event('change')); }
click('Insert Item');
click('Remove Links / 0 / Enabled');
document.body.textContent = JSON.stringify(sent.slice(1));
`)).toEqual([
		{ type: 'setInfoValue', path: ['Links', 0, 'Enabled'], revision: 12, kind: 'bool', value: 'true', add: false },
		{ type: 'setInfoValue', path: ['Links', 1], revision: 12, kind: 'dict', value: '', add: true },
		{ type: 'removeInfoValue', path: ['Links', 0, 'Enabled'], revision: 12 },
	]);
}, 25000);
