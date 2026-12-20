import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const chrome = process.env.CHROME ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

test.skipIf(!existsSync(chrome))('General and Capabilities render editable fields and retain existing values', () => {
	const folder = mkdtempSync(join(tmpdir(), 'target-settings-'));
	try {
		const script = readFileSync(join(import.meta.dir, '../webview/target-settings.js'), 'utf8');
		const html = join(folder, 'index.html');
		writeFileSync(html, `<!doctype html><div id="app"></div>
<script>
const sent = [];
const acquireVsCodeApi = () => ({ postMessage: message => sent.push(message) });
${script}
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
</script>`);
		const result = spawnSync(chrome, ['--headless=new', '--no-first-run', '--disable-gpu', `--user-data-dir=${folder}/profile`, '--dump-dom', pathToFileURL(html).href], { encoding: 'utf8', timeout: 20000 });
		expect(result.status).toBe(0);
		expect(JSON.parse(/<body>([^<]+)<\/body>/.exec(result.stdout)?.[1] ?? 'null')).toEqual([
			'FIRST', 'FIRST', 'group.example', [
				{ type: 'setField', id: 'team', value: 'SECOND' },
				{ type: 'setCapability', id: 'groups', enabled: true, values: ['group.example'] },
			],
		]);
	} finally {
		rmSync(folder, { recursive: true, force: true });
	}
}, 25000);
