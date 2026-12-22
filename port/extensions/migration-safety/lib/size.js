'use strict';
// The one question put to the Databases extension, and only when a person asks: how big is this table.

const NAME = /^[\p{L}_][\p{L}\p{N}_$]*(?:\.[\p{L}_][\p{L}\p{N}_$]*)?$/u;

const ENGINES = { postgresql: ['postgres'], mysql: ['mysql', 'mariadb'], mariadb: ['mysql', 'mariadb'] };

// The name arrives as the catalog spells it, so it is quoted to keep its case.
/** A read-only estimate from the catalog, never a count. Undefined for a name that could not be quoted safely. */
function query(engine, table) {
	if (!NAME.test(table)) return undefined;
	if (engine === 'postgres') {
		return `SELECT CASE WHEN c.reltuples < 0 THEN NULL ELSE c.reltuples::bigint END, pg_size_pretty(pg_total_relation_size(c.oid)) FROM pg_class c WHERE c.oid = to_regclass('${table.split('.').map(part => `"${part}"`).join('.')}')`;
	}
	const [schema, name] = table.includes('.') ? table.split('.') : [undefined, table];
	return `SELECT table_rows, CONCAT(ROUND((data_length + index_length) / 1048576), ' MB') FROM information_schema.tables WHERE table_name = '${name}' AND table_schema = ${schema ? `'${schema}'` : 'DATABASE()'}`;
}

/** The sentence for an answer of the `query` request. */
function describe(table, source, result) {
	const row = result?.rows?.[0];
	if (!row) return `${source} has no table ${table}.`;
	const rows = row[0] === null ? 'an unknown number of' : `about ${Number(row[0]).toLocaleString('en-US')}`;
	return `${table} in ${source}: ${rows} rows, ${row[1]}.`;
}

module.exports = { query, describe, ENGINES };
