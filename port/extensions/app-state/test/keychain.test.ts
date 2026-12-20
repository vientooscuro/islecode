// The simulator keychain read from a database made here in the layout of keychain-2-debug.db.
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const fs = require('node:fs/promises');
const keychain = require('../lib/keychain');
const { SqliteReader } = require('../lib/sqlite');
const { capture } = require('../lib/exec');

const root = mkdtempSync(join(tmpdir(), 'app-state-keychain-'));
const dataPath = join(root, 'data');
const database = join(dataPath, 'Library', 'Keychains', 'keychain-2-debug.db');
const sha = (text: string) => `x'${createHash('sha1').update(text).digest('hex')}'`;
// The serialized item of current runtimes starts with version 8, little-endian.
const encrypted = "x'08000000aabbccdd'";

beforeAll(() => {
	mkdirSync(join(dataPath, 'Library', 'Keychains'), { recursive: true });
	const columns = 'rowid INTEGER PRIMARY KEY, cdat REAL, mdat REAL, acct BLOB NOT NULL DEFAULT \'\', agrp TEXT NOT NULL, pdmn TEXT, sync INTEGER NOT NULL DEFAULT 0, tomb INTEGER NOT NULL DEFAULT 0, data BLOB';
	const sql = `
		CREATE TABLE genp(${columns}, svce BLOB NOT NULL DEFAULT '');
		CREATE TABLE inet(${columns}, srvr BLOB NOT NULL DEFAULT '');
		CREATE TABLE cert(rowid INTEGER PRIMARY KEY);
		INSERT INTO genp(rowid, cdat, mdat, acct, svce, agrp, pdmn, data) VALUES
			(1, 819487929.5, 819487930, ${sha('fixture-user')}, ${sha('AppStateFixture')}, 'TEAM123456.dev.example.probe', 'ak', ${encrypted}),
			(2, 819487000, 819487000, ${sha('')}, ${sha('unknown service')}, 'group.dev.example.shared', 'cku', ${encrypted}),
			(3, 819487000, 819487000, ${sha('other')}, ${sha('other')}, 'TEAM999999.dev.example.other', 'ak', ${encrypted}),
			(4, 819487000, 819487000, ${sha('gone')}, ${sha('gone')}, 'TEAM123456.dev.example.probe', 'ak', ${encrypted}),
			(5, 819486000, 819486000, CAST('plain-account' AS BLOB), CAST('plain-service' AS BLOB), 'dev.example.probe', 'dk', x'0200000001'),
			(6, 819486000, 819486000, ${sha('x')}, ${sha('x')}, 'TEAM123456.dev.example.probe2', 'ak', ${encrypted});
		UPDATE genp SET tomb = 1 WHERE rowid = 4;
		INSERT INTO inet(rowid, cdat, mdat, acct, srvr, agrp, pdmn, sync, data) VALUES
			(1, 819487929, 819487929, ${sha('web-user')}, ${sha('example.test')}, 'TEAM123456.dev.example.probe', 'ck', 1, ${encrypted});
		PRAGMA journal_mode=WAL;`;
	expect(spawnSync('sqlite3', [database, sql]).status).toBe(0);
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

const app = { bundleId: 'dev.example.probe', name: 'Probe', executable: 'Probe' };

test('the app\u2019s generic and internet passwords from a copy of the database, other apps\u2019 and deleted items left out', async () => {
	const before = statSync(database).mtimeMs;
	const result = await keychain.readKeychain({
		dataPath, app, groups: ['TEAM123456.dev.example.probe', 'group.dev.example.shared'], candidates: ['fixture-user', 'AppStateFixture'],
		scratch: join(root, 'scratch'), fs, reader: new SqliteReader({ capture, fs, scratch: join(root, 'stores') }),
	});
	expect(result.status).toBe('ok');
	expect(result.encrypted).toBe(true);
	expect(result.database).toBe(database);
	expect(result.items.map((item: any) => item.id)).toEqual(['genp:1', 'inet:1', 'genp:2', 'genp:5']);
	const [generic, internet, group, plain] = result.items;
	expect(generic).toEqual({
		id: 'genp:1', kind: 'Generic Password', accessGroup: 'TEAM123456.dev.example.probe',
		service: { hash: createHash('sha1').update('AppStateFixture').digest('hex').toUpperCase(), text: 'AppStateFixture', matched: true },
		account: { hash: createHash('sha1').update('fixture-user').digest('hex').toUpperCase(), text: 'fixture-user', matched: true },
		created: Date.UTC(2026, 11, 20, 19, 32, 9, 500), modified: Date.UTC(2026, 11, 20, 19, 32, 10), protection: 'When Unlocked', synchronizable: false, size: 8, encrypted: true,
	});
	expect(internet).toMatchObject({ kind: 'Internet Password', protection: 'After First Unlock', synchronizable: true, service: { hash: createHash('sha1').update('example.test').digest('hex').toUpperCase() } });
	expect(internet.service.text).toBeUndefined();
	expect(group).toMatchObject({ accessGroup: 'group.dev.example.shared', account: { text: '' }, protection: 'After First Unlock, This Device Only' });
	expect(plain).toMatchObject({ service: { text: 'plain-service' }, account: { text: 'plain-account' }, encrypted: false, protection: 'Always' });
	// The device's own database is never opened: only the copy is.
	expect(statSync(database).mtimeMs).toBe(before);
	expect(readFileSync(join(root, 'scratch', 'keychain.db')).subarray(0, 15).toString()).toBe('SQLite format 3');
});

test('a device without a keychain, and a database that is not readable, say so', async () => {
	const reader = new SqliteReader({ capture, fs, scratch: join(root, 'stores') });
	expect(await keychain.readKeychain({ dataPath: join(root, 'none'), app, groups: [], candidates: [], scratch: join(root, 'scratch2'), fs, reader }))
		.toEqual({ status: 'missing', message: 'This simulator has no keychain database yet.' });
	const broken = join(root, 'broken');
	mkdirSync(join(broken, 'Library', 'Keychains'), { recursive: true });
	await fs.writeFile(join(broken, 'Library', 'Keychains', 'keychain-2.db'), 'not sqlite');
	const result = await keychain.readKeychain({ dataPath: broken, app, groups: [], candidates: [], scratch: join(root, 'scratch3'), fs, reader });
	expect(result.status).toBe('unreadable');
	expect(result.message).toStartWith('The keychain database could not be read on this runtime: ');
});

test('the query quotes the access groups and matches "<team>.<bundle id>" literally', () => {
	const sql = keychain.itemsQuery(["it's"], 'dev.ex_ample%');
	expect(sql).toContain("agrp IN ('it''s')");
	expect(sql).toContain("agrp LIKE '%.dev.ex\\_ample\\%' ESCAPE '\\'");
	expect(keychain.attribute('', new Map())).toEqual({ text: '' });
	expect(keychain.attribute('00FF', new Map())).toEqual({ hash: '00FF' });
	expect(keychain.versionOf('08000000')).toBe(8);
	expect(keychain.versionOf(undefined)).toBeUndefined();
});
