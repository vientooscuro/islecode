'use strict';

const { pgTypes, mysqlType, mongoType, own, verify } = require('./shared');

function preview(item, engine) {
	if (engine === 'mongodb') return '{}';
	const delimiter = ['mysql', 'mariadb'].includes(engine) ? '`' : '"';
	const table = [item.schema, item.name].filter(Boolean)
		.map(s => delimiter + s.replaceAll(delimiter, delimiter + delimiter) + delimiter).join('.');
	return 'select * from ' + table + ' limit 100';
}

async function postgres(options) {
	const { Client } = require('pg');
	const Cursor = require('pg-cursor');
	const client = new Client({ ...options, password: () => options.password, connectionTimeoutMillis: 10000, statement_timeout: 30000 });
	client.on('error', () => client.end().catch(() => {}));
	await client.connect();
	return {
		async catalog() {
			return (await client.query(`select table_schema as schema, table_name as name,
				case when table_type = 'VIEW' then 'View' else 'Table' end as kind
				from information_schema.tables where table_schema not in ('pg_catalog', 'information_schema')
				order by 1, 2`)).rows;
		},
		async query(text, item, limit) {
			const cursor = client.query(new Cursor(text, [], { rowMode: 'array' }));
			return new Promise((resolve, reject) => cursor.read(limit, (error, rows, result) => {
				// Inside the user's failed transaction the check fails too, so the message stays private.
				if (error) return void verify('postgres', (...query) => client.query(...query), text, error).finally(() => reject(error));
				cursor.close().then(() => resolve({
					columns: result.fields.map(f => f.name), types: result.fields.map(f => pgTypes[f.dataTypeID]), rows, affected: result.rowCount
				}), reject);
			}));
		},
		close: () => client.end()
	};
}

async function mysql(options) {
	const client = require('mysql2').createConnection({
		...options, ssl: options.ssl || undefined, flags: ['-LOCAL_FILES'], multipleStatements: false,
		connectTimeout: 10000, supportBigNumbers: true, bigNumberStrings: true, dateStrings: true
	});
	client.on('error', () => client.destroy());
	return {
		async catalog() {
			const [tables] = await client.promise().query(`select table_schema as db, table_name as name,
				case when table_type = 'VIEW' then 'View' else 'Table' end as kind
				from information_schema.tables where table_schema = database() order by table_name`);
			return tables.map(({ db, name, kind }) => ({ schema: db, name, kind }));
		},
		query(text, item, limit) {
			return new Promise((resolve, reject) => {
				const result = { columns: [], rows: [] };
				let failed;
				client.query({ sql: text, rowsAsArray: true, timeout: 30000 })
					.on('fields', fields => {
							if (!fields) return;
							result.columns = fields.map(f => f.name);
							result.types = fields.map(mysqlType);
						})
					.on('result', row => {
						if (!Array.isArray(row)) result.affected = row.affectedRows;
						else if (result.rows.length < limit) result.rows.push(row);
					})
					.on('error', error => {
						failed = true;
						void verify('mysql', (...query) => client.promise().query(...query), text, error).finally(() => reject(error));
					})
					// The stream ends right after its error, before the check above has finished.
					.on('end', () => { if (!failed) resolve(result); });
			});
		},
		close: () => client.end()
	};
}

async function mongo(p, password) {
	const { MongoClient, BSON } = require('mongodb');
	const address = p.host.includes(':') ? '[' + p.host + ']' : p.host;
	const client = new MongoClient('mongodb://' + address + ':' + p.port, {
		auth: p.user ? { username: p.user, password } : undefined, authSource: p.authSource || p.database,
		tls: p.tls, serverSelectionTimeoutMS: 10000, promoteLongs: false
	});
	const db = client.db(p.database);
	return {
		async catalog() {
			return (await db.listCollections({}, { nameOnly: true }).toArray())
				.map(({ name }) => ({ name, kind: 'Collection' })).sort((a, b) => a.name.localeCompare(b.name));
		},
		async query(text, item, limit) {
			if (!item) throw own('Choose a collection first.');
			let filter;
			try { filter = BSON.EJSON.parse(text, { relaxed: false }); } catch {}
			if (!filter || typeof filter !== 'object' || Array.isArray(filter)) throw own('Expected a JSON object.');
			const docs = await db.collection(item.name).find(filter, { maxTimeMS: 30000 }).limit(limit).toArray();
			const columns = [...new Set(docs.flatMap(Object.keys))];
			return {
				columns,
				types: columns.map(key => mongoType(docs.find(doc => doc[key] !== null && doc[key] !== undefined)?.[key])),
				rows: docs.map(doc => columns.map(key => Object.hasOwn(doc, key) ? doc[key] : undefined)),
			};
		},
		close: () => client.close()
	};
}

function sqlite(path) {
	const bun = !!process.versions.bun;
	const db = bun ? new (require('bun:sqlite').Database)(path, { readwrite: true, safeIntegers: true })
		: new (require('node:sqlite').DatabaseSync)(path);
	return {
		catalog: () => db.prepare(`select name, case type when 'view' then 'View' else 'Table' end as kind
			from sqlite_master where type in ('table','view') and name not like 'sqlite_%' order by name`).all(),
		query(text, item, limit) {
			let s;
			// Preparing reads the schema and no rows, so its message is safe to pass on.
			try { s = db.prepare(text); } catch (error) { throw Object.assign(error, { safe: true }); }
			if (!bun) {
				s.setReadBigInts(true);
				s.setReturnArrays(true);
			}
			try {
				const described = bun ? undefined : s.columns();
				const columns = bun ? s.columnNames : described.map(c => c.name);
				if (bun && new Set(columns).size !== columns.length) throw own('Use distinct column aliases for SQLite results.');
				if (!columns.length) return { columns, rows: [], affected: Number(s.run().changes) };
				const rows = [];
				for (const row of s.iterate()) {
					rows.push(bun ? columns.map(key => row[key]) : row);
					if (rows.length === limit) break;
				}
				const types = bun ? s.declaredTypes : described.map(c => c.type);
				return { columns, types: types.map(type => type?.toLowerCase() || undefined), rows };
			} finally {
				if (bun) s.finalize();
			}
		},
		close: () => db.close()
	};
}

// The panel's side of a source of files.
function files(profile) {
	const source = require('./files').share(profile);
	return {
		catalog: () => source.catalog(),
		async query(text, item, limit) {
			const { columns, rows } = await source.query({ text, limit });
			return { columns: columns.map(c => c.name), types: columns.map(c => c.type), rows };
		},
		close: () => source.close(),
	};
}

async function connect(p, password, ozmaPath) {
	if (p.engine === 'files') return files(p);
	if (p.engine === 'ozma') return require(ozmaPath).connect(p, password);
	if (p.engine === 'sqlite') return sqlite(p.path);
	if (p.engine === 'mongodb') return mongo(p, password);
	const options = {
		host: p.host, port: p.port, user: p.user, password, database: p.database,
		ssl: p.tls ? { rejectUnauthorized: true, verifyIdentity: true } : false
	};
	if (p.engine === 'postgres') return postgres(options);
	if (['mysql', 'mariadb'].includes(p.engine)) return mysql(options);
	throw Error('Unknown database type.');
}

module.exports = { connect, preview };
