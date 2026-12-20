'use strict';
// The simulator keychain's generic and internet passwords of one app, read from the device's keychain database
// (<device>/data/Library/Keychains/keychain-2-debug.db, keychain-2.db on older runtimes) copied with its -wal and -shm
// to a scratch file, then queried read-only by sqlite3 (lib/sqlite.js). What the file shows depends on the runtime:
// current runtimes keep the item's secret and its attributes encrypted under the simulated keybag and store service,
// account and server only as SHA-1 hashes, so a name shows once a known string hashes to it (Match Names), and no value
// can be revealed. A runtime that stores names as text shows them as they are.
const { createHash } = require('node:crypto');
const { join } = require('node:path');
const { quoteText } = require('./sqlite');

const FILES = ['keychain-2-debug.db', 'keychain-2.db'];
const CF_EPOCH_MS = 978307200000;
const PROTECTION = {
	ak: 'When Unlocked', ck: 'After First Unlock', dk: 'Always', aku: 'When Unlocked, This Device Only', cku: 'After First Unlock, This Device Only',
	dku: 'Always, This Device Only', akpu: 'When Passcode Set, This Device Only',
};

const sha1 = text => createHash('sha1').update(text, 'utf8').digest('hex').toUpperCase();

/** The keychain database of a device data folder, or undefined. `stat` is fs.promises.stat. */
async function findDatabase(dataPath, stat) {
	for (const name of FILES) {
		const path = join(dataPath, 'Library', 'Keychains', name);
		try {
			if ((await stat(path)).isFile()) return path;
		} catch {}
	}
	return undefined;
}

/** The statement listing the items of these access groups (or of "<team>.<bundle id>"), deleted ones left out. */
function itemsQuery(groups, bundleId) {
	const own = [
		groups.length ? `agrp IN (${groups.map(quoteText).join(', ')})` : undefined,
		`agrp = ${quoteText(bundleId)}`,
		`agrp LIKE ${quoteText('%.' + bundleId.replace(/[\\%_]/g, match => '\\' + match))} ESCAPE '\\'`,
	].filter(Boolean);
	const where = `tomb = 0 AND (${own.join(' OR ')})`;
	const columns = (kind, name) => `SELECT '${kind}' AS kind, rowid AS rowid, agrp AS agrp, hex(${name}) AS service, hex(acct) AS account, cdat AS created, mdat AS modified, pdmn AS protection, sync AS sync, length(data) AS size, hex(substr(data, 1, 4)) AS head`;
	return `${columns('genp', 'svce')} FROM genp WHERE ${where} UNION ALL ${columns('inet', 'srvr')} FROM inet WHERE ${where} ORDER BY created DESC`;
}

const bytesOfHex = hex => Buffer.from(String(hex ?? ''), 'hex');

/** The serialized item's version: the first four bytes, little-endian. Version 7 and later encrypt the attributes. */
const versionOf = head => (/^[0-9A-F]{8}$/i.test(head ?? '') ? bytesOfHex(head).readUInt32LE(0) : undefined);

/**
 * An attribute as { text } when it is readable text, { hash } when it is a SHA-1 (20 bytes that are not text), or
 * { text: '' } when empty. `names` maps a hash to the known string it came from.
 */
function attribute(hex, names) {
	const bytes = bytesOfHex(hex);
	if (!bytes.length) return { text: '' };
	const text = bytes.toString('utf8');
	const printable = !text.includes('\ufffd') && !/[\u0000-\u001f\u007f]/.test(text);
	if (bytes.length === 20 && !printable) {
		const hash = bytes.toString('hex').toUpperCase();
		const known = names.get(hash);
		return known === undefined ? { hash } : { hash, text: known, matched: true };
	}
	return printable ? { text } : { hash: bytes.toString('hex').toUpperCase() };
}

/** The table rows of sqlite3's JSON output. `candidates` are strings that may be a service, account or server. */
function parseItems(rows, candidates = []) {
	const names = new Map([['DA39A3EE5E6B4B0D3255BFEF95601890AFD80709', '']]);
	for (const candidate of candidates) if (typeof candidate === 'string') names.set(sha1(candidate), candidate);
	return rows.map(row => {
		const version = versionOf(row.head);
		return {
			id: `${row.kind}:${row.rowid}`,
			kind: row.kind === 'inet' ? 'Internet Password' : 'Generic Password',
			accessGroup: String(row.agrp ?? ''),
			service: attribute(row.service, names),
			account: attribute(row.account, names),
			created: typeof row.created === 'number' ? Math.round(row.created * 1000 + CF_EPOCH_MS) : undefined,
			modified: typeof row.modified === 'number' ? Math.round(row.modified * 1000 + CF_EPOCH_MS) : undefined,
			protection: PROTECTION[row.protection] ?? String(row.protection ?? ''),
			synchronizable: row.sync === 1,
			size: row.size,
			encrypted: version === undefined || version >= 3,
		};
	});
}

/** Copies the database and its -wal and -shm to `scratch` (fs.promises), so the read never contends with securityd. */
async function copyDatabase(path, scratch, fs) {
	await fs.mkdir(scratch, { recursive: true });
	const target = join(scratch, 'keychain.db');
	for (const suffix of ['-wal', '-shm']) await fs.rm(target + suffix, { force: true });
	await fs.copyFile(path, target);
	for (const suffix of ['-wal', '-shm']) {
		try {
			await fs.copyFile(path + suffix, target + suffix);
		} catch {}
	}
	return target;
}

const READ_ONLY_REASON = 'The simulator runtime has no security tool, and simctl keychain reset would clear the keychain of every app on the device, so App State does not change keychain items.';
const ENCRYPTED_REASON = 'This runtime keeps keychain values and attributes encrypted under the simulated keybag; service, account and server are stored as SHA-1 hashes. Match Names shows a name once a string you know hashes to it.';

/**
 * Reads the app's items: { status: 'ok', items, groups, encrypted } or { status: 'missing' | 'unreadable', message }.
 * `reader` is a SqliteReader (its `run` reads a file as is).
 */
async function readKeychain({ dataPath, app, groups, candidates, scratch, fs, reader }) {
	const database = await findDatabase(dataPath, fs.stat);
	if (!database) return { status: 'missing', message: 'This simulator has no keychain database yet.' };
	let rows;
	try {
		const copy = await copyDatabase(database, scratch, fs);
		rows = await reader.run(copy, itemsQuery(groups, app.bundleId), { copy: true });
	} catch (error) {
		return { status: 'unreadable', message: `The keychain database could not be read on this runtime: ${error.message}` };
	}
	const items = parseItems(rows, [app.bundleId, app.name, app.executable, ...groups, ...candidates]);
	return { status: 'ok', items, groups, database, encrypted: items.some(item => item.encrypted), readOnly: READ_ONLY_REASON, note: ENCRYPTED_REASON };
}

module.exports = { FILES, PROTECTION, sha1, findDatabase, itemsQuery, versionOf, attribute, parseItems, copyDatabase, readKeychain, READ_ONLY_REASON, ENCRYPTED_REASON };
