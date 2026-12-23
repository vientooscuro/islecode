'use strict';

// The worker's side of agent requests. They run on their own connection, never on the panel's,
// so they cannot see or join a transaction the user opened, and a cancel or failure here
// leaves the user's session alone.

const { execFile } = require('node:child_process');
const { Worker } = require('node:worker_threads');
const { checkStatement, checkFilter, unexplainable } = require('./readonly');
const { pgTypes, mysqlType, mongoType, scrub, own, verify, hintOf, dialectOf } = require('./shared');

const timeout = 30000;
// A combine input: more rows than an answer shows, under its own byte budget.
const bulkRows = 50000, bulkBytes = 32 << 20;
// MongoDB documents can each bring new keys; SQLite stops at this many columns too.
const maxColumns = 2000;

// What an input holds: the same texts an answer has, but never cut inside a value.
const cell = value => value === null || value === undefined ? null
	: typeof value === 'string' ? value
	: value instanceof Uint8Array ? '[' + value.length + ' bytes]'
	: value instanceof Date ? value.toISOString()
	: typeof value === 'object' ? JSON.stringify(value, (_, v) => typeof v === 'bigint' ? String(v) : v) : String(value);
const sizeOf = row => row.reduce((size, value) => size + (value?.length ?? 8), 0);

// `money` prints by lc_monetary, so the server formats a known amount to show how it reads. The amount
// survives a currency without decimals, which would round a half up.
async function moneyReader(client) {
	const { rows: [sample] } = await client.query('select 1234567.25::numeric::money::text as plus, (-1234567.25)::numeric::money::text as minus');
	const shape = /^(\D*)1(\D?)234(?:\2)567(?:(\D)(\d+))?(\D*)$/;
	const plus = shape.exec(sample?.plus), minus = shape.exec(sample?.minus);
	if (!plus || !minus) return;
	const [, , group, mark, fraction] = plus;
	const escape = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
	const digits = '(\\d{1,3}(?:' + escape(group) + '\\d{3})*)' + (mark ? escape(mark) + '(\\d{' + fraction.length + '})' : '');
	const forms = [plus, minus].map(([, before, , , , after]) => new RegExp('^' + escape(before) + digits + escape(after) + '$'));
	return value => {
		for (const [sign, form] of forms.entries()) {
			const found = form.exec(value);
			if (found) return (sign ? '-' : '') + (group ? found[1].replaceAll(group, '') : found[1]) + (mark ? '.' + found[2] : '');
		}
		return value;
	};
}

const named = (name, type) => type ? { name, type } : { name };

// PostgreSQL says of each step what it does not do, which is most of a plan's text.
const lean = value => Array.isArray(value) ? value.map(lean) : !value || typeof value !== 'object' ? value
	: Object.fromEntries(Object.entries(value).filter(([, child]) => child !== false).map(([key, child]) => [key, lean(child)]));

// The tables a PostgreSQL plan reads, those behind a view included.
function relations(plan, found = new Set()) {
	if (!plan || typeof plan !== 'object') return found;
	if (typeof plan['Relation Name'] === 'string') found.add(plan['Relation Name']);
	for (const child of Object.values(plan)) relations(child, found);
	return found;
}

const number = value => value === null || value === undefined ? undefined : Number(value);

function column(name, type, nullable, key, references) {
	return { name, type, nullable, ...(key && { key: true }), ...(references && { references }) };
}

// Connection errors name the host and the user, so none of their text is passed on.
async function reach(connect) {
	try { return await connect(); } catch (error) {
		throw own('Could not connect to the database.' + (/^\w+$/.test(error.code) ? ' (' + error.code + ')' : ''));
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
		async query({ text, limit, budget }) {
			await client.query('BEGIN READ ONLY');
			let failure;
			try {
				// Values stay as the server prints them: exact numbers, and dates without a time zone shift.
				const cursor = client.query(new Cursor(text, [], { rowMode: 'array', types: { getTypeParser: () => value => value } }));
				const read = count => new Promise((resolve, reject) => cursor.read(count, (error, rows, result) =>
					error ? reject(error) : resolve({ rows, fields: result?.fields })));
				// A budget reads in batches, so that wide rows stop early.
				const { rows, fields } = await read(budget ? Math.min(1000, limit) : limit);
				// A short batch ends the cursor, and a closed one answers without its fields.
				for (let size = 0, batch = rows; budget && batch.length === 1000 && rows.length < limit;) {
					for (const row of batch) size += sizeOf(row);
					if (size > budget) break;
					({ rows: batch } = await read(Math.min(1000, limit - rows.length)));
					for (const row of batch) rows.push(row);
				}
				await cursor.close();
				fields.forEach(({ dataTypeID }, i) => {
					if (dataTypeID !== 16 && dataTypeID !== 17) return;
					for (const row of rows) {
						if (row[i] !== null) row[i] = dataTypeID === 16 ? String(row[i] === 't') : '[' + (row[i].length - 2) / 2 + ' bytes]';
					}
				});
				const types = fields.map(f => pgTypes[f.dataTypeID]);
				// Only an input is summed; an answer keeps the server's text.
				if (budget && types.includes('money')) {
					const read = await moneyReader(client);
					types.forEach((type, i) => {
						if (type !== 'money') return;
						types[i] = read ? 'numeric' : 'money (text)';
						if (read) for (const row of rows) if (row[i] !== null) row[i] = read(row[i]);
					});
				}
				return { columns: fields.map((f, i) => named(f.name, types[i])), rows };
			} catch (error) {
				throw failure = error;
			} finally {
				await client.query('ROLLBACK').catch(() => { driver.dead = true; });
				if (failure && !driver.dead) await verify('postgres', (...query) => client.query(...query), text, failure);
			}
		},
		// Without ANALYZE the server plans the query and does not run it.
		async explain({ text, tables }) {
			await client.query('BEGIN READ ONLY');
			let failure;
			try {
				const { rows: [[plan]] } = await client.query({ text: 'EXPLAIN (FORMAT JSON) ' + text, rowMode: 'array', queryMode: 'extended' });
				if (!tables) return { plan };
				const names = [...relations(plan, new Set(tables.map(({ name }) => name)))];
				// The estimates of the planner. pg_stats has values of rows, so it stays unread.
				const { rows } = await client.query(`select n.nspname as schema, c.relname as name, nullif(c.reltuples, -1) as rows, pg_table_size(c.oid) as bytes,
					array(select pg_get_indexdef(i.indexrelid) from pg_index i where i.indrelid = c.oid order by i.indexrelid) as indexes
					from pg_class c join pg_namespace n on n.oid = c.relnamespace
					where c.relkind in ('r', 'p', 'm') and c.relname = any($1) and n.nspname not in ('pg_catalog', 'information_schema', 'pg_toast')
					order by 1, 2 limit 40`, [names]);
				return { plan, tables: rows.map(({ schema, name, rows, bytes, indexes }) => ({ schema, name, rows: number(rows), bytes: number(bytes), indexes })) };
			} catch (error) {
				throw failure = error;
			} finally {
				await client.query('ROLLBACK').catch(() => { driver.dead = true; });
				// PREPARE takes no EXPLAIN.
				if (failure && !driver.dead) await verify('postgres', (...query) => client.query(...query), text, failure);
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
		async query({ text, limit, budget = Infinity }) {
			// Stops the server from sending a whole table when the query has no limit of its own.
			await run('SET SESSION sql_select_limit = ' + limit);
			await run('START TRANSACTION READ ONLY');
			let failure;
			try {
				return await new Promise((resolve, reject) => {
					const result = { columns: [], rows: [] };
					let size = 0;
					client.query({ sql: text, rowsAsArray: true })
						.on('fields', fields => { if (fields) result.columns = fields.map(f => named(f.name, mysqlType(f))); })
						.on('result', row => {
							if (!Array.isArray(row) || result.rows.length >= limit) return;
							if (size > budget) return void (result.cut = true);
							if (budget !== Infinity) size += sizeOf(row);
							result.rows.push(row);
						})
						.on('error', reject).on('end', () => resolve(result));
				});
			} catch (error) {
				throw failure = error;
			} finally {
				await run('ROLLBACK').catch(() => { driver.dead = true; });
				if (failure && !driver.dead) await verify('mysql', run, text, failure);
			}
		},
		async explain({ text, tables }) {
			// The limit of the last query would change the plan and cut the lists below.
			await run('SET SESSION sql_select_limit = DEFAULT');
			await run('START TRANSACTION READ ONLY');
			let failure;
			try {
				const [row] = await run('EXPLAIN FORMAT=JSON ' + text);
				const plan = JSON.parse(Object.values(row)[0]);
				if (!tables?.length) return { plan, tables };
				const wanted = [tables.map(({ schema, name }) => [schema, name])];
				const sizes = await run(`select table_schema as db, table_name as name, table_rows as total, data_length as bytes
					from information_schema.tables where (table_schema, table_name) in (?)`, wanted);
				// Never the histograms, which have values of rows.
				const indexes = await run(`select table_schema as db, table_name as name, index_name as idx, min(non_unique) as dup,
					group_concat(column_name order by seq_in_index separator ', ') as cols
					from information_schema.statistics where (table_schema, table_name) in (?) group by table_schema, table_name, index_name`, wanted);
				return { plan, tables: sizes.map(({ db, name, total, bytes }) => ({ schema: db, name, rows: number(total), bytes: number(bytes),
					indexes: indexes.filter(index => index.db === db && index.name === name)
						.map(({ idx, dup, cols }) => idx + ' (' + cols + ')' + (Number(dup) ? '' : ' unique')) })) };
			} catch (error) {
				throw failure = error;
			} finally {
				await run('ROLLBACK').catch(() => { driver.dead = true; });
				if (failure && !driver.dead) await verify('mysql', run, text, failure);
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
	const filterOf = text => {
		let filter;
		try { filter = BSON.EJSON.parse(text, { relaxed: false }); } catch {}
		if (!filter || typeof filter !== 'object' || Array.isArray(filter)) throw own('Expected a JSON object.');
		checkFilter(filter);
		return filter;
	};
	// A sharded plan names a host in each of its parts.
	const unnamed = value => Array.isArray(value) ? value.map(unnamed) : !value || typeof value !== 'object' ? value
		: Object.fromEntries(Object.entries(value).filter(([key]) => key !== 'serverInfo' && key !== 'connectionString').map(([key, child]) => [key, unnamed(child)]));
	const driver = {
		async describe({ name }) {
			const docs = await db.collection(name).find({}, { maxTimeMS: timeout, promoteValues: false }).limit(50).toArray();
			return [...new Set(docs.flatMap(Object.keys))].map(key => {
				const types = new Set(docs.map(doc => mongoType(doc[key])));
				const nullable = types.delete(undefined);
				return column(key, [...types].join(' | ') || 'null', nullable, key === '_id');
			});
		},
		async query({ text, item, limit, budget }) {
			if (!item) throw own('Choose a collection first.');
			const found = db.collection(item.name).find(filterOf(text), { maxTimeMS: timeout }).limit(limit);
			let docs = [], cut = false;
			if (budget) {
				// Key names count, and so does the empty cell every other document gets for a new key.
				const keys = new Set();
				let size = 0;
				for await (const doc of found) {
					// Only the accepted keys are kept, so a skipped value takes no memory either.
					const kept = [];
					let added = 0, skipped = false;
					for (const [key, value] of Object.entries(doc)) {
						if (!keys.has(key)) {
							if (keys.size === maxColumns) {
								skipped = true;
								continue;
							}
							keys.add(key);
							added++;
						}
						kept.push([key, value]);
						size += key.length + (cell(plain(value))?.length ?? 8);
					}
					size += 8 * (keys.size - kept.length + added * docs.length);
					if (size > budget) { cut = true; break; }
					docs.push(skipped ? Object.fromEntries(kept) : doc);
					cut ||= skipped;
				}
			} else docs = await found.toArray();
			const seen = new Set(), types = new Map();
			for (const doc of docs) {
				for (const [key, value] of Object.entries(doc)) {
					seen.add(key);
					if (value !== null && value !== undefined && !types.has(key)) types.set(key, mongoType(value));
				}
			}
			const columns = [...seen].slice(0, maxColumns);
			cut ||= seen.size > columns.length;
			return {
				columns: columns.map(key => named(key, types.get(key))),
				rows: docs.map(doc => columns.map(key => Object.hasOwn(doc, key) ? plain(doc[key]) : null)),
				cut,
			};
		},
		async explain({ text, item, tables }) {
			if (!item) throw own('Choose a collection first.');
			const collection = db.collection(item.name);
			const { queryPlanner } = await collection.find(filterOf(text), { maxTimeMS: timeout }).explain('queryPlanner');
			const plan = unnamed(JSON.parse(BSON.EJSON.stringify(queryPlanner, { relaxed: true })));
			if (!tables) return { plan };
			// A role can be allowed to find and not to see these.
			const [rows, stats, indexes] = await Promise.all([collection.estimatedDocumentCount({ maxTimeMS: timeout }),
				db.command({ collStats: item.name }), collection.indexes()].map(read => read.catch(() => {})));
			return { plan, tables: [{ name: item.name, rows: number(rows), bytes: number(stats?.size),
				indexes: indexes?.map(({ name, key, unique }) => name + ' ' + JSON.stringify(key) + (unique ? ' unique' : '')) }] };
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
	// The values cross a pipe as JSON. Only an answer to show may cut a long one.
	const plain = bulk => value => typeof value === 'bigint' ? String(value) : value instanceof Uint8Array ? '[' + value.length + ' bytes]'
		: !bulk && typeof value === 'string' && value.length > 32768 ? value.slice(0, 32769) : value;
	return {
		describe({ name }) {
			const info = table => all('select name, type, "notnull" as required, pk from pragma_table_info(?)', table);
			const keys = all('select seq, "from" as source, "table" as target, "to" as field from pragma_foreign_key_list(?)', name);
			const references = new Map(keys.map(k => [k.source,
				k.target + '.' + (k.field ?? info(k.target).find(c => Number(c.pk) === Number(k.seq) + 1)?.name)]));
			return info(name).map(c => column(c.name, c.type, !Number(c.required) && !Number(c.pk), !!Number(c.pk), references.get(c.name)));
		},
		explain({ text, tables }) {
			let steps;
			// It only prepares the query, as above.
			try { steps = all('explain query plan ' + text); } catch (error) { throw Object.assign(error, { safe: true }); }
			const depths = new Map();
			const plan = steps.map(({ id, parent, detail }) => {
				const depth = depths.has(parent) ? depths.get(parent) + 1 : 0;
				depths.set(id, depth);
				return '  '.repeat(depth) + detail;
			}).join('\n');
			// Only ANALYZE makes sqlite_stat1, with counts alone. sqlite_stat4 has values of rows, so it stays unread.
			const analyzed = tables && all("select 1 from sqlite_master where name = 'sqlite_stat1'").length > 0;
			return { plan, tables: tables?.map(({ name }) => {
				const [count] = analyzed ? all('select stat from sqlite_stat1 where tbl = ? limit 1', name) : [];
				return { name, rows: count && Number.parseInt(count.stat, 10), indexes: all('select name, "unique" as single from pragma_index_list(?)', name)
					.map(index => index.name + ' (' + all('select name from pragma_index_info(?)', index.name).map(({ name }) => name ?? 'expression').join(', ') + ')'
						+ (Number(index.single) ? ' unique' : '')) };
			}) };
		},
		query({ text, limit, budget }) {
			const convert = plain(!!budget);
			let statement;
			// Preparing reads the schema and no rows, so its message is safe to pass on.
			try { statement = db.prepare(text); } catch (error) { throw Object.assign(error, { safe: true }); }
			let columns, types;
			if (bun) {
				columns = statement.columnNames;
				if (new Set(columns).size !== columns.length) throw own('Use distinct column aliases for SQLite results.');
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
				const values = (bun ? columns.map(key => row[key]) : row).map(convert);
				rows.push(values);
				for (const value of values) size += value?.length ?? 8;
				// One row past the display budget still tells that the result was cut.
				if (rows.length === limit || size > (budget ?? 2_100_000)) break;
			}
			// Bun knows the declared types only once the statement has run.
			if (bun) types = statement.declaredTypes;
			return { columns: columns.map((name, i) => named(name, types?.[i]?.toLowerCase())), rows, cut: size > budget };
		},
	};
}

// SQLite calls cannot be interrupted, and neither can a thread inside one. Each call gets a
// process of its own: a cancel kills it, and the panel's thread is never blocked.
function sqlite({ path }) {
	let child;
	const call = (method, argument) => new Promise((resolve, reject) => {
		const current = child = execFile(process.execPath, [__filename, '--sqlite'], { maxBuffer: argument.budget ? 192 << 20 : 64 << 20 }, (error, stdout) => {
			if (child === current) child = undefined;
			try {
				const reply = JSON.parse(stdout);
				if (reply.error) reject(Object.assign(Error(reply.error), { safe: reply.safe }));
				else resolve(reply.result);
			} catch {
				reject(own(error?.signal === 'SIGKILL' && !current.killed ? 'Time limit exceeded.' : 'The database could not be read.'));
			}
		});
		current.stdin.on('error', () => {});
		current.stdin.end(JSON.stringify({ path, method, argument }));
	});
	const cancel = () => child?.kill('SIGKILL');
	return { describe: item => call('describe', item), query: request => call('query', request), explain: request => call('explain', request), cancel, close: cancel };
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
			reply = { error: String(error.message).replaceAll(path, '[hidden]'), safe: error.safe };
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
		explain: async request => (await connect()).explain(request),
		find: async request => (await connect()).find(request),
		sources: async items => (await connect()).sources(items),
		review: async edits => (await connect()).review(edits),
		cancel: () => driver.close(),
		close() {
			driver.dead = true;
			db?.close();
		},
	};
	return driver;
}

function open(p, password, ozmaPath, load) {
	if (p.engine === 'files') return require('./files').share(p);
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

	const failed = message => ({ error: message, hint: message });

	async function connection() {
		if (driver?.dead) driver = undefined;
		return driver ??= await open(profile, password, ozmaPath, load);
	}

	function rows(result) {
		const kept = [];
		let size = 0;
		for (const row of result.rows) {
			if (kept.length === bulkRows) break;
			const values = row.map(cell);
			size += sizeOf(values);
			if (size > bulkBytes) break;
			kept.push(values);
		}
		return { columns: result.columns, rows: kept, truncated: !!result.cut || kept.length < result.rows.length };
	}

	async function run({ type, items, item, text, args, limit, tables, edits, ...rest }) {
		if (type === 'describe') {
			const db = await connection();
			const described = [];
			for (const object of items) described.push({ ...object, columns: await db.describe(object) });
			return { items: described };
		}
		if (type === 'explain') {
			// A stored UserView comes by its name, without a text.
			const refused = !(profile.engine === 'ozma' && item) && unexplainable(text, dialectOf(profile.engine));
			if (refused) throw own(refused);
			const { plan, tables: sizes } = await (await connection()).explain({ text, item, tables });
			return { plan: ['postgres', 'ozma'].includes(profile.engine) ? lean(plan) : plan, tables: sizes };
		}
		if (['find', 'code', 'review'].includes(type)) {
			if (profile.engine !== 'ozma') throw own('Only OzmaDB has code to read.');
			const db = await connection();
			if (type === 'find') return db.find({ text, ...rest });
			return { items: type === 'code' ? await db.sources(items) : await db.review(edits) };
		}
		if (profile.engine !== 'mongodb') checkStatement(text, dialectOf(profile.engine));
		if (profile.engine !== 'ozma' && args && Object.keys(args).length) throw own('Arguments are supported for Ozma only.');
		const db = await connection();
		if (type === 'rows') return rows(await db.query({ text, item, args, limit: bulkRows + 1, budget: bulkBytes }));
		const start = Date.now();
		// One row more than asked for tells whether the result was cut.
		const result = await db.query({ text, item, args, limit: limit + 1 });
		const elapsed = Date.now() - start;
		const shown = display({ columns: result.columns, rows: result.rows }, limit);
		return { columns: shown.columns, rows: shown.rows, elapsed,
			truncated: !!result.cut || result.rows.length > shown.rows.length || result.columns.length > shown.columns.length };
	}

	return {
		handle({ agentId, request }) {
			const task = {};
			tasks.set(agentId, task);
			// One connection, so one request at a time.
			const reply = queue.then(async () => {
				try {
					if (task.cancelled) return failed('Cancelled.');
					running = task;
					const result = await run(request);
					// MySQL can finish a killed query without an error.
					return task.cancelled ? failed('Cancelled.') : result;
				} catch (error) {
					if (task.cancelled) return failed('Cancelled.');
					const message = scrub(error, profile, password);
					return { error: message, hint: hintOf(error, message) };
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

module.exports = { create, sqliteReader };
