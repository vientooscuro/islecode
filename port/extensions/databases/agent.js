'use strict';

// The worker's side of agent requests. They run on their own connection, never on the panel's,
// so they cannot see or join a transaction the user opened, and a cancel or failure here
// leaves the user's session alone.

const { execFile } = require('node:child_process');
const { Worker } = require('node:worker_threads');
const { checkStatement, checkFilter } = require('./readonly');

const timeout = 30000;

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

const named = (name, type) => type ? { name, type } : { name };

function column(name, type, nullable, key, references) {
	return { name, type, nullable, ...(key && { key: true }), ...(references && { references }) };
}

// Connection errors name the host and the user, so none of their text is passed on.
async function reach(connect) {
	try { return await connect(); } catch (error) {
		throw Error('Could not connect to the database.' + (/^\w+$/.test(error.code) ? ' (' + error.code + ')' : ''));
	}
}

async function postgres(options, load) {
	const { Client } = load('pg');
	const Cursor = load('pg-cursor');
	const open = () => new Client({ ...options, password: () => options.password, connectionTimeoutMillis: 10000, statement_timeout: timeout });
	const client = open();
	const driver = {
		async describe({ schema, name }) {
			const { rows } = await client.query(`select a.attname as name, pg_catalog.format_type(a.atttypid, a.atttypmod) as type,
				not a.attnotnull as nullable,
				exists(select 1 from pg_constraint p where p.conrelid = c.oid and p.contype = 'p' and a.attnum = any(p.conkey)) as key,
				(select fn.nspname || '.' || fc.relname || '.' || fa.attname from pg_constraint f
					join pg_class fc on fc.oid = f.confrelid join pg_namespace fn on fn.oid = fc.relnamespace
					join pg_attribute fa on fa.attrelid = f.confrelid and fa.attnum = f.confkey[array_position(f.conkey, a.attnum)]
					where f.conrelid = c.oid and f.contype = 'f' and a.attnum = any(f.conkey) limit 1) as ref
				from pg_attribute a join pg_class c on c.oid = a.attrelid join pg_namespace n on n.oid = c.relnamespace
				where n.nspname = $1 and c.relname = $2 and a.attnum > 0 and not a.attisdropped order by a.attnum`, [schema, name]);
			return rows.map(r => column(r.name, r.type, r.nullable, r.key, r.ref));
		},
		async query({ text, limit }) {
			await client.query('BEGIN READ ONLY');
			try {
				// Values stay as the server prints them: exact numbers, and dates without a time zone shift.
				const cursor = client.query(new Cursor(text, [], { rowMode: 'array', types: { getTypeParser: () => value => value } }));
				const { rows, fields } = await new Promise((resolve, reject) => cursor.read(limit, (error, rows, result) =>
					error ? reject(error) : resolve({ rows, fields: result.fields })));
				await cursor.close();
				fields.forEach(({ dataTypeID }, i) => {
					if (dataTypeID !== 16 && dataTypeID !== 17) return;
					for (const row of rows) {
						if (row[i] !== null) row[i] = dataTypeID === 16 ? String(row[i] === 't') : '[' + (row[i].length - 2) / 2 + ' bytes]';
					}
				});
				return { columns: fields.map(f => named(f.name, pgTypes[f.dataTypeID])), rows };
			} finally {
				await client.query('ROLLBACK').catch(() => { driver.dead = true; });
			}
		},
		async cancel() {
			const other = open();
			other.on('error', () => {});
			try {
				await other.connect();
				await other.query('select pg_cancel_backend($1)', [client.processID]);
			} catch {
				driver.close();
			} finally {
				other.end().catch(() => {});
			}
		},
		close() {
			driver.dead = true;
			client.end().catch(() => {});
		},
	};
	client.on('error', () => driver.close());
	await reach(async () => {
		await client.connect();
		// The statement check reads quotes as the SQL standard does.
		await client.query('set standard_conforming_strings = on');
	});
	return driver;
}

async function mysql(options, load) {
	const open = () => load('mysql2').createConnection({ ...options, ssl: options.ssl || undefined, flags: ['-LOCAL_FILES'],
		multipleStatements: false, connectTimeout: 10000, supportBigNumbers: true, bigNumberStrings: true, dateStrings: true });
	const client = open();
	const run = async (sql, values) => (await client.promise().query(sql, values))[0];
	const driver = {
		async describe({ schema, name }) {
			const rows = await run(`select c.column_name as name, c.column_type as type, c.is_nullable as nullable, c.column_key as keyed,
				(select concat(k.referenced_table_schema, '.', k.referenced_table_name, '.', k.referenced_column_name)
					from information_schema.key_column_usage k where k.table_schema = c.table_schema and k.table_name = c.table_name
					and k.column_name = c.column_name and k.referenced_table_name is not null limit 1) as ref
				from information_schema.columns c where c.table_schema = ? and c.table_name = ? order by c.ordinal_position`, [schema, name]);
			return rows.map(r => column(r.name, String(r.type), r.nullable === 'YES', r.keyed === 'PRI', r.ref));
		},
		async query({ text, limit }) {
			// Stops the server from sending a whole table when the query has no limit of its own.
			await run('SET SESSION sql_select_limit = ' + limit);
			await run('START TRANSACTION READ ONLY');
			try {
				return await new Promise((resolve, reject) => {
					const result = { columns: [], rows: [] };
					client.query({ sql: text, rowsAsArray: true })
						.on('fields', fields => { if (fields) result.columns = fields.map(f => named(f.name, mysqlType(f))); })
						.on('result', row => { if (Array.isArray(row) && result.rows.length < limit) result.rows.push(row); })
						.on('error', reject).on('end', () => resolve(result));
				});
			} finally {
				await run('ROLLBACK').catch(() => { driver.dead = true; });
			}
		},
		async cancel() {
			const other = open();
			other.on('error', () => {});
			try {
				await other.promise().query('KILL QUERY ' + Number(client.threadId));
			} catch {
				driver.close();
			} finally {
				other.destroy();
			}
		},
		close() {
			driver.dead = true;
			client.destroy();
		},
	};
	client.on('error', () => driver.close());
	await reach(async () => {
		// The statement check reads quotes and comments as the default SQL mode does.
		const [{ mode }] = await run('select @@session.sql_mode as mode');
		const changes = ['ANSI', 'ANSI_QUOTES', 'NO_BACKSLASH_ESCAPES', 'DB2', 'MAXDB', 'MSSQL', 'ORACLE', 'POSTGRESQL'];
		await run('SET SESSION sql_mode = ?', [mode.split(',').filter(m => !changes.includes(m)).join(',')]);
		// MySQL and MariaDB name the statement time limit differently.
		await run('SET SESSION max_execution_time = ' + timeout).catch(() => run('SET SESSION max_statement_time = ' + timeout / 1000)).catch(() => {});
	});
	return driver;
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

async function mongo(p, password, load) {
	const { MongoClient, BSON } = load('mongodb');
	const address = p.host.includes(':') ? '[' + p.host + ']' : p.host;
	const client = new MongoClient('mongodb://' + address + ':' + p.port, {
		auth: p.user ? { username: p.user, password } : undefined, authSource: p.authSource || p.database,
		tls: p.tls, serverSelectionTimeoutMS: 10000, promoteLongs: false
	});
	const db = client.db(p.database);
	const plain = value => {
		if (value === undefined) return null;
		if (!value || typeof value !== 'object' || value instanceof Date || value instanceof Uint8Array) return value;
		if (value._bsontype === 'Binary') return value.buffer.subarray(0, value.position);
		return value._bsontype ? String(value) : BSON.EJSON.stringify(value, { relaxed: true });
	};
	const driver = {
		async describe({ name }) {
			const docs = await db.collection(name).find({}, { maxTimeMS: timeout, promoteValues: false }).limit(50).toArray();
			return [...new Set(docs.flatMap(Object.keys))].map(key => {
				const types = new Set(docs.map(doc => mongoType(doc[key])));
				const nullable = types.delete(undefined);
				return column(key, [...types].join(' | ') || 'null', nullable, key === '_id');
			});
		},
		async query({ text, item, limit }) {
			if (!item) throw Error('Choose a collection first.');
			const filter = BSON.EJSON.parse(text, { relaxed: false });
			if (!filter || typeof filter !== 'object' || Array.isArray(filter)) throw Error('Expected a JSON object.');
			checkFilter(filter);
			const docs = await db.collection(item.name).find(filter, { maxTimeMS: timeout }).limit(limit).toArray();
			const columns = [...new Set(docs.flatMap(Object.keys))];
			return {
				columns: columns.map(key => named(key, mongoType(docs.find(doc => doc[key] !== null && doc[key] !== undefined)?.[key]))),
				rows: docs.map(doc => columns.map(key => Object.hasOwn(doc, key) ? plain(doc[key]) : null)),
			};
		},
		cancel: () => driver.close(),
		close() {
			driver.dead = true;
			client.close(true).catch(() => {});
		},
	};
	await reach(() => db.command({ ping: 1 }));
	return driver;
}

// Runs in the process that sqlite() starts.
function sqliteReader(db) {
	const bun = !!process.versions.bun;
	const all = (sql, ...values) => db.prepare(sql).all(...values);
	// The values cross a pipe as JSON.
	const plain = value => typeof value === 'bigint' ? String(value) : value instanceof Uint8Array ? '[' + value.length + ' bytes]'
		: typeof value === 'string' && value.length > 32768 ? value.slice(0, 32769) : value;
	return {
		describe({ name }) {
			const info = table => all('select name, type, "notnull" as required, pk from pragma_table_info(?)', table);
			const keys = all('select seq, "from" as source, "table" as target, "to" as field from pragma_foreign_key_list(?)', name);
			const references = new Map(keys.map(k => [k.source,
				k.target + '.' + (k.field ?? info(k.target).find(c => Number(c.pk) === Number(k.seq) + 1)?.name)]));
			return info(name).map(c => column(c.name, c.type, !Number(c.required) && !Number(c.pk), !!Number(c.pk), references.get(c.name)));
		},
		query({ text, limit }) {
			const statement = db.prepare(text);
			let columns, types;
			if (bun) {
				columns = statement.columnNames;
				if (new Set(columns).size !== columns.length) throw Error('Use distinct column aliases for SQLite results.');
			} else {
				statement.setReadBigInts(true);
				statement.setReturnArrays(true);
				const described = statement.columns();
				columns = described.map(c => c.name);
				types = described.map(c => c.type);
			}
			const rows = [];
			let size = 0;
			for (const row of statement.iterate()) {
				const values = (bun ? columns.map(key => row[key]) : row).map(plain);
				rows.push(values);
				for (const value of values) size += value?.length ?? 8;
				// One row past the display budget still tells that the result was cut.
				if (rows.length === limit || size > 2_100_000) break;
			}
			// Bun knows the declared types only once the statement has run.
			if (bun) types = statement.declaredTypes;
			return { columns: columns.map((name, i) => named(name, types?.[i]?.toLowerCase())), rows };
		},
	};
}

// SQLite calls cannot be interrupted, and neither can a thread inside one. Each call gets a
// process of its own: a cancel kills it, and the panel's thread is never blocked.
function sqlite({ path }) {
	let child;
	const call = (method, argument) => new Promise((resolve, reject) => {
		const current = child = execFile(process.execPath, [__filename, '--sqlite'], { maxBuffer: 64 << 20 }, (error, stdout) => {
			if (child === current) child = undefined;
			try {
				const reply = JSON.parse(stdout);
				if (reply.error) reject(Error(reply.error));
				else resolve(reply.result);
			} catch {
				reject(Error(error?.signal === 'SIGKILL' && !current.killed ? 'Time limit exceeded.' : 'The database could not be read.'));
			}
		});
		current.stdin.on('error', () => {});
		current.stdin.end(JSON.stringify({ path, method, argument }));
	});
	const cancel = () => child?.kill('SIGKILL');
	return { describe: item => call('describe', item), query: request => call('query', request), cancel, close: cancel };
}

function runSqlite() {
	let input = '';
	process.stdin.setEncoding('utf8').on('data', data => { input += data; }).on('end', () => {
		const { path, method, argument } = JSON.parse(input);
		// Fires even if a query never returns and the process that asked for it is gone.
		new Worker('setTimeout(() => process.kill(process.pid, "SIGKILL"), ' + timeout + ')', { eval: true }).unref();
		let reply;
		try {
			const db = process.versions.bun ? new (require('bun:sqlite').Database)(path, { readonly: true, safeIntegers: true })
				: new (require('node:sqlite').DatabaseSync)(path, { readOnly: true });
			reply = { result: sqliteReader(db)[method](argument) };
		} catch (error) {
			reply = { error: String(error.message).replaceAll(path, '[hidden]') };
		}
		process.stdout.write(JSON.stringify(reply), () => process.exit(0));
	});
}

if (require.main === module && process.argv[2] === '--sqlite') runSqlite();

function ozma(p, password, path, load) {
	let db;
	const connect = async () => db ??= await load(path).connect(p, password);
	const driver = {
		describe: async item => (await connect()).describe(item),
		query: async ({ text, args, limit }) => (await connect()).select(text, args, limit),
		cancel: () => driver.close(),
		close() {
			driver.dead = true;
			db?.close();
		},
	};
	return driver;
}

function open(p, password, ozmaPath, load) {
	if (p.engine === 'ozma') return ozma(p, password, ozmaPath, load);
	if (p.engine === 'sqlite') return sqlite(p);
	if (p.engine === 'mongodb') return mongo(p, password, load);
	const options = {
		host: p.host, port: p.port, user: p.user, password, database: p.database,
		ssl: p.tls ? { rejectUnauthorized: true, verifyIdentity: true } : false
	};
	return p.engine === 'postgres' ? postgres(options, load) : mysql(options, load);
}

function create({ profile, password, ozmaPath, display, load = require }) {
	let driver, running, queue = Promise.resolve();
	const tasks = new Map();

	function scrub(error) {
		let text = String(error?.message || 'Request failed');
		if (password) text = text.replaceAll(password, '[hidden]');
		for (const secret of [profile.path, profile.host, profile.user]) {
			if (!secret) continue;
			const escaped = secret.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
			text = text.replace(new RegExp('(?<![\\w-])' + escaped + '(?![\\w-])', 'gi'), '[hidden]');
		}
		// MySQL names the client account and address too.
		return text.replace(/'[^'\s]*'@'[^'\s]*'/g, '[hidden]').replace(/\b\d{1,3}(\.\d{1,3}){3}(:\d+)?\b/g, '[hidden]').slice(0, 1000);
	}

	async function connection() {
		if (driver?.dead) driver = undefined;
		return driver ??= await open(profile, password, ozmaPath, load);
	}

	async function run({ type, items, item, text, args, limit }) {
		if (type === 'describe') {
			const db = await connection();
			const described = [];
			for (const object of items) described.push({ ...object, columns: await db.describe(object) });
			return { items: described };
		}
		if (profile.engine !== 'mongodb') checkStatement(text, profile.engine);
		if (profile.engine !== 'ozma' && args && Object.keys(args).length) throw Error('Arguments are supported for Ozma only.');
		const db = await connection();
		const start = Date.now();
		// One row more than asked for tells whether the result was cut.
		const result = await db.query({ text, item, args, limit: limit + 1 });
		const elapsed = Date.now() - start;
		const shown = display({ columns: result.columns, rows: result.rows }, limit);
		return { columns: shown.columns, rows: shown.rows, elapsed,
			truncated: result.rows.length > shown.rows.length || result.columns.length > shown.columns.length };
	}

	return {
		handle({ agentId, request }) {
			const task = {};
			tasks.set(agentId, task);
			// One connection, so one request at a time.
			const reply = queue.then(async () => {
				try {
					if (task.cancelled) return { error: 'Cancelled.' };
					running = task;
					const result = await run(request);
					// MySQL can finish a killed query without an error.
					return task.cancelled ? { error: 'Cancelled.' } : result;
				} catch (error) {
					return { error: task.cancelled ? 'Cancelled.' : scrub(error) };
				} finally {
					running = undefined;
					tasks.delete(agentId);
				}
			});
			queue = reply;
			return reply.then(data => ({ ...data, agentId }));
		},
		cancel(agentId) {
			const task = tasks.get(agentId);
			if (!task) return;
			task.cancelled = true;
			if (running === task) Promise.resolve(driver?.cancel()).catch(() => {});
		},
		close() {
			driver?.close();
			driver = undefined;
		},
	};
}

module.exports = { create };
