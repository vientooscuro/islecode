'use strict';

// Type names and error scrubbing shared by the panel's requests and the agent's.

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
	if (password) text = text.replaceAll(password, '[hidden]');
	for (const secret of [profile.path, profile.host, profile.user]) {
		if (!secret) continue;
		const escaped = secret.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
		text = text.replace(new RegExp('(?<![\\w-])' + escaped + '(?![\\w-])', 'gi'), '[hidden]');
	}
	// MySQL names the client account and address too.
	return text.replace(/'[^'\s]*'@'[^'\s]*'/g, '[hidden]').replace(/\b\d{1,3}(\.\d{1,3}){3}(:\d+)?\b/g, '[hidden]').slice(0, limit);
}

// An unnamed Ozma connection is named after its host, which an agent must not learn.
function sourceName({ engine, name, host }) {
	return engine === 'ozma' && name === host ? 'Ozma' : name;
}

module.exports = { pgTypes, mysqlType, mongoType, scrub, sourceName };
