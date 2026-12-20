// The real page with its nonce scripts in an isolated headless browser, fed the messages the host sends.
import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const { page } = require('../lib/page');
const chrome = process.env.CHROME ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

function check(scenario: string) {
	const root = mkdtempSync(join(tmpdir(), 'app-state-page-'));
	try {
		const nonce = 'testAppStatePage';
		const uri = (file: string) => pathToFileURL(join(import.meta.dir, '../webview', file)).href;
		const html = page({ nonce, cspSource: 'file:', coreUri: uri('core.js'), scriptUri: uri('app-state.js'), styleUri: uri('app-state.css') });
		const setup = `<script nonce="${nonce}">
			const sent = [];
			const acquireVsCodeApi = () => ({ postMessage: m => sent.push(m) });
			document.body.className = 'vscode-dark';
			// Headless Chrome without a display draws no frames, so animation frames run as tasks.
			window.requestAnimationFrame = callback => setTimeout(() => callback(performance.now()), 0);
		</script>`;
		const run = `<script nonce="${nonce}">
			const message = data => window.dispatchEvent(new MessageEvent('message', { data }));
			const frame = () => new Promise(resolve => setTimeout(() => requestAnimationFrame(() => requestAnimationFrame(resolve)), 0));
			const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
			const app = document.querySelector('#app');
			const $ = selector => app.querySelector(selector);
			const click = selector => $(selector).click();
			const rows = list => [...app.querySelectorAll(list + ' .vrow:not([hidden])')].sort((a, b) => Number(a.dataset.index) - Number(b.dataset.index));
			const type = (selector, text) => { const node = $(selector); node.value = text; node.dispatchEvent(new Event('input')); };
			const results = {};
			(async () => {
				try { ${scenario} } catch (error) { results.error = String(error.stack || error); }
				document.body.textContent = JSON.stringify(results);
				document.title = 'done';
			})();
		</script>`;
		writeFileSync(join(root, 'index.html'), html.replace('<script nonce=', setup + '<script nonce=').replace('</body>', run + '</body>'));
		const result = spawnSync(chrome, ['--headless=new', '--disable-background-networking', '--no-first-run', '--disable-gpu', '--allow-file-access-from-files', `--user-data-dir=${root}/profile`, '--window-size=1200,700', '--virtual-time-budget=10000', '--dump-dom', pathToFileURL(join(root, 'index.html')).href], { encoding: 'utf8', timeout: 30000 });
		expect(result.status).toBe(0);
		const body = /<body[^>]*>([^<]+)<\/body>/.exec(result.stdout)?.[1] ?? 'null';
		const entities: Record<string, string> = { '&lt;': '<', '&gt;': '>', '&quot;': '"', '&nbsp;': '\u00a0', '&amp;': '&' };
		const parsed = JSON.parse(body.replace(/&(?:lt|gt|quot|nbsp|amp);/g, entity => entities[entity]));
		expect(parsed?.error).toBeUndefined();
		return parsed;
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

const apps = `message({ type: 'apps', devices: [{ udid: 'U', name: 'iPhone 16 Pro', runtime: 'iOS 26.4' }], apps: [{ bundleId: 'dev.example.probe', name: 'Probe' }], selected: { udid: 'U', bundleId: 'dev.example.probe' }, tab: 'defaults' });`;
const defaults = `message({ type: 'defaults', domain: 'data/dev.example.probe', path: '/c/Library/Preferences/dev.example.probe.plist',
	domains: [{ id: 'data/dev.example.probe', label: 'dev.example.probe' }, { id: 'group:group.x/group.x', label: 'group.x \u203a group.x' }],
	removed: ['gone'],
	entries: [
		...Array.from({ length: 300 }, (_, index) => ({ key: 'key' + String(index).padStart(3, '0'), value: { t: 'integer', v: String(index) } })),
		{ key: 'config', mark: 'changed', value: { t: 'dict', v: [['when', { t: 'date', v: '2026-01-01T00:00:00Z' }], ['flag', { t: 'bool', v: false }]] } },
		{ key: '<img src=x onerror="window.hacked=1">', value: { t: 'string', v: '<b>bold</b>' } },
	] });`;

test.skipIf(!existsSync(chrome))('UserDefaults: 302 keys draw only the rows in view, sort, filter, expand a dictionary and show markup as text', () => {
	const results = check(`
		${apps}
		${defaults}
		await frame();
		results.ready = sent[0];
		results.drawn = rows('.defaults-list').length;
		results.status = $('.pane-defaults .status').textContent;
		results.first = rows('.defaults-list')[0].querySelector('.name').textContent;
		results.domains = [...$('.domain').options].map(option => option.textContent);
		click('.pane-defaults .th.col-key');
		await frame();
		results.desc = rows('.defaults-list')[0].querySelector('.name').textContent;
		type('.pane-defaults .search', 'config');
		await sleep(200);
		await frame();
		results.filtered = rows('.defaults-list').map(row => row.querySelector('.name').textContent);
		results.changed = rows('.defaults-list')[0].classList.contains('changed');
		rows('.defaults-list')[0].querySelector('.twisty').click();
		await frame();
		results.expanded = rows('.defaults-list').map(row => [row.querySelector('.name').textContent, row.querySelector('.col-type').textContent, row.querySelector('.col-value').textContent]);
		type('.pane-defaults .search', 'onerror');
		await sleep(200);
		await frame();
		results.markup = rows('.defaults-list')[0].querySelector('.name').textContent;
		results.value = rows('.defaults-list')[0].querySelector('.col-value').textContent;
		results.images = app.querySelectorAll('img, b').length;
		results.hacked = window.hacked === 1;
	`);
	expect(results.ready).toEqual({ type: 'ready' });
	expect(results.drawn).toBeLessThan(80);
	expect(results.status).toBe('302 Keys \u00b7 1 Changed \u00b7 Removed: gone');
	expect(results.first).toBe('<img src=x onerror="window.hacked=1">');
	expect(results.domains).toEqual(['dev.example.probe', 'group.x \u203a group.x']);
	expect(results.desc).toBe('key299');
	expect(results.filtered).toEqual(['config']);
	expect(results.changed).toBe(true);
	expect(results.expanded).toEqual([['config', 'Dictionary', '2 keys'], ['when', 'Date', '2026-01-01T00:00:00Z'], ['flag', 'Boolean', 'false']]);
	expect(results.markup).toBe('<img src=x onerror="window.hacked=1">');
	expect(results.value).toBe('<b>bold</b>');
	expect(results.images).toBe(0);
	expect(results.hacked).toBe(false);
});

test.skipIf(!existsSync(chrome))('UserDefaults: the editor checks a value by its type, writes typed values, edits a dictionary as JSON and copies JSON', () => {
	const results = check(`
		${apps}
		${defaults}
		await frame();
		type('.pane-defaults .search', 'key007');
		await sleep(200);
		await frame();
		rows('.defaults-list')[0].click();
		await frame();
		results.field = $('.editor .value').value;
		type('.editor .value', '1.5');
		results.fieldError = $('.editor .field-error').textContent;
		results.disabled = $('[data-action="save-value"]').disabled;
		type('.editor .value', '-9223372036854775808');
		click('[data-action="save-value"]');
		results.write = sent.at(-1);
		click('[data-action="copy-value"]');
		results.copy = sent.at(-1);
		type('.pane-defaults .search', 'config');
		await sleep(200);
		await frame();
		rows('.defaults-list')[0].click();
		await frame();
		results.json = JSON.parse($('.editor .value').value);
		type('.editor .value', '{"when": {"$date": "2027-05-06T07:08:09Z"}, "flag": true, "list": [1, 2.5]');
		results.jsonError = $('.editor .field-error').textContent;
		type('.editor .value', '{"when": {"$date": "2027-05-06T07:08:09Z"}, "flag": true, "list": [1, 2.5]}');
		click('[data-action="save-value"]');
		results.writeDict = sent.at(-1);
		click('[data-action="copy-domain"]');
		results.copyDomain = JSON.parse(sent.at(-1).text);
		click('[data-action="add-key"]');
		$('.new-key').value = 'fresh';
		$('.new-type').value = 'data';
		$('.new-value').value = 'zz';
		click('[data-action="add-confirm"]');
		results.addError = $('.add-key .field-error').textContent;
		$('.new-value').value = 'DEAD beef';
		click('[data-action="add-confirm"]');
		results.add = sent.at(-1);
		click('[data-action="delete-value"]');
		results.remove = sent.at(-1);
	`);
	expect(results.field).toBe('7');
	expect(results.fieldError).toBe('"1.5" is not an integer');
	expect(results.disabled).toBe(true);
	expect(results.write).toEqual({ type: 'write', id: 1, domain: 'data/dev.example.probe', path: ['key007'], value: { t: 'integer', v: '-9223372036854775808' } });
	expect(results.copy).toEqual({ type: 'copy', text: '7' });
	expect(results.json).toEqual({ when: { $date: '2026-01-01T00:00:00Z' }, flag: false });
	expect(results.jsonError).toStartWith('Not valid JSON');
	expect(results.writeDict).toEqual({ type: 'write', id: 2, domain: 'data/dev.example.probe', path: ['config'], value: { t: 'dict', v: [['when', { t: 'date', v: '2027-05-06T07:08:09Z' }], ['flag', { t: 'bool', v: true }], ['list', { t: 'array', v: [{ t: 'integer', v: '1' }, { t: 'real', v: 2.5 }] }]] } });
	expect(results.copyDomain.config).toEqual({ when: '2026-01-01T00:00:00Z', flag: false });
	expect(results.copyDomain.key299).toBe(299);
	expect(results.addError).toBe('Data is hexadecimal bytes, such as deadbeef');
	expect(results.add).toEqual({ type: 'addKey', id: 3, domain: 'data/dev.example.probe', path: ['fresh'], value: { t: 'data', v: '3q2+7w==' } });
	expect(results.remove).toEqual({ type: 'deleteKey', id: 4, domain: 'data/dev.example.probe', path: ['config'] });
});

test.skipIf(!existsSync(chrome))('Keychain: items with hashed and matched names, the notes, the filter and Match Names', () => {
	const results = check(`
		${apps}
		click('[data-tab="keychain"]');
		results.tab = sent.at(-1);
		message({ type: 'keychain', status: 'ok', encrypted: true, note: 'Encrypted note.', readOnly: 'Read-only note.', groups: ['TEAM.dev.example.probe'], names: ['AppStateFixture'], items: [
			{ id: 'genp:1', kind: 'Generic Password', accessGroup: 'TEAM.dev.example.probe', service: { hash: 'AB'.repeat(20), text: 'AppStateFixture', matched: true }, account: { hash: 'CD'.repeat(20) }, created: Date.UTC(2026, 0, 2), modified: Date.UTC(2026, 0, 3), protection: 'When Unlocked', size: 120, encrypted: true },
			{ id: 'inet:1', kind: 'Internet Password', accessGroup: 'group.x', service: { text: 'example.test' }, account: { text: '' }, created: Date.UTC(2026, 0, 1), protection: 'Always', size: 80, encrypted: false },
		] });
		await frame();
		results.notes = [...app.querySelectorAll('.pane-keychain .note')].map(note => note.textContent);
		results.status = $('.pane-keychain .status').textContent;
		results.cells = rows('.keychain-list').map(row => [...row.querySelectorAll('.cell')].slice(0, 3).map(cell => cell.textContent));
		results.hashed = rows('.keychain-list')[0].querySelector('.col-account').classList.contains('hashed');
		results.names = $('.names').value;
		type('.pane-keychain .search', 'test');
		await frame();
		results.filtered = $('.pane-keychain .status').textContent;
		$('.names').value = 'one, two ,, three';
		click('[data-action="match-names"]');
		results.match = sent.at(-1);
		message({ type: 'keychain', status: 'unreadable', message: 'Not readable here.' });
		await frame();
		results.unreadable = $('.pane-keychain .note').textContent;
	`);
	expect(results.tab).toEqual({ type: 'tab', tab: 'keychain' });
	expect(results.notes).toEqual(['Encrypted note.', 'Read-only note.', 'Access groups: TEAM.dev.example.probe']);
	expect(results.status).toBe('2 of 2 Items');
	expect(results.cells).toEqual([['Generic Password', 'AppStateFixture', 'SHA-1 CDCDCDCDCDCD\u2026'], ['Internet Password', 'example.test', '(empty)']]);
	expect(results.hashed).toBe(true);
	expect(results.names).toBe('AppStateFixture');
	expect(results.filtered).toBe('1 of 2 Items');
	expect(results.match).toEqual({ type: 'keychainNames', names: ['one', 'two', 'three'] });
	expect(results.unreadable).toBe('Not readable here.');
});

test.skipIf(!existsSync(chrome))('Files: the tree expands on request, a store opens in the table browser, rows page and filter', () => {
	const results = check(`
		${apps}
		click('[data-tab="files"]');
		message({ type: 'files', roots: [{ kind: 'dir', name: 'Data', path: '/c', root: true, detail: 'Data container' }], expanded: ['/c'], realmStudio: false, listings: { '/c': { truncated: 0, entries: [
			{ kind: 'dir', name: 'Documents', path: '/c/Documents', size: 2048, mtime: 0 },
			{ kind: 'file', name: 'store.sqlite', path: '/c/store.sqlite', size: 4096, mtime: 0, store: true },
			{ kind: 'file', name: 'default.realm', path: '/c/default.realm', size: 10, mtime: 0, realm: true },
		] } } });
		await frame();
		results.tree = rows('.file-list').map(row => row.querySelector('.name').textContent);
		rows('.file-list')[1].querySelector('.twisty').click();
		results.expand = sent.at(-1);
		await frame();
		results.loading = rows('.file-list').map(row => row.querySelector('.name').textContent);
		message({ type: 'listing', path: '/c/Documents', listing: { truncated: 0, entries: [{ kind: 'file', name: 'notes.txt', path: '/c/Documents/notes.txt', size: 5, mtime: 0 }] } });
		await frame();
		results.listed = rows('.file-list').map(row => row.querySelector('.name').textContent);
		rows('.file-list').find(row => row.textContent.includes('default.realm')).click();
		await frame();
		results.realmActions = [...app.querySelectorAll('.file-actions button')].map(node => node.textContent);
		rows('.file-list').find(row => row.textContent.includes('store.sqlite')).click();
		await frame();
		results.storeActions = [...app.querySelectorAll('.file-actions button')].map(node => node.textContent);
		click('[data-action="file-browse"]');
		results.browse = sent.at(-1);
		message({ type: 'store', path: '/c/store.sqlite', coreData: true, tables: [{ name: 'ZITEM', type: 'table', count: 450 }, { name: 'names', type: 'view' }] });
		await frame();
		results.tables = [...app.querySelectorAll('.table-item')].map(node => node.textContent);
		results.title = $('.store-title').textContent;
		click('.table-item[data-table="ZITEM"]');
		results.rows = sent.at(-1);
		message({ type: 'storeRows', path: '/c/store.sqlite', table: 'ZITEM', offset: 0, limit: 200, count: 450, columns: [{ name: 'Z_PK' }, { name: 'ZNAME' }], rows: [{ Z_PK: 1, ZNAME: '<i>x</i>' }, { Z_PK: 2, ZNAME: null }] });
		await frame();
		results.grid = [...app.querySelectorAll('.grid tr')].map(tr => [...tr.children].map(cell => cell.textContent));
		results.gridStatus = $('.grid-pane .status').textContent;
		click('[data-action="page-next"]');
		results.next = sent.at(-1);
		type('.grid-pane .search', "it's");
		await sleep(400);
		results.filter = sent.at(-1);
		$('.grid th').click();
		results.order = sent.at(-1);
	`);
	expect(results.tree).toEqual(['Data', 'Documents', 'store.sqlite', 'default.realm']);
	expect(results.expand).toEqual({ type: 'expand', path: '/c/Documents' });
	expect(results.loading).toEqual(['Data', 'Documents', 'Loading\u2026', 'store.sqlite', 'default.realm']);
	expect(results.listed).toEqual(['Data', 'Documents', 'notes.txt', 'store.sqlite', 'default.realm']);
	expect(results.realmActions).toEqual(['Open', 'Reveal in Finder', 'Copy Path', 'Move to Trash...']);
	expect(results.storeActions).toEqual(['Open', 'Browse Tables', 'Reveal in Finder', 'Copy Path', 'Move to Trash...']);
	expect(results.browse).toEqual({ type: 'openStore', path: '/c/store.sqlite' });
	expect(results.tables).toEqual(['ZITEM450', 'namesview']);
	expect(results.title).toBe('store.sqlite (Core Data)');
	expect(results.rows).toEqual({ type: 'storeRows', path: '/c/store.sqlite', table: 'ZITEM', filter: '', column: '', offset: 0, orderBy: undefined, direction: 1 });
	expect(results.grid).toEqual([['Z_PK', 'ZNAME'], ['1', '<i>x</i>'], ['2', 'NULL']]);
	expect(results.gridStatus).toBe('1\u20132 of 450 Rows');
	expect(results.next).toMatchObject({ type: 'storeRows', offset: 200 });
	expect(results.filter).toMatchObject({ type: 'storeRows', filter: "it's", offset: 0 });
	expect(results.order).toMatchObject({ type: 'storeRows', orderBy: 'Z_PK', direction: 1 });
});

test.skipIf(!existsSync(chrome))('Snapshots: the list and its actions; without an app the tabs stay hidden', () => {
	const results = check(`
		message({ type: 'apps', devices: [], apps: [] });
		await frame();
		results.empty = $('.empty').textContent;
		results.hidden = [...app.querySelectorAll('.pane')].every(pane => pane.hidden);
		${apps}
		click('[data-tab="snapshots"]');
		message({ type: 'snapshots', list: [{ id: '2026-12-20T10-00-00-000Z', name: 'Onboarding done', created: '2026-12-20T10:00:00.000Z', size: 1536, device: { name: 'iPhone 16 Pro', runtime: 'iOS 26.4' } }] });
		await frame();
		results.row = [...app.querySelectorAll('.snapshot > *')].map(node => node.textContent).filter((text, index) => index !== 1);
		click('[data-action="snapshot-restore"]');
		results.restore = sent.at(-1);
		click('[data-action="snapshot-save"]');
		results.save = sent.at(-1);
		click('[data-action="reset-app"]');
		results.reset = sent.at(-1);
		message({ type: 'snapshots', list: [] });
		results.none = $('.snapshots').textContent;
	`);
	expect(results.empty).toBe('No simulator is booted. Boot one, then Refresh.');
	expect(results.hidden).toBe(true);
	expect(results.row).toEqual(['Onboarding done', 'iPhone 16 Pro (iOS 26.4)', '1.5 KB', 'Restore...', 'Delete...']);
	expect(results.restore).toEqual({ type: 'restoreSnapshot', id: '2026-12-20T10-00-00-000Z' });
	expect(results.save).toEqual({ type: 'saveSnapshot' });
	expect(results.reset).toEqual({ type: 'resetApp' });
	expect(results.none).toStartWith('No snapshots of this app yet.');
});
