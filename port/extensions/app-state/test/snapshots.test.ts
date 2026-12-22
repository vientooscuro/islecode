// QA snapshots on a device data folder made here: what is copied, put back and emptied, and what never is.
import { afterAll, beforeEach, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const fs = require('node:fs/promises');
const snapshots = require('../lib/snapshots');
const { capture } = require('../lib/exec');
const { METADATA } = require('../lib/files');

const root = mkdtempSync(join(tmpdir(), 'app-state-snapshots-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const dataPath = join(root, 'device', 'data');
const appData = join(dataPath, 'Containers', 'Data', 'Application', 'D0D0D0D0-0000-0000-0000-000000000000');
const group = join(dataPath, 'Containers', 'Shared', 'AppGroup', 'E0E0E0E0-0000-0000-0000-000000000000');
const other = join(dataPath, 'Containers', 'Data', 'Application', 'A1A1A1A1-0000-0000-0000-000000000000');
const app = { bundleId: 'dev.example.probe', name: 'Probe', data: appData, groups: [{ id: 'group.dev.example.shared', path: group }] };
const device = { udid: 'U', name: 'iPhone', runtime: 'iOS 26.4', dataPath };
const storage = join(root, 'storage');
let calls: string[][];
const simctl = {
	terminate: async (...args: string[]) => (calls.push(['terminate', ...args]), true),
	defaultsDelete: async (...args: string[]) => void calls.push(['delete', ...args]),
	defaultsImport: async (...args: string[]) => void calls.push(['import', ...args]),
	defaultsExport: async (udid: string, plist: string, file: string) => {
		calls.push(['export', udid, plist, file]);
		writeFileSync(file, 'exported by cfprefsd');
	},
};
const write = (file: string, text: string) => {
	mkdirSync(join(file, '..'), { recursive: true });
	writeFileSync(file, text);
};

beforeEach(() => {
	rmSync(join(root, 'device'), { recursive: true, force: true });
	write(join(appData, METADATA), 'container manager');
	write(join(appData, 'Documents', 'notes.txt'), 'first');
	write(join(appData, 'Library', 'Preferences', 'dev.example.probe.plist'), 'file on disk');
	mkdirSync(join(appData, 'Library', 'Caches'), { recursive: true });
	mkdirSync(join(appData, 'tmp'), { recursive: true });
	write(join(group, METADATA), 'group manager');
	write(join(group, 'shared.txt'), 'shared');
	write(join(other, 'Documents', 'other.txt'), 'another app');
	calls = [];
});

test.skipIf(process.platform !== 'darwin')('a snapshot copies the containers, takes the preferences from cfprefsd and leaves the metadata out', async () => {
	const store = new snapshots.Snapshots({ capture, fs, simctl, storage });
	const meta = await store.save({ app, device, name: 'Onboarding done', size: 123, now: new Date('2026-12-20T10:00:00Z') });
	expect(meta).toMatchObject({ id: '2026-12-20T10-00-00-000Z', bundleId: 'dev.example.probe', name: 'Onboarding done', size: 123, device: { udid: 'U', name: 'iPhone', runtime: 'iOS 26.4' } });
	expect(meta.items).toEqual([{ kind: 'data', folder: 'data' }, { kind: 'group', id: 'group.dev.example.shared', folder: 'groups/group.dev.example.shared' }]);
	const dir = join(storage, 'snapshots', 'dev.example.probe', meta.id);
	expect(readFileSync(join(dir, 'data', 'Documents', 'notes.txt'), 'utf8')).toBe('first');
	expect(readFileSync(join(dir, 'data', 'Library', 'Preferences', 'dev.example.probe.plist'), 'utf8')).toBe('exported by cfprefsd');
	expect(existsSync(join(dir, 'data', METADATA))).toBe(false);
	expect(readFileSync(join(dir, 'groups', 'group.dev.example.shared', 'shared.txt'), 'utf8')).toBe('shared');
	expect(calls).toEqual([['export', 'U', join(appData, 'Library', 'Preferences', 'dev.example.probe.plist'), join(dir, 'data', 'Library', 'Preferences', 'dev.example.probe.plist')]]);
	expect((await store.list('dev.example.probe')).map((item: any) => item.id)).toEqual([meta.id]);
	expect(await store.list('dev.example.other')).toEqual([]);
});

test.skipIf(process.platform !== 'darwin')('restore quits the app, drops cfprefsd\u2019s copy, replaces the containers and imports the preferences', async () => {
	const store = new snapshots.Snapshots({ capture, fs, simctl, storage });
	const meta = await store.save({ app, device, size: 1, now: new Date('2026-12-20T11:00:00Z') });
	write(join(appData, 'Documents', 'notes.txt'), 'changed');
	write(join(appData, 'Documents', 'added.txt'), 'new');
	write(join(appData, 'Library', 'Preferences', 'suite.plist'), 'a suite made later');
	calls = [];
	const result = await store.restore({ app, device, id: meta.id });
	expect(result).toEqual({ skipped: [] });
	expect(readFileSync(join(appData, 'Documents', 'notes.txt'), 'utf8')).toBe('first');
	expect(existsSync(join(appData, 'Documents', 'added.txt'))).toBe(false);
	expect(readFileSync(join(appData, METADATA), 'utf8')).toBe('container manager');
	expect(readFileSync(join(other, 'Documents', 'other.txt'), 'utf8')).toBe('another app');
	const prefs = join(appData, 'Library', 'Preferences');
	expect(calls[0]).toEqual(['terminate', 'U', 'dev.example.probe']);
	expect(calls.filter(call => call[0] === 'delete').map(call => call.slice(0, 3)).sort()).toEqual([['delete', 'U', join(prefs, 'dev.example.probe.plist')], ['delete', 'U', join(prefs, 'suite.plist')]]);
	expect(calls.at(-1)).toEqual(['import', 'U', join(prefs, 'dev.example.probe.plist'), expect.stringContaining('/incoming/0/Library/Preferences/dev.example.probe.plist')]);
	// A group the app no longer has is skipped and named.
	const fewer = { ...app, groups: [] };
	expect(await store.restore({ app: fewer, device, id: meta.id })).toEqual({ skipped: ['group.dev.example.shared'] });
	await expect(store.restore({ app, device, id: '../../etc' })).rejects.toThrow('Unknown snapshot');
	await store.remove('dev.example.probe', meta.id);
	expect(await store.list('dev.example.probe')).not.toContainEqual(expect.objectContaining({ id: meta.id }));
});

test('reset empties the containers, keeps their folders and the metadata, and touches no other app', async () => {
	const store = new snapshots.Snapshots({ capture, fs, simctl, storage });
	await store.reset({ app, device });
	expect(readdirSync(appData).sort()).toEqual([METADATA, 'Documents', 'Library', 'tmp'].sort());
	expect(readdirSync(join(appData, 'Library')).sort()).toEqual(['Caches', 'Preferences']);
	expect(readdirSync(join(appData, 'Documents'))).toEqual([]);
	expect(readdirSync(group)).toEqual([METADATA]);
	expect(readFileSync(join(other, 'Documents', 'other.txt'), 'utf8')).toBe('another app');
	expect(calls[0]).toEqual(['terminate', 'U', 'dev.example.probe']);
	expect(calls[1]).toEqual(['delete', 'U', join(appData, 'Library', 'Preferences', 'dev.example.probe.plist')]);
});

test('only a container folder of the device is ever emptied', async () => {
	expect(() => snapshots.assertContainer(appData, dataPath)).not.toThrow();
	expect(() => snapshots.assertContainer(group, dataPath)).not.toThrow();
	for (const path of [dataPath, join(dataPath, 'Containers'), join(dataPath, 'Containers', 'Data', 'Application'), join(appData, 'Documents'), join(root, 'elsewhere', 'Containers', 'Data', 'Application', 'D0D0D0D0-0000-0000-0000-000000000000'), join(dataPath, 'Containers', 'Bundle', 'Application', 'D0D0D0D0-0000-0000-0000-000000000000'), join(dataPath, 'Containers', 'Data', 'Application', 'not-a-uuid')]) {
		expect(() => snapshots.assertContainer(path, dataPath)).toThrow('is not an app container of this simulator');
	}
	const store = new snapshots.Snapshots({ capture, fs, simctl, storage });
	await expect(store.reset({ app: { ...app, data: join(appData, 'Documents') }, device })).rejects.toThrow('is not an app container');
	expect(readFileSync(join(appData, 'Documents', 'notes.txt'), 'utf8')).toBe('first');
	expect(calls).toEqual([]);
	expect(snapshots.savePlan(app, '/s', new Date('2026-01-01T00:00:00Z')).items.map((item: any) => item.folder)).toEqual(['data', 'groups/group.dev.example.shared']);
	expect(snapshots.safeName('../a b')).toBe('.._a_b');
});

test.skipIf(process.platform !== 'darwin')('a missing group in the snapshot leaves all live data and preferences untouched', async () => {
	const store = new snapshots.Snapshots({ capture, fs, simctl, storage });
	const meta = await store.save({ app, device });
	rmSync(join(store.snapshotDir(app.bundleId, meta.id), 'groups'), { recursive: true });
	write(join(appData, 'Documents', 'notes.txt'), 'current');
	calls = [];
	await expect(store.restore({ app, device, id: meta.id })).rejects.toThrow();
	expect(calls).toEqual([]);
	expect(readFileSync(join(appData, 'Documents', 'notes.txt'), 'utf8')).toBe('current');
	expect(readFileSync(join(group, 'shared.txt'), 'utf8')).toBe('shared');
});

test.skipIf(process.platform !== 'darwin')('a group import failure rolls back both containers and the latest live preferences', async () => {
	const plist = join(group, 'Library', 'Preferences', 'group.plist');
	write(plist, 'before');
	write(join(appData, 'SnapshotOnly', 'item'), 'saved');
	let live = 'snapshot';
	const prefs = new Map<string, string>();
	const store = new snapshots.Snapshots({ capture, fs, storage, simctl: {
		...simctl,
		defaultsExport: async (_: string, path: string, file: string) => write(file, live),
		defaultsImport: async (_: string, path: string, file: string) => {
			const value = readFileSync(file, 'utf8');
			if (path === plist && value === 'snapshot') throw new Error('group import failed');
			prefs.set(path, value);
		},
	} });
	const meta = await store.save({ app, device });
	rmSync(join(appData, 'SnapshotOnly'), { recursive: true });
	live = 'current';
	write(join(appData, 'Documents', 'notes.txt'), 'edited');
	write(join(group, 'shared.txt'), 'also edited');
	await expect(store.restore({ app, device, id: meta.id })).rejects.toThrow('group import failed');
	expect(readFileSync(join(appData, 'Documents', 'notes.txt'), 'utf8')).toBe('edited');
	expect(readFileSync(join(group, 'shared.txt'), 'utf8')).toBe('also edited');
	expect(existsSync(join(appData, 'SnapshotOnly'))).toBe(false);
	expect(prefs.get(plist)).toBe('current');
	expect(prefs.get(join(appData, 'Library', 'Preferences', 'dev.example.probe.plist'))).toBe('current');
	expect(readdirSync(storage)).toEqual(['snapshots']);
});

test.skipIf(process.platform !== 'darwin')('a failed termination prevents both restore and reset', async () => {
	const store = new snapshots.Snapshots({ capture, fs, storage, simctl: {
		...simctl,
		terminate: async () => { throw new Error('Timed out'); },
	} });
	const meta = await store.save({ app, device });
	write(join(appData, 'Documents', 'notes.txt'), 'current');
	calls = [];
	await expect(store.restore({ app, device, id: meta.id })).rejects.toThrow('Timed out');
	await expect(store.reset({ app, device })).rejects.toThrow('Timed out');
	expect(calls).toEqual([]);
	expect(readFileSync(join(appData, 'Documents', 'notes.txt'), 'utf8')).toBe('current');
});

test.skipIf(process.platform !== 'darwin')('a failed rollback reports the retained original files for recovery', async () => {
	const store = new snapshots.Snapshots({ capture, fs, storage, simctl });
	const meta = await store.save({ app, device });
	write(join(appData, 'Documents', 'notes.txt'), 'unsaved edits');
	store.capture = async (file: string, args: string[], options: any) => {
		if (args[1] === appData) return { code: 1, stderr: 'No space left on device' };
		return capture(file, args, options);
	};
	const error = await store.restore({ app, device, id: meta.id }).catch((error: Error) => error);
	expect(error.message).toContain('Rollback incomplete');
	const recovery = error.message.split('Recovery files: ')[1];
	expect(readFileSync(join(recovery, 'original', '0', 'Documents', 'notes.txt'), 'utf8')).toBe('unsaved edits');
	expect(existsSync(join(recovery, 'incoming'))).toBe(false);
});
