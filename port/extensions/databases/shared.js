'use strict';

const { secretsOf } = require('./vault');

// Type names and error handling shared by the panel's requests and the agent's.

const pgTypes = { 16: 'bool', 17: 'bytea', 19: 'name', 20: 'int8', 21: 'int2', 23: 'int4', 25: 'text', 26: 'oid', 114: 'json', 700: 'float4',
	701: 'float8', 790: 'money', 1000: 'bool[]', 1005: 'int2[]', 1007: 'int4[]', 1009: 'text[]', 1015: 'varchar[]', 1016: 'int8[]', 1042: 'bpchar',
	1043: 'varchar', 1082: 'date', 1083: 'time', 1114: 'timestamp', 1184: 'timestamptz', 1186: 'interval', 1266: 'timetz', 1700: 'numeric',
	2950: 'uuid', 3802: 'jsonb' };

const mysqlTypes = { 0: 'decimal', 1: 'tinyint', 2: 'smallint', 3: 'int', 4: 'float', 5: 'double', 7: 'timestamp', 8: 'bigint', 9: 'mediumint',
	10: 'date', 11: 'time', 12: 'datetime', 13: 'year', 16: 'bit', 245: 'json', 246: 'decimal', 247: 'enum', 248: 'set', 255: 'geometry' };

function mysqlType({ columnType, characterSet }) {
	const binary = characterSet === 63;
	if (columnType === 252) return binary ? 'blob' : 'text';
	if (columnType === 253 || columnType === 15) return binary ? 'varbinary' : 'varchar';
	if (columnType === 254) return binary ? 'binary' : 'char';
	return mysqlTypes[columnType];
}

const bsonTypes = { ObjectId: 'objectId', Long: 'long', Int32: 'int', Double: 'double', Decimal128: 'decimal', Binary: 'binary', Timestamp: 'timestamp' };

function mongoType(value) {
	if (value === null || value === undefined) return;
	if (value._bsontype) return bsonTypes[value._bsontype] ?? value._bsontype;
	if (Array.isArray(value)) return 'array';
	if (value instanceof Date) return 'date';
	if (typeof value === 'number') return Number.isInteger(value) ? 'int' : 'double';
	return typeof value === 'boolean' ? 'bool' : typeof value;
}

// Removes what an agent must never learn from a driver's message.
function scrub(error, profile, password, limit = 1000) {
	let text = String(error?.message || error || 'Request failed');
	for (const secret of secretsOf(profile, password)) text = text.replaceAll(secret, '[hidden]');
	for (const secret of [profile.path, ...profile.paths ?? [], profile.host, profile.user, profile.username]) {
		if (!secret) continue;
		const escaped = secret.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
		text = text.replace(new RegExp('(?<![\\w-])' + escaped + '(?![\\w-])', 'gi'), '[hidden]');
	}
	// MySQL names the client account and address too.
	return text.replace(/'[^'\s]*'@'[^'\s]*'/g, '[hidden]').replace(/\b\d{1,3}(\.\d{1,3}){3}(:\d+)?\b/g, '[hidden]').slice(0, limit);
}

// An error message can carry row values: `select name::regclass from t` names one. An AI provider
// gets a message only when the error arose from the query text alone, or the text is our own.
// `error.safe` marks those; everything else is reduced to the engine's error code.
const own = message => Object.assign(Error(message), { safe: true });

// MySQL and MariaDB: unknown or ambiguous names, syntax, grouping, collations, argument counts.
const textErrors = new Set([1052, 1054, 1055, 1056, 1064, 1066, 1111, 1140, 1146, 1248, 1267, 1270, 1271, 1305, 1582, 1630]);

// Marks an error that preparing the statement, which reads no rows, reports in the same words.
// The code alone proves nothing: a cast or a function of a user can raise it over a row.
async function verify(engine, run, text, error) {
	const pg = engine === 'postgres';
	if (pg ? !/^(42|0A|3F)/.test(error.code) : !textErrors.has(error.errno)) return;
	try {
		if (pg) await run({ text: 'PREPARE isle_check AS ' + text, queryMode: 'extended' });
		else await run('PREPARE isle_check FROM ?', [text]);
		await run(pg ? 'DEALLOCATE isle_check' : 'DEALLOCATE PREPARE isle_check');
	} catch (again) {
		error.safe = again.code === error.code && again.message === error.message;
	}
}

const refusedSentences = {
	57014: 'The query took too long or was cancelled.', 25006: 'The query tried to write in a read-only transaction.',
	1317: 'The query was cancelled.', 1969: 'The query took too long.', 3024: 'The query took too long.',
	1792: 'The query tried to write in a read-only transaction.',
};

// The text of a failure that may leave the machine without the user's consent to share rows.
function hintOf(error, message) {
	if (error?.hint) return error.hint;
	if (error?.safe) return message;
	const sql = typeof error?.code === 'string' && /^[0-9A-Z]{5}$/.test(error.code) && error.code;
	const number = Number.isInteger(error?.errno) && error.errno > 0 ? error.errno : Number.isInteger(error?.code) && error.code;
	const code = sql || number;
	if (!code) return 'The database refused the query.';
	return refusedSentences[code] ?? 'The database refused the query (' + (sql ? 'SQLSTATE ' : error.errno ? 'error ' : 'code ') + code + ').';
}

// Files are queried as SQLite, and agents know them by that name.
const dialectOf = engine => engine === 'files' ? 'sqlite' : engine;

// No query an agent writes comes near this; a longer one only costs time to check.
const tooLong = text => Buffer.byteLength(text) > 64 << 10 && 'The query is longer than 64 KiB.';

// An unnamed Ozma connection is named after its host, which an agent must not learn.
function sourceName({ engine, name, host }) {
	return engine === 'ozma' && name === host ? 'Ozma' : name;
}

module.exports = { pgTypes, mysqlType, mongoType, scrub, sourceName, own, verify, hintOf, tooLong, dialectOf };
