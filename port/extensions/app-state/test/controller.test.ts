// The controller with fakes for simctl, the UI and the clock: polling only while visible, live edits, path checks.
import { afterAll, beforeEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const realFs = require('node:fs/promises');
const { Controller } = require('../lib/controller');
const { Poller } = require('../lib/poller');
const plist = require('../lib/plist');

const root = mkdtempSync(join(tmpdir(), 'app-state-controller-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const dataPath = join(root, 'data');
const appData = join(dataPath, 'Containers', 'Data', 'Application', 'D0D0D0D0-0000-0000-0000-000000000000');
const prefs = join(appData, 'Library', 'Preferences', 'dev.example.probe.plist');
const device = { udid: 'U', name: 'iPhone', runtime: 'iOS 26.4', dataPath };
const app = { bundleId: 'dev.example.probe', name: 'Probe', executable: 'Probe', data: appData, groups: [] };

let domain: any;
let calls: any[];
let posted: any[];
let confirms: boolean[];
let errors: string[];
let statCount: number;
let store: Map<string, unknown>;
let xcodeChoice: any;
let trashed: string[];

function make(settings = { intervalMs: 20, rowLimit: 50 }) {
	const fs = { ...realFs, stat: async (path: string) => (statCount++, realFs.stat(path)) };
	return new Controller({
		capture: async () => ({ code: 0, stdout: '', stderr: '' }),
		fs,
		simctl: {
			devices: async () => [device],
			apps: async () => [app, { bundleId: 'dev.example.alpha', name: 'Alpha', executable: 'Alpha', data: join(dataPath, 'x'), groups: [] }],
			defaultsExport: async () => `<plist version="1.0">${plist.toXml(domain)}</plist>`,
			defaultsWrite: async (...args: any[]) => void calls.push(['write', ...args]),
			defaultsDelete: async (...args: any[]) => void calls.push(['delete', ...args]),
			launch: async (...args: any[]) => void calls.push(['launch', ...args]),
		},
		snapshots: { list: async () => [] },
		sqlite: { reset: async () => {}, tables: async () => ({ tables: [], coreData: false }) },
		post: (message: any) => posted.push(message),
		ui: {
			confirm: async () => confirms.shift() ?? false,
			choose: async () => undefined,
			input: async () => undefined,
			error: async (text: string) => void errors.push(text),
			info: async () => {},
			copy: async (text: string) => void calls.push(['copy', text]),
			open: async (path: string) => void calls.push(['open', path]),
			reveal: async (path: string) => void calls.push(['reveal', path]),
			trash: async (path: string) => {
				trashed.push(path);
				if (path.endsWith('stuck.txt')) throw new Error('no trash here');
			},
			realmStudio: async () => undefined,
		},
		xcode: { choice: async () => xcodeChoice },
		state: { get: (key: string) => store.get(key), update: async (key: string, value: unknown) => void store.set(key, value) },
		settings: () => settings,
		scratch: join(root, 'scratch'),
		storageRoot: root,
	});
}

beforeEach(() => {
	rmSync(dataPath, { recursive: true, force: true });
	mkdirSync(join(appData, 'Library', 'Preferences'), { recursive: true });
	mkdirSync(join(appData, 'Documents'), { recursive: true });
	writeFileSync(prefs, 'bplist');
	domain = { t: 'dict', v: [['count', { t: 'integer', v: '1' }], ['config', { t: 'dict', v: [['flag', { t: 'bool', v: false }], ['list', { t: 'array', v: [{ t: 'string', v: 'a' }] }]] }]] };
	calls = [];
	posted = [];
	confirms = [];
	errors = [];
	statCount = 0;
	store = new Map();
	xcodeChoice = undefined;
	trashed = [];
});

test('the app comes from the Xcode extension\u2019s last Run, else its destination and the app named like the scheme', async () => {
	xcodeChoice = { udid: 'U', bundleId: 'dev.example.probe' };
	const controller = make();
	await controller.handle({ type: 'ready' });
	expect(posted[0]).toMatchObject({ type: 'apps', selected: { udid: 'U', bundleId: 'dev.example.probe' }, devices: [{ udid: 'U', name: 'iPhone', runtime: 'iOS 26.4' }] });
	expect(posted[1]).toMatchObject({ type: 'defaults', domain: 'data/dev.example.probe', entries: [{ key: 'count' }, { key: 'config' }], removed: [] });
	expect(store.get('rscode.appState.selected')).toEqual({ udid: 'U', bundleId: 'dev.example.probe' });
	xcodeChoice = { udid: 'U', scheme: 'alpha' };
	store.clear();
	const fresh = make();
	await fresh.loadApps();
	expect(fresh.selection()).toEqual({ udid: 'U', bundleId: 'dev.example.alpha' });
	controller.dispose();
	fresh.dispose();
});

test('polling runs only while the view is visible on the defaults or files tab, and marks what changed', async () => {
	store.set('rscode.appState.selected', { udid: 'U', bundleId: 'dev.example.probe' });
	const controller = make();
	await controller.handle({ type: 'ready' });
	await wait(80);
	expect(statCount).toBe(1);
	controller.setVisible(true);
	domain.v[0][1] = { t: 'integer', v: '2' };
	domain.v.push(['added', { t: 'string', v: 'new' }]);
	utimesSync(prefs, new Date(), new Date(Date.now() + 5000));
	await wait(120);
	const update = posted.filter(message => message.type === 'defaults').at(-1);
	expect(update.entries.map((entry: any) => [entry.key, entry.mark])).toEqual([['count', 'changed'], ['config', undefined], ['added', 'added']]);
	controller.setVisible(false);
	const stopped = statCount;
	await wait(100);
	expect(statCount).toBe(stopped);
	expect(controller.poller.timer).toBeUndefined();
	controller.setVisible(true);
	await controller.setTab('keychain').catch(() => {});
	expect(controller.poller.active).toBe(false);
	controller.dispose();
});

test('a nested edit rewrites its top-level key through defaults; a bad value or key is refused', async () => {
	store.set('rscode.appState.selected', { udid: 'U', bundleId: 'dev.example.probe' });
	const controller = make();
	await controller.handle({ type: 'ready' });
	await controller.handle({ type: 'write', id: 1, domain: 'data/dev.example.probe', path: ['config', 'list', 0], value: { t: 'string', v: 'b <&>' } });
	expect(calls).toEqual([['write', 'U', prefs, 'config', '<dict><key>flag</key><false/><key>list</key><array><string>b &lt;&amp;&gt;</string></array></dict>']]);
	expect(posted.at(-1)).toEqual({ type: 'writeResult', id: 1, ok: true });
	await controller.handle({ type: 'write', id: 2, domain: 'data/dev.example.probe', path: ['count'], value: { t: 'integer', v: 'NaN' } });
	expect(posted.at(-1)).toMatchObject({ type: 'writeResult', id: 2, error: 'value: "NaN" is not an integer' });
	await controller.handle({ type: 'addKey', id: 3, domain: 'data/dev.example.probe', path: ['count'], value: { t: 'integer', v: '3' } });
	expect(posted.at(-1)).toMatchObject({ id: 3, error: 'count already exists' });
	await controller.handle({ type: 'write', id: 4, domain: 'nope', path: ['count'], value: { t: 'integer', v: '3' } });
	expect(posted.at(-1)).toMatchObject({ id: 4, error: 'Unknown key' });
	await controller.handle({ type: 'write', id: 5, domain: 'data/dev.example.probe', path: ['-flag'], value: { t: 'bool', v: true } });
	expect(posted.at(-1)).toMatchObject({ id: 5, error: 'defaults cannot write a key that starts with "-"' });
	await controller.handle({ type: 'deleteKey', id: 6, domain: 'data/dev.example.probe', path: ['config', 'list', 0] });
	expect(calls.at(-1)).toEqual(['write', 'U', prefs, 'config', '<dict><key>flag</key><false/><key>list</key><array></array></dict>']);
	confirms = [false];
	await controller.handle({ type: 'deleteKey', id: 7, domain: 'data/dev.example.probe', path: ['count'] });
	expect(posted.at(-1)).toMatchObject({ id: 7, cancelled: true });
	confirms = [true];
	await controller.handle({ type: 'deleteKey', id: 8, domain: 'data/dev.example.probe', path: ['count'] });
	expect(calls.at(-1)).toEqual(['delete', 'U', prefs, 'count']);
	controller.dispose();
});

test('file actions stay inside the app\u2019s containers; delete goes to the Trash after a confirmation', async () => {
	store.set('rscode.appState.selected', { udid: 'U', bundleId: 'dev.example.probe' });
	const controller = make();
	await controller.handle({ type: 'ready' });
	await controller.handle({ type: 'open', path: '/etc/passwd' });
	await controller.handle({ type: 'reveal', path: join(appData, '..', 'A1') });
	expect(errors).toEqual(['That file is not in the app\u2019s containers', 'That file is not in the app\u2019s containers']);
	await controller.handle({ type: 'open', path: prefs });
	expect(calls).toEqual([['open', prefs]]);
	await controller.handle({ type: 'delete', path: appData });
	expect(errors.at(-1)).toBe('That file is not in the app\u2019s containers');
	writeFileSync(join(appData, 'Documents', 'a.txt'), 'a');
	confirms = [false];
	await controller.handle({ type: 'delete', path: join(appData, 'Documents', 'a.txt') });
	expect(trashed).toEqual([]);
	confirms = [true];
	await controller.handle({ type: 'delete', path: join(appData, 'Documents', 'a.txt') });
	expect(trashed).toEqual([join(appData, 'Documents', 'a.txt')]);
	writeFileSync(join(appData, 'Documents', 'stuck.txt'), 's');
	confirms = [true, true];
	await controller.handle({ type: 'delete', path: join(appData, 'Documents', 'stuck.txt') });
	expect(await realFs.stat(join(appData, 'Documents', 'stuck.txt')).catch(() => 'gone')).toBe('gone');
	await controller.handle({ type: 'delete', path: join(appData, '.com.apple.mobile_container_manager.metadata.plist') });
	expect(errors.at(-1)).toContain('metadata');
	controller.dispose();
});

test('the files tab lists the expanded folders and posts a folder again only when it changed', async () => {
	store.set('rscode.appState.selected', { udid: 'U', bundleId: 'dev.example.probe' });
	const controller = make();
	await controller.handle({ type: 'ready' });
	await controller.handle({ type: 'tab', tab: 'files' });
	const files = posted.find(message => message.type === 'files');
	expect(files.roots.map((root: any) => root.name)).toEqual(['Data']);
	expect(files.listings[appData].entries.map((entry: any) => entry.name)).toEqual(['Documents', 'Library']);
	await controller.handle({ type: 'expand', path: join(appData, 'Documents') });
	await controller.handle({ type: 'expand', path: '/tmp' });
	expect(posted.filter(message => message.type === 'listing').map(message => message.path)).toEqual([join(appData, 'Documents')]);
	posted = [];
	await controller.pollFiles();
	expect(posted).toEqual([]);
	writeFileSync(join(appData, 'Documents', 'new.txt'), 'n');
	await controller.pollFiles();
	// The container's listing changes too: the time of Documents moved.
	expect(posted.map(message => [message.type, message.path, message.listing.entries.map((entry: any) => entry.name)])).toEqual([['listing', appData, ['Documents', 'Library']], ['listing', join(appData, 'Documents'), ['new.txt']]]);
	controller.dispose();
});

test('the poller never runs two ticks at once and holds no timer while inactive', async () => {
	let running = 0;
	let most = 0;
	let ticks = 0;
	const poller = new Poller(async () => {
		running++;
		most = Math.max(most, running);
		ticks++;
		await wait(30);
		running--;
	}, { intervalMs: 5 });
	expect(poller.timer).toBeUndefined();
	poller.setActive(true);
	await wait(120);
	poller.setActive(false);
	expect(most).toBe(1);
	expect(ticks).toBeGreaterThan(1);
	expect(poller.timer).toBeUndefined();
	const after = ticks;
	await wait(60);
	expect(ticks - after).toBeLessThanOrEqual(1);
});
